import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  useBbContext,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  FISH_REALTIME_SAMPLE_RATE,
  GEMINI_LIVE_INPUT_SAMPLE_RATE,
  VOICE_THREAD_CHANNEL,
  estimateSessionCostUsd,
  truncateForSpeech,
  type VoiceThreadEventPayload,
} from "./src/fish-realtime";
import {
  Pcm16PlaybackQueue,
  startMicPcmCapture,
  unlockIosAudio,
  type MicCaptureHandle,
} from "./src/audio-engine";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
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
  sessionNonce: 0,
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
    this.sessionNonce += 1;
    this.emit();
  },
  /** Seamlessly rebind the live voice call to another thread without dropping the WS. */
  rebind(threadId: string, threadTitle: string) {
    this.target = { threadId, threadTitle };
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
    sessionNonce: controller.sessionNonce,
  };
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function VoiceOverlayBar() {
  const { target, mode, sessionNonce } = useVoiceControllerState();
  const bbContext = useBbContext();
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
  const protocolRef = useRef<"openai-realtime" | "gemini-live">("openai-realtime");
  const geminiReadyRef = useRef(false);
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
    if (protocolRef.current === "gemini-live") {
      if (!geminiReadyRef.current) return;
      sendWsJson({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: next }] }],
          turnComplete: true,
        },
      });
      return;
    }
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
        if (evt.kind === "other_thread_alert") {
          if (activeThreadIdRef.current && evt.threadId !== activeThreadIdRef.current) {
            touchActivity();
            const what =
              evt.reason === "interaction_pending"
                ? `needs your approval (${evt.detail})`
                : `hit an error (${evt.detail})`;
            enqueueWhenIdle(
              `[INTERNAL RESULT] Heads up: another thread "${evt.threadTitle}" (${evt.threadId}) ${what}. Mention this briefly in one sentence and ask if the user wants to switch there.`,
            );
          }
          return;
        }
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
        protocolRef.current = session.protocol;
        geminiReadyRef.current = false;

        idleTimeoutSecRef.current = session.guardrails.idleTimeoutSec;
        mutePauseSecRef.current = session.guardrails.mutePauseSec;
        maxSessionSecRef.current = session.guardrails.maxSessionSec;
        setAgentWorking(session.threadStatus === "active");

        if (
          session.protocol === "openai-realtime" &&
          session.guardrails.todayEstimatedCostUsd >= session.guardrails.dailyBudgetUsd
        ) {
          toast.warning(
            `Fish Voice soft daily budget ($${session.guardrails.dailyBudgetUsd.toFixed(2)}) reached — session still allowed.`,
          );
        }

        const isGemini = session.protocol === "gemini-live";
        const mic = await startMicPcmCapture({
          targetSampleRate: isGemini
            ? GEMINI_LIVE_INPUT_SAMPLE_RATE
            : FISH_REALTIME_SAMPLE_RATE,
          isMuted: () => mutedRef.current || (isGemini && !geminiReadyRef.current),
          onPcm16Base64: (audioBase64) => {
            const ws = wsRef.current;
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            if (isGemini) {
              if (!geminiReadyRef.current) return;
              ws.send(
                JSON.stringify({
                  realtimeInput: {
                    audio: {
                      mimeType: "audio/pcm;rate=16000",
                      data: audioBase64,
                    },
                  },
                }),
              );
            } else {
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
        let fallbackConfigTimer: number | null = null;
        const applyInitialSessionUpdate = () => {
          if (sessionConfigured || cancelled) return;
          sessionConfigured = true;
          if (fallbackConfigTimer !== null) {
            window.clearTimeout(fallbackConfigTimer);
            fallbackConfigTimer = null;
          }
          if (isGemini && session.geminiSetup) {
            ws.send(JSON.stringify(session.geminiSetup));
          } else if (session.sessionUpdate) {
            ws.send(JSON.stringify(session.sessionUpdate));
          }
        };

        ws.onopen = () => {
          window.clearTimeout(connectTimer);
          if (cancelled) {
            ws.close();
            return;
          }
          if (isGemini) {
            setActivityNote("Configuring Gemini Live…");
            applyInitialSessionUpdate();
            return;
          }
          sessionStartMsRef.current = Date.now();
          lastActivityMsRef.current = Date.now();
          controller.setMode("live");
          setActivityNote("Syncing thread context…");
          // Wait for session.created (GA protocol), with 1.2s fallback.
          fallbackConfigTimer = window.setTimeout(applyInitialSessionUpdate, 1200);
        };

        const executeBridgeTool = async (
          name: string,
          args: Record<string, unknown>,
        ): Promise<{
          output: Record<string, unknown>;
          switchedSessionUpdate?: unknown;
          switchedContextText?: string;
          scheduling?: "WHEN_IDLE" | "SILENT";
        }> => {
          touchActivity();
          const currentThreadId = activeThreadIdRef.current ?? target!.threadId;
          try {
            if (name === "run_coding_task") {
              const instruction =
                typeof args.instruction === "string"
                  ? args.instruction.trim()
                  : "";
              const targetId =
                typeof args.threadId === "string" && args.threadId.trim()
                  ? args.threadId.trim()
                  : currentThreadId;
              if (!instruction) {
                return { output: { ok: false, error: "Empty instruction" } };
              }
              if (targetId === currentThreadId) setAgentWorking(true);
              setActivityNote(`Working: "${instruction.slice(0, 48)}"`);
              const res = await rpc.call("dispatchToThread", {
                threadId: targetId,
                message: instruction,
              });
              return {
                output: {
                  ok: true,
                  threadId: targetId,
                  status: res.status,
                  note: "Started asynchronously. You will receive an [INTERNAL RESULT] when finished.",
                },
                scheduling: "SILENT",
              };
            }
            if (name === "abort_coding_task") {
              const targetId =
                typeof args.threadId === "string" && args.threadId.trim()
                  ? args.threadId.trim()
                  : currentThreadId;
              setActivityNote("Stopping current task…");
              await rpc.call("stopThread", { threadId: targetId });
              if (targetId === currentThreadId) setAgentWorking(false);
              return {
                output: { ok: true, threadId: targetId, note: "Stopped active work." },
              };
            }
            if (name === "list_projects") {
              const res = await rpc.call("listProjects");
              return { output: { ok: true, projects: res.projects } };
            }
            if (name === "read_thread" || name === "get_live_context") {
              const targetId =
                typeof args.threadId === "string" && args.threadId.trim()
                  ? args.threadId.trim()
                  : undefined;
              const query =
                typeof args.query === "string" && args.query.trim()
                  ? args.query.trim()
                  : undefined;
              const st = await rpc.call("getThreadStatus", {
                ...(targetId
                  ? { threadId: targetId }
                  : !query
                    ? { threadId: currentThreadId }
                    : {}),
                ...(query ? { query } : {}),
              });
              if (st.threadId === currentThreadId) {
                setAgentWorking(st.status === "active");
              }
              return {
                output: {
                  threadId: st.threadId,
                  projectName: st.projectName,
                  status: st.status,
                  title: st.title,
                  runningTasks: st.runningTasks,
                  lastAssistantText: st.lastAssistantText || "(none yet)",
                  recentTurns: st.recentTurns,
                },
              };
            }
            if (name === "list_threads") {
              const filter = args.filter === "running" ? "running" : "all";
              const project =
                typeof args.project === "string" && args.project.trim()
                  ? args.project.trim()
                  : undefined;
              const query =
                typeof args.query === "string" && args.query.trim()
                  ? args.query.trim()
                  : undefined;
              const res = await rpc.call("listThreads", {
                filter,
                ...(project ? { project } : {}),
                ...(query ? { query } : {}),
              });
              return { output: { ok: true, currentThreadId, threads: res.threads } };
            }
            if (name === "switch_thread") {
              const nextThreadId =
                typeof args.threadId === "string" && args.threadId.trim()
                  ? args.threadId.trim()
                  : undefined;
              const query =
                typeof args.query === "string" && args.query.trim()
                  ? args.query.trim()
                  : undefined;
              const project =
                typeof args.project === "string" && args.project.trim()
                  ? args.project.trim()
                  : undefined;
              if (nextThreadId && nextThreadId.startsWith("thr_")) {
                activeThreadIdRef.current = nextThreadId;
                navigate.toThread(nextThreadId);
              }
              const res = await rpc.call("switchThread", {
                ...(currentThreadId ? { fromThreadId: currentThreadId } : {}),
                ...(nextThreadId ? { threadId: nextThreadId } : {}),
                ...(query ? { query } : {}),
                ...(project ? { project } : {}),
              });
              activeThreadIdRef.current = res.threadId;
              controller.rebind(res.threadId, res.threadTitle);
              if (!nextThreadId || nextThreadId !== res.threadId) {
                navigate.toThread(res.threadId);
              }
              setAgentWorking(res.threadStatus === "active");
              setActivityNote(`Switched to ${res.threadTitle}`);
              return {
                output: {
                  ok: true,
                  threadId: res.threadId,
                  threadTitle: res.threadTitle,
                  status: res.threadStatus,
                  ...(isGemini ? { context: res.contextUpdateText } : {}),
                },
                switchedSessionUpdate: res.sessionUpdate,
                switchedContextText: res.contextUpdateText,
              };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
          } catch (err) {
            return {
              output: {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              },
            };
          }
        };

        const handleToolCall = async (
          callId: string,
          name: string,
          rawArgs: string,
        ) => {
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(rawArgs || "{}");
            if (parsed && typeof parsed === "object") {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            args = {};
          }
          const res = await executeBridgeTool(name, args);
          sendWsJson({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: JSON.stringify(res.output),
            },
          });
          if (res.switchedSessionUpdate) {
            sendWsJson(res.switchedSessionUpdate);
          }
          sendWsJson({ type: "response.create" });
        };

        const handleGeminiToolCalls = async (
          fcs: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>,
        ) => {
          const functionResponses: Array<{
            id: string;
            name: string;
            scheduling: "WHEN_IDLE" | "SILENT";
            response: Record<string, unknown>;
          }> = [];
          for (const fc of fcs) {
            if (!fc.id || !fc.name) continue;
            const res = await executeBridgeTool(fc.name, fc.args ?? {});
            functionResponses.push({
              id: fc.id,
              name: fc.name,
              scheduling: res.scheduling ?? "WHEN_IDLE",
              response: res.output,
            });
          }
          if (functionResponses.length > 0) {
            sendWsJson({ toolResponse: { functionResponses } });
          }
        };

        ws.onmessage = (event) => {
          if (cancelled || typeof event.data !== "string") return;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (isGemini) {
            if (msg.setupComplete) {
              geminiReadyRef.current = true;
              sessionStartMsRef.current = Date.now();
              lastActivityMsRef.current = Date.now();
              controller.setMode("live");
              setActivityNote("Live (Gemini) · speak anytime");
              return;
            }
            if (msg.toolCall) {
              const fcs = (
                msg.toolCall as {
                  functionCalls?: Array<{
                    id?: string;
                    name?: string;
                    args?: Record<string, unknown>;
                  }>;
                }
              ).functionCalls;
              if (Array.isArray(fcs) && fcs.length > 0) {
                void handleGeminiToolCalls(fcs);
              }
              return;
            }
            if (msg.serverContent) {
              const sc = msg.serverContent as {
                interrupted?: boolean;
                modelTurn?: {
                  parts?: Array<{
                    inlineData?: { mimeType?: string; data?: string };
                  }>;
                };
              };
              if (sc.interrupted) {
                touchActivity();
                playbackRef.current?.flush();
                setActivityNote("Listening…");
              }
              const parts = sc.modelTurn?.parts;
              if (Array.isArray(parts)) {
                for (const part of parts) {
                  const mime = part.inlineData?.mimeType;
                  const data = part.inlineData?.data;
                  if (mime?.startsWith("audio/") && typeof data === "string") {
                    touchActivity();
                    const rateMatch = mime.match(/rate=(\d+)/i);
                    const rate = rateMatch ? Number(rateMatch[1]) : 24_000;
                    playbackRef.current?.enqueue(
                      data,
                      Number.isFinite(rate) && rate > 0 ? rate : 24_000,
                    );
                  }
                }
              }
              return;
            }
          }

          const type = typeof msg.type === "string" ? msg.type : "";

          if (type === "session.created") {
            applyInitialSessionUpdate();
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
    sessionNonce,
    reconnectNonce,
    rpc,
    navigate,
    pauseSession,
    sendWsJson,
    teardownTransport,
    touchActivity,
  ]);

  // Automatic UI -> Voice sync: whenever the user clicks a different thread in BB while Live Voice is active,
  // seamlessly follow them there without dropping the call.
  useEffect(() => {
    const nextId = bbContext.threadId;
    if (
      mode !== "live" ||
      !nextId ||
      nextId === activeThreadIdRef.current
    ) {
      return;
    }
    const prevId = activeThreadIdRef.current ?? undefined;
    activeThreadIdRef.current = nextId;
    let aborted = false;
    void rpc
      .call("switchThread", {
        ...(prevId ? { fromThreadId: prevId } : {}),
        threadId: nextId,
      })
      .then((res) => {
        if (aborted) return;
        controller.rebind(res.threadId, res.threadTitle);
        setAgentWorking(res.threadStatus === "active");
        setActivityNote(`Following ${res.threadTitle}`);
        if (protocolRef.current === "gemini-live") {
          sendWsJson({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: res.contextUpdateText }] }],
              turnComplete: false,
            },
          });
        } else {
          sendWsJson(res.sessionUpdate);
        }
      })
      .catch(() => {});
    return () => {
      aborted = true;
    };
  }, [bbContext.threadId, mode, rpc, sendWsJson]);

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

