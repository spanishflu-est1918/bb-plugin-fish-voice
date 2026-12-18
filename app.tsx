import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { VoiceThreadEventPayload, rpcContract } from "./server";
import { VOICE_THREAD_CHANNEL } from "./server";
import {
  estimateSessionCostUsd,
  truncateForSpeech,
} from "./src/fish-realtime";
import {
  Pcm16PlaybackQueue,
  startMicPcmCapture,
  unlockIosAudio,
  type MicCaptureHandle,
} from "./src/audio-engine";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const BAR_WEIGHTS = [0.6, 0.9, 1.0, 0.85, 0.55];
const HIDDEN_TAB_PAUSE_MS = 15_000;

type VoiceModeState = "idle" | "connecting" | "live" | "paused" | "error";

interface ActiveVoiceTarget {
  threadId: string;
  threadTitle: string;
}

// Lightweight shared controller between the header action button and the app overlay.
type ControllerListener = () => void;
const controller = {
  target: null as ActiveVoiceTarget | null,
  mode: "idle" as VoiceModeState,
  listeners: new Set<ControllerListener>(),
  subscribe(fn: ControllerListener) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  },
  emit() {
    for (const fn of this.listeners) fn();
  },
  start(threadId: string, threadTitle = "Live Voice") {
    this.target = { threadId, threadTitle };
    this.mode = "connecting";
    this.emit();
  },
  setTitle(threadTitle: string) {
    if (this.target) {
      this.target = { ...this.target, threadTitle };
      this.emit();
    }
  },
  setMode(mode: VoiceModeState) {
    this.mode = mode;
    this.emit();
  },
  close() {
    this.target = null;
    this.mode = "idle";
    this.emit();
  },
};