interface VoiceCatalogItem {
  id: string;
  title: string;
  description: string;
  sampleUrl: string | null;
  isMine: boolean;
}

interface ProjectVoiceItem {
  projectId: string;
  projectName: string;
  voiceId: string;
  voiceName: string;
}

function VoiceSettingsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<{
    provider: "openrouter" | "fish-audio" | "gemini-live";
    configured: boolean;
    hasFishCatalogKey: boolean;
    defaultVoiceId: string;
    defaultVoiceName: string;
    geminiModel: string;
    geminiVoice: string;
    todayUsedSeconds: number;
    todayEstimatedCostUsd: number;
    dailyBudgetUsd: number;
    idleTimeoutSec: number;
    attachedThreadIds: string[];
  } | null>(null);
  const [voices, setVoices] = useState<VoiceCatalogItem[]>([]);
  const [voiceSource, setVoiceSource] = useState<"fish-api" | "presets">("presets");
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [mineOnly, setMineOnly] = useState(false);
  const [customId, setCustomId] = useState("");
  const [projects, setProjects] = useState<ProjectVoiceItem[]>([]);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  const refreshStatus = useCallback(() => {
    void rpc.call("status").then(setStatus).catch(() => {});
  }, [rpc]);

  const refreshProjects = useCallback(() => {
    void rpc
      .call("listProjectVoices")
      .then((res) => setProjects(res.projects))
      .catch(() => {});
  }, [rpc]);

  const loadVoices = useCallback(
    async (query: string, mine: boolean) => {
      setLoadingVoices(true);
      try {
        const q = query.trim();
        const res = await rpc.call("searchVoices", {
          ...(q ? { query: q } : {}),
          mineOnly: mine,
        });
        setVoices(res.voices);
        setVoiceSource(res.source);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to load Fish Audio voices");
      } finally {
        setLoadingVoices(false);
      }
    },
    [rpc],
  );

  useEffect(() => {
    refreshStatus();
    refreshProjects();
    void loadVoices("", false);
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
    };
  }, [refreshStatus, refreshProjects, loadVoices]);

  const togglePreview = (voice: VoiceCatalogItem) => {
    if (!voice.sampleUrl) return;
    if (playingId === voice.id && previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
      setPlayingId(null);
      return;
    }
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    const audio = new Audio(voice.sampleUrl);
    previewAudioRef.current = audio;
    setPlayingId(voice.id);
    audio.onended = () => {
      if (previewAudioRef.current === audio) {
        previewAudioRef.current = null;
        setPlayingId(null);
      }
    };
    audio.onerror = () => {
      setPlayingId(null);
      toast.error("Could not play voice sample");
    };
    void audio.play().catch(() => setPlayingId(null));
  };

  const applyDefaultVoice = async (voiceId: string, voiceName: string) => {
    try {
      const res = await rpc.call("setDefaultVoice", { voiceId, voiceName });
      toast.success(`Default voice set to ${res.defaultVoiceName}`);
      refreshStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save voice");
    }
  };

  const assignProjectVoice = async (
    projectId: string,
    voiceId: string,
    voiceName: string,
  ) => {
    try {
      await rpc.call("setProjectVoice", { projectId, voiceId, voiceName });
      toast.success(
        voiceId ? `Project voice set to ${voiceName}` : "Project voice reset to default",
      );
      refreshProjects();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update project voice");
    }
  };

  return (
    <div className="space-y-4">
      {/* Status & Usage Card */}
      <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium">Live Voice Status</div>
            <div className="text-xs text-muted-foreground">
              {status
                ? status.provider === "gemini-live"
                  ? `Gemini Live (${status.geminiModel.replace(/^models\//, "")}) · Voice: ${status.geminiVoice}`
                  : `${status.provider === "openrouter" ? "OpenRouter" : "Fish Audio Direct"} · Voice: ${status.defaultVoiceName}`
                : "Loading…"}
            </div>
          </div>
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
                ? "Ready"
                : "API key needed"}
          </span>
        </div>
        {status ? (
          <div className="grid grid-cols-3 gap-2 text-xs text-muted-foreground">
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
              <div className="text-[11px] uppercase tracking-wide">Idle Pause</div>
              <div className="font-mono text-foreground">
                {status.idleTimeoutSec}s ($0/min)
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Fish Audio Voice Picker */}
      <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium">Voice Presets &amp; Fish Audio Library</div>
            <div className="text-xs text-muted-foreground">
              {voiceSource === "presets"
                ? "9 curated studio presets with instant audio preview — or search Fish Audio for any community/cloned voice."
                : "Live Fish Audio search results — preview and click Use to set as default."}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {voiceSource !== "presets" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={() => {
                  setSearchQuery("");
                  setMineOnly(false);
                  void loadVoices("", false);
                }}
              >
                Presets
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => void applyDefaultVoice("", "Reese (Default)")}
            >
              Reset Default
            </Button>
          </div>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void loadVoices(searchQuery, mineOnly);
          }}
        >
          <Input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search Fish Audio voices…"
            className="h-8 flex-1 text-xs"
          />
          {status?.hasFishCatalogKey ? (
            <Button
              type="button"
              size="sm"
              variant={mineOnly ? "default" : "outline"}
              className="h-8 text-xs"
              onClick={() => {
                const next = !mineOnly;
                setMineOnly(next);
                void loadVoices(searchQuery, next);
              }}
            >
              My Voices
            </Button>
          ) : null}
          <Button type="submit" size="sm" className="h-8 text-xs" disabled={loadingVoices}>
            {loadingVoices ? "Searching…" : "Search"}
          </Button>
        </form>

        <div className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {voices.length === 0 ? (
            <div className="p-3 text-center text-xs text-muted-foreground">
              {loadingVoices ? "Loading voices…" : "No voices found."}
            </div>
          ) : (
            voices.map((v) => {
              const isSelected = (status?.defaultVoiceId ?? "") === v.id;
              return (
                <div
                  key={v.id || "default"}
                  className="flex items-center gap-2.5 px-3 py-2 text-xs"
                >
                  {v.sampleUrl ? (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="size-7 shrink-0"
                      aria-label={`Preview ${v.title}`}
                      onClick={() => togglePreview(v)}
                    >
                      <Icon
                        name={playingId === v.id ? "Square" : "Volume2"}
                        className="size-3.5"
                      />
                    </Button>
                  ) : (
                    <span className="size-7 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-medium">
                      <span className="truncate">{v.title}</span>
                      {isSelected ? (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                          Active
                        </span>
                      ) : null}
                    </div>
                    {v.description ? (
                      <div className="truncate text-[11px] text-muted-foreground">
                        {v.description}
                      </div>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant={isSelected ? "secondary" : "outline"}
                    className="h-7 shrink-0 px-2.5 text-xs"
                    disabled={isSelected}
                    onClick={() => void applyDefaultVoice(v.id, v.title)}
                  >
                    {isSelected ? "Selected" : "Use"}
                  </Button>
                </div>
              );
            })
          )}
        </div>

        {/* Custom 32-hex ID input */}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!customId.trim()) return;
            void applyDefaultVoice(customId.trim(), customId.trim().slice(0, 8)).then(() =>
              setCustomId(""),
            );
          }}
        >
          <Input
            value={customId}
            onChange={(e) => setCustomId(e.target.value)}
            placeholder="Or paste any 32-char Fish Audio voice ID…"
            className="h-8 flex-1 font-mono text-xs"
          />
          <Button type="submit" size="sm" variant="secondary" className="h-8 text-xs">
            Apply ID
          </Button>
        </form>
      </div>

      {/* Per-Project Voice Overrides */}
      {projects.length > 0 ? (
        <div className="space-y-2.5 rounded-lg border border-border bg-card p-4 text-sm">
          <div>
            <div className="font-medium">Per-Project Voice Overrides</div>
            <div className="text-xs text-muted-foreground">
              Assign your currently active default voice ({status?.defaultVoiceName ?? "Reese"}) to specific BB projects, or inherit default.
            </div>
          </div>
          <div className="divide-y divide-border rounded-md border border-border">
            {projects.map((p) => (
              <div
                key={p.projectId}
                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{p.projectName}</div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {p.voiceName}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {status?.defaultVoiceId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2 text-xs"
                      onClick={() =>
                        void assignProjectVoice(
                          p.projectId,
                          status.defaultVoiceId,
                          status.defaultVoiceName,
                        )
                      }
                    >
                      Assign active
                    </Button>
                  ) : null}
                  {p.voiceId ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={() => void assignProjectVoice(p.projectId, "", "")}
                    >
                      Clear
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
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