function useVoiceControllerState() {
  const [, setTick] = useState(0);
  useEffect(() => controller.subscribe(() => setTick((n) => n + 1)), []);
  return {
    target: controller.target,
    mode: controller.mode,
  };
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function VoiceOverlayBar() {
  const { target, mode } = useVoiceControllerState();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();

  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [agentWorking, setAgentWorking] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [pauseReason, setPauseReason] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activityNote, setActivityNote] = useState<string>("");
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const barRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const micRef = useRef<MicCaptureHandle | null>(null);
  const playbackRef = useRef<Pcm16PlaybackQueue | null>(null);
  const mutedRef = useRef(false);
  const speakingRef = useRef(false);
  const userSpeakingRef = useRef(false);
  const responseInFlightRef = useRef(false);
  const pendingUpdatesRef = useRef<string[]>([]);
  const agentWorkingRef = useRef(false);
  const elapsedRef = useRef(0);
  const sessionStartMsRef = useRef(0);
  const lastActivityMsRef = useRef(Date.now());
  const idleTimeoutSecRef = useRef(90);
  const mutePauseSecRef = useRef(20);
  const maxSessionSecRef = useRef(1800);
  const muteTimerRef = useRef<number | null>(null);
  const hiddenTimerRef = useRef<number | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);

  mutedRef.current = muted;
  speakingRef.current = speaking;
  agentWorkingRef.current = agentWorking;
  activeThreadIdRef.current = target?.threadId ?? null;

  const touchActivity = useCallback(() => {
    lastActivityMsRef.current = Date.now();
  }, []);

  const teardownTransport = useCallback(
    (reportUsage: boolean) => {
      if (muteTimerRef.current !== null) {
        window.clearTimeout(muteTimerRef.current);
        muteTimerRef.current = null;
      }
      if (hiddenTimerRef.current !== null) {
        window.clearTimeout(hiddenTimerRef.current);
        hiddenTimerRef.current = null;
      }
      if (playbackRef.current) {
        playbackRef.current.flush();
        playbackRef.current = null;
      }
      if (wsRef.current) {
        try {
          wsRef.current.onclose = null;
          wsRef.current.onerror = null;
          wsRef.current.onmessage = null;
          wsRef.current.close();
        } catch {
          // Ignore socket close error.
        }
        wsRef.current = null;
      }
      if (micRef.current) {
        micRef.current.stop();
        micRef.current = null;
      }
      setSpeaking(false);

      if (reportUsage && activeThreadIdRef.current && sessionStartMsRef.current > 0) {
        const seconds = Math.max(
          0,
          Math.round((Date.now() - sessionStartMsRef.current) / 1000),
        );
        sessionStartMsRef.current = 0;
        void rpc
          .call("detachSession", {
            threadId: activeThreadIdRef.current,
            elapsedSeconds: seconds,
          })
          .catch(() => {});
      } else {
        sessionStartMsRef.current = 0;
      }
    },
    [rpc],
  );

  const pauseSession = useCallback(
    (reason: string) => {
      teardownTransport(true);
      setPauseReason(reason);
      setActivityNote(reason);
      controller.setMode("paused");
    },
    [teardownTransport],
  );

  const sendWsJson = useCallback((payload: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // Ignore send errors on closing socket.
      }
    }
  }, []);

  // WHEN_IDLE delivery: only inject background results when user isn't talking and no response is in flight.
  const flushPendingUpdates = useCallback(() => {
    if (
      userSpeakingRef.current ||
      responseInFlightRef.current ||
      speakingRef.current
    ) {
      return;
    }
    const next = pendingUpdatesRef.current.shift();
    if (!next) return;
    sendWsJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: next }],
      },
    });
    sendWsJson({ type: "response.create" });
  }, [sendWsJson]);

  const enqueueWhenIdle = useCallback(
    (internalText: string) => {
      // Keep only the freshest update if multiple pile up.
      pendingUpdatesRef.current = [internalText];
      flushPendingUpdates();
    },
    [flushPendingUpdates],
  );

  // Inject async background results pushed by server.ts using WHEN_IDLE scheduling.
  useRealtime(
    VOICE_THREAD_CHANNEL,
    useCallback(
      (raw: unknown) => {
        if (!raw || typeof raw !== "object") return;
        const evt = raw as VoiceThreadEventPayload;
        if (!activeThreadIdRef.current || evt.threadId !== activeThreadIdRef.current) {
          return;
        }
        touchActivity();

        if (evt.kind === "active") {
          setAgentWorking(true);
          setActivityNote("Working in background…");
          return;
        }

        if (evt.kind === "idle") {
          setAgentWorking(false);
          setActivityNote("Done · speaking result");
          const summary = truncateForSpeech(evt.summary, 800);
          enqueueWhenIdle(
            `[INTERNAL RESULT] Your background coding work just completed. Speak the result directly in first person in 1 to 2 crisp sentences (never mention a thread or backend): ${summary}`,
          );
          return;
        }

        if (evt.kind === "failed") {
          setAgentWorking(false);
          setActivityNote("Hit an error");
          enqueueWhenIdle(
            `[INTERNAL RESULT] Your background coding work failed with: ${evt.error}. Tell the user concisely in first person.`,
          );
          return;
        }

        if (evt.kind === "interaction_pending") {
          setAgentWorking(false);
          setActivityNote("Needs approval in composer");
          enqueueWhenIdle(
            `[INTERNAL RESULT] You need the user's approval or input in the composer for: ${evt.title}. Ask them briefly in first person.`,
          );
        }
      },
      [enqueueWhenIdle, touchActivity],
    ),
  );

  // Main live voice connection lifecycle.
  useEffect(() => {
    if (!target || mode === "paused" || mode === "idle") return;
    let cancelled = false;
    let rafId: number | null = null;
    let tickerId: number | null = null;

    setErrorMsg(null);
    setPauseReason(null);
    setActivityNote("Connecting to Fish Audio…");
    setElapsedSec(0);
    elapsedRef.current = 0;

    async function connect() {
      try {
        const session = await rpc.call("createSession", {
          threadId: target!.threadId,
        });
        if (cancelled) return;
        controller.setTitle(session.threadTitle);

        idleTimeoutSecRef.current = session.guardrails.idleTimeoutSec;
        mutePauseSecRef.current = session.guardrails.mutePauseSec;
        maxSessionSecRef.current = session.guardrails.maxSessionSec;
        setAgentWorking(session.threadStatus === "active");

        if (session.guardrails.todayEstimatedCostUsd >= session.guardrails.dailyBudgetUsd) {
          toast.warning(
            `Fish Voice soft daily budget ($${session.guardrails.dailyBudgetUsd.toFixed(2)}) reached — session still allowed.`,
          );
        }

        const mic = await startMicPcmCapture({
          isMuted: () => mutedRef.current,
          onPcm16Base64: (audioBase64) => {
            const ws = wsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "input_audio_buffer.append",
                  audio: audioBase64,
                }),
              );
            }
          },
        });
        if (cancelled) {
          mic.stop();
          return;
        }
        micRef.current = mic;

        const playback = new Pcm16PlaybackQueue(
          () => micRef.current?.audioCtx ?? null,
          (isSpeaking) => {
            if (!cancelled) setSpeaking(isSpeaking);
          },
        );
        playbackRef.current = playback;

        let ws: WebSocket;
        if (session.transport === "relay") {
          const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
          const relayUrl = `${proto}//${window.location.host}${session.wsUrl}`;
          ws = new WebSocket(relayUrl);
        } else {
          ws = new WebSocket(
            session.wsUrl,
            session.token ? ["bearer", session.token] : undefined,
          );
        }
        wsRef.current = ws;

        const connectTimer = window.setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) {
            try {
              ws.close();
            } catch {
              // Ignore close error.
            }
            if (!cancelled) {
              setErrorMsg("Timed out connecting to Fish Audio Realtime.");
              controller.setMode("error");
            }
          }
        }, 8_000);

        let sessionConfigured = false;
        ws.onopen = () => {
          window.clearTimeout(connectTimer);
          if (cancelled) {
            ws.close();
            return;
          }
          sessionStartMsRef.current = Date.now();
          lastActivityMsRef.current = Date.now();
          controller.setMode("live");
          setActivityNote("Syncing thread context…");
          ws.send(JSON.stringify(session.sessionUpdate));
          sessionConfigured = true;
        };

        const handleToolCall = async (
          callId: string,
          name: string,
          rawArgs: string,
        ) => {
          touchActivity();
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(rawArgs || "{}");
            if (parsed && typeof parsed === "object") {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            args = {};
          }

          let output: Record<string, unknown>;
          try {
            if (name === "run_coding_task") {
              const instruction =
                typeof args.instruction === "string"
                  ? args.instruction.trim()
                  : "";
              if (!instruction) {
                output = { ok: false, error: "Empty instruction" };
              } else {
                setAgentWorking(true);
                setActivityNote(`Working: "${instruction.slice(0, 48)}"`);
                const res = await rpc.call("dispatchToThread", {
                  threadId: target!.threadId,
                  message: instruction,
                });
                output = {
                  ok: true,
                  status: res.status,
                  note: "Started asynchronously in your workspace. Stay quiet or keep chatting; you will receive an [INTERNAL RESULT] when finished.",
                };
              }
            } else if (name === "abort_coding_task") {
              setActivityNote("Stopping current task…");
              await rpc.call("stopThread", { threadId: target!.threadId });
              setAgentWorking(false);
              output = { ok: true, note: "Stopped the active work." };
            } else if (name === "get_live_context") {
              const st = await rpc.call("getThreadStatus", {
                threadId: target!.threadId,
              });
              setAgentWorking(st.status === "active");
              output = {
                status: st.status,
                title: st.title,
                runningTasks: st.runningTasks,
                lastAssistantText: st.lastAssistantText || "(none yet)",
                recentTurns: st.recentTurns,
              };
            } else {
              output = { ok: false, error: `Unknown tool: ${name}` };
            }
          } catch (err) {
            output = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }

          sendWsJson({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: JSON.stringify(output),
            },
          });
          sendWsJson({ type: "response.create" });
        };

        ws.onmessage = (event) => {
          if (cancelled || typeof event.data !== "string") return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          const type = typeof msg.type === "string" ? msg.type : "";

          if (type === "session.created" && !sessionConfigured) {
            ws.send(JSON.stringify(session.sessionUpdate));
            sessionConfigured = true;
          } else if (type === "session.updated") {
            setActivityNote("Live · speak anytime");
          } else if (type === "response.created") {
            responseInFlightRef.current = true;
          } else if (type === "response.done") {
            responseInFlightRef.current = false;
            window.setTimeout(() => flushPendingUpdates(), 150);
          } else if (
            type === "response.output_audio.delta" ||
            type === "response.audio.delta"
          ) {
            touchActivity();
            if (typeof msg.delta === "string") {
              playbackRef.current?.enqueue(msg.delta);
            }
          } else if (type === "input_audio_buffer.speech_started") {
            touchActivity();
            userSpeakingRef.current = true;
            // Instant barge-in: cut local playback immediately.
            playbackRef.current?.flush();
            setActivityNote("Listening…");
          } else if (type === "input_audio_buffer.speech_stopped") {
            userSpeakingRef.current = false;
            window.setTimeout(() => flushPendingUpdates(), 350);
          } else if (type === "response.function_call_arguments.done") {
            const callId =
              typeof msg.call_id === "string" ? msg.call_id : "";
            const name = typeof msg.name === "string" ? msg.name : "";
            const args =
              typeof msg.arguments === "string" ? msg.arguments : "{}";
            if (callId && name) {
              void handleToolCall(callId, name, args);
            }
          } else if (type === "error") {
            const detail =
              typeof (msg.error as { message?: unknown })?.message === "string"
                ? (msg.error as { message: string }).message
                : "Fish Audio Realtime returned an error";
            setErrorMsg(detail);
            toast.error(detail);
          }
        };

        ws.onerror = () => {
          window.clearTimeout(connectTimer);
          if (!cancelled && controller.mode === "connecting") {
            setErrorMsg("Could not connect to Fish Audio Realtime.");
            controller.setMode("error");
          }
        };

        ws.onclose = () => {
          window.clearTimeout(connectTimer);
          if (!cancelled && controller.mode === "live") {
            pauseSession("Connection closed · tap Resume");
          }
        };

        // 1-second ticker for duration, cost, idle timeout & max-duration guardrail.
        tickerId = window.setInterval(() => {
          if (cancelled || sessionStartMsRef.current === 0) return;
          const now = Date.now();
          const sec = Math.floor((now - sessionStartMsRef.current) / 1000);
          elapsedRef.current = sec;
          setElapsedSec(sec);

          if (sec >= maxSessionSecRef.current) {
            pauseSession(`Session cap reached (${Math.round(maxSessionSecRef.current / 60)}m)`);
            return;
          }

          const idleSec = (now - lastActivityMsRef.current) / 1000;
          if (!agentWorkingRef.current && idleSec >= idleTimeoutSecRef.current) {
            pauseSession(`Paused after ${idleTimeoutSecRef.current}s idle ($0/min)`);
          }
        }, 1000);

        // Smooth 5-bar waveform via AnalyserNode (zero React re-renders).
        const freqData = new Uint8Array(mic.analyser.frequencyBinCount);
        const tickWave = () => {
          if (cancelled) return;
          rafId = requestAnimationFrame(tickWave);
          const now = performance.now();
          mic.analyser.getByteFrequencyData(freqData);
          for (let i = 0; i < BAR_WEIGHTS.length; i++) {
            const el = barRefs.current[i];
            if (!el) continue;
            let heightPx = 4;
            if (mutedRef.current) {
              heightPx = 3;
            } else if (speakingRef.current) {
              const wave = Math.abs(Math.sin(now / 140 + i * 0.9));
              heightPx = Math.round(6 + wave * 14 * BAR_WEIGHTS[i]);
            } else if (agentWorkingRef.current) {
              const pulse = Math.abs(Math.sin(now / 260 + i * 0.65));
              heightPx = Math.round(5 + pulse * 8 * BAR_WEIGHTS[i]);
            } else {
              const binIdx = Math.min(freqData.length - 1, 2 + i * 4);
              const level = freqData[binIdx] / 255;
              heightPx = Math.round(4 + level * 18 * BAR_WEIGHTS[i]);
            }
            el.style.height = `${heightPx}px`;
          }
        };
        rafId = requestAnimationFrame(tickWave);
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setErrorMsg(msg);
          controller.setMode("error");
          toast.error(msg);
        }
      }
    }

    void connect();

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (tickerId !== null) window.clearInterval(tickerId);
      teardownTransport(true);
    };
  }, [
    target?.threadId,
    reconnectNonce,
    rpc,
    pauseSession,
    sendWsJson,
    teardownTransport,
    touchActivity,
  ]);

  // Background-tab / screen-lock anti-burn guardrail.
  useEffect(() => {
    if (mode !== "live") return;
    const onVisChange = () => {
      if (document.hidden) {
        if (hiddenTimerRef.current === null) {
          hiddenTimerRef.current = window.setTimeout(() => {
            hiddenTimerRef.current = null;
            if (document.hidden && controller.mode === "live") {
              pauseSession("Paused while tab hidden ($0/min)");
            }
          }, HIDDEN_TAB_PAUSE_MS);
        }
      } else if (hiddenTimerRef.current !== null) {
        window.clearTimeout(hiddenTimerRef.current);
        hiddenTimerRef.current = null;
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      if (hiddenTimerRef.current !== null) {
        window.clearTimeout(hiddenTimerRef.current);
        hiddenTimerRef.current = null;
      }
    };
  }, [mode, pauseSession]);

  // Mute auto-pause guardrail.
  useEffect(() => {
    if (mode !== "live") return;
    if (muted) {
      if (muteTimerRef.current === null) {
        muteTimerRef.current = window.setTimeout(() => {
          muteTimerRef.current = null;
          if (mutedRef.current && controller.mode === "live") {
            pauseSession("Paused while muted ($0/min)");
          }
        }, mutePauseSecRef.current * 1000);
      }
    } else if (muteTimerRef.current !== null) {
      window.clearTimeout(muteTimerRef.current);
      muteTimerRef.current = null;
    }
  }, [muted, mode, pauseSession]);

  if (!target || mode === "idle") return null;

  const estCost = estimateSessionCostUsd(elapsedSec);
  const handleInterrupt = () => {
    playbackRef.current?.flush();
    sendWsJson({ type: "response.cancel" });
    touchActivity();
    setActivityNote("Interrupted · listening");
  };
  const handleResume = () => {
    unlockIosAudio(micRef.current?.audioCtx ?? null);
    setMuted(false);
    controller.setMode("connecting");
    setReconnectNonce((n) => n + 1);
  };
  const handleClose = () => {
    teardownTransport(true);
    setMuted(false);
    setErrorMsg(null);
    setPauseReason(null);
    controller.close();
  };

  return (
    <div
      data-bb-plugin="fish-voice"
      data-bb-plugin-root="true"
      className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-3"
    >
      <div
        role="region"
        aria-label="Fish Audio live voice bar"
        className={cn(
          "pointer-events-auto flex w-full max-w-xl flex-col gap-1.5 rounded-2xl border border-border bg-card/95 px-3.5 py-2.5 text-card-foreground shadow-lg backdrop-blur-md",
          mode === "error" && "border-destructive/60",
        )}
      >
        <div className="flex items-center gap-2.5">
          {/* 5-bar waveform */}
          <div
            className="flex h-6 w-7 shrink-0 items-center justify-center gap-0.5"
            aria-hidden="true"
          >
            {BAR_WEIGHTS.map((_, idx) => (
              <span
                key={idx}
                ref={(el) => {
                  barRefs.current[idx] = el;
                }}
                className={cn(
                  "w-1 rounded-full transition-[height] duration-75",
                  mode === "live"
                    ? speaking
                      ? "bg-primary"
                      : "bg-emerald-500"
                    : "bg-muted-foreground/40",
                )}
                style={{ height: "5px" }}
              />
            ))}
          </div>

          {/* Thread & status */}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => navigate.toThread(target.threadId)}
                className="truncate text-left text-xs font-semibold hover:underline"
                title={`Jump to ${target.threadTitle}`}
              >
                {target.threadTitle}
              </button>
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                {mode === "live"
                  ? `${formatDuration(elapsedSec)} · $${estCost.toFixed(2)}`
                  : mode === "connecting"
                    ? "connecting…"
                    : mode === "paused"
                      ? "paused · $0"
                      : "error"}
              </span>
            </div>
            <p className="truncate text-[11px] text-muted-foreground">
              {errorMsg ?? pauseReason ?? activityNote}
            </p>
          </div>

          {/* Controls */}
          <div className="flex shrink-0 items-center gap-1">
            {mode === "paused" || mode === "error" ? (
              <Button size="sm" className="h-7 px-2.5 text-xs" onClick={handleResume}>
                <Icon name="Mic" className="mr-1 size-3.5" />
                Resume
              </Button>
            ) : speaking ? (
              <Button
                size="sm"
                variant="secondary"
                className="h-7 px-2.5 text-xs"
                onClick={handleInterrupt}
              >
                <Icon name="Square" className="mr-1 size-3" />
                Interrupt
              </Button>
            ) : null}

            {mode === "live" ? (
              <Button
                size="icon"
                variant={muted ? "destructive" : "ghost"}
                className="size-7"
                aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                onClick={() => setMuted((m) => !m)}
              >
                <Icon name={muted ? "MicOff" : "Mic"} className="size-3.5" />
              </Button>
            ) : null}

            <Button
              size="icon"
              variant="ghost"
              className="size-7 text-muted-foreground hover:text-foreground"
              aria-label="End live voice session"
              onClick={handleClose}
            >
              <Icon name="X" className="size-4" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function VoiceSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<{
    configured: boolean;
    todayUsedSeconds: number;
    todayEstimatedCostUsd: number;
    dailyBudgetUsd: number;
    idleTimeoutSec: number;
    attachedThreadIds: string[];
  } | null>(null);

  useEffect(() => {
    void rpc.call("status").then(setStatus).catch(() => {});
  }, [rpc]);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Fish Audio Realtime Status</span>
        <span
          className={cn(
            "rounded-full px-2 py-0.5 font-mono text-xs",
            status?.configured
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "bg-amber-500/15 text-amber-600 dark:text-amber-400",
          )}
        >
          {status === null
            ? "Loading…"
            : status.configured
              ? "API key configured"
              : "Missing fishApiKey"}
        </span>
      </div>
      {status ? (
        <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground sm:grid-cols-3">
          <div>
            <div className="text-[11px] uppercase tracking-wide">Today</div>
            <div className="font-mono text-foreground">
              {formatDuration(status.todayUsedSeconds)} · $
              {status.todayEstimatedCostUsd.toFixed(2)}
            </div>
          </div>
          <div>
            <div className="text-[11px] uppercase tracking-wide">Daily Cap</div>
            <div className="font-mono text-foreground">
              ${status.dailyBudgetUsd.toFixed(2)} / day
            </div>
          </div>
          <div>
            <div className="text-[11px] uppercase tracking-wide">
              Idle Auto-Pause
            </div>
            <div className="font-mono text-foreground">
              {status.idleTimeoutSec}s ($0/min)
            </div>
          </div>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Open any thread and click <strong>Live Voice</strong> in the header to
        start a &lt;500ms full-duplex Fish Audio <code>realtime-1-mini</code>{" "}
        session. On mobile Safari, access BB over HTTPS (BB Connect or Tailscale
        HTTPS).
      </p>
    </div>
  );
}

function ComposerLiveVoiceAction() {
  const composer = useComposer();
  const { target, mode } = useVoiceControllerState();

  if (composer.scope.kind !== "thread") return null;
  const { threadId } = composer.scope;
  const isActiveOnThisThread =
    target?.threadId === threadId && mode !== "idle";

  return (
    <Button
      type="button"
      variant={isActiveOnThisThread ? "secondary" : "ghost"}
      size="icon"
      className={cn(
        "size-8 rounded-lg text-muted-foreground hover:text-foreground",
        isActiveOnThisThread &&
          mode === "live" &&
          "bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/25 hover:text-emerald-400",
        isActiveOnThisThread &&
          mode === "error" &&
          "bg-destructive/15 text-destructive hover:bg-destructive/25",
      )}
      aria-label={
        isActiveOnThisThread
          ? "End Fish Audio live voice"
          : "Start Fish Audio live voice"
      }
      aria-pressed={isActiveOnThisThread}
      onClick={() => {
        unlockIosAudio(null);
        if (isActiveOnThisThread) {
          controller.close();
        } else {
          controller.start(threadId);
        }
      }}
    >
      <Icon
        name={isActiveOnThisThread ? "MicOff" : "AudioLines"}
        className="size-4"
      />
    </Button>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "live-voice",
    scopes: ["thread"],
    actions: [
      {
        id: "toggle-live-voice",
        component: ComposerLiveVoiceAction,
      },
    ],
    plusMenu: [
      {
        id: "live-voice",
        label: "Live Voice",
        description: "Talk live to this thread (<500ms full-duplex)",
        icon: "AudioLines",
        run: ({ composer }) => {
          if (composer.scope.kind !== "thread") return;
          unlockIosAudio(null);
          const { threadId } = composer.scope;
          if (
            controller.target?.threadId === threadId &&
            controller.mode !== "idle"
          ) {
            controller.close();
          } else {
            controller.start(threadId);
          }
        },
      },
    ],
  });

  app.slots.experimental_appOverlay({
    id: "voice-bar",
    component: VoiceOverlayBar,
  });

  app.slots.settingsSection({
    id: "status",
    title: "Live Voice Usage & Setup",
    description:
      "Fish Audio Realtime1-Mini bills $0.02/min while the WebSocket is open; idle and mute guardrails auto-pause sessions.",
    component: VoiceSettingsSection,
  });
});
