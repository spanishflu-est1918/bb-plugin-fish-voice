import {
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import WebSocket from "ws";
import { z } from "zod";
import {
  FISH_REALTIME_MODEL,
  FISH_REALTIME_WS_URL,
  FishTokenMintError,
  OPENROUTER_FISH_REALTIME_MODEL,
  OPENROUTER_REALTIME_WS_URL,
  buildSessionUpdateEvent,
  buildVoiceShellInstructions,
  estimateSessionCostUsd,
  mintFishRealtimeToken,
  sanitizeFishVoiceId,
  truncateForSpeech,
  type RealtimeMessageContext,
  type VoiceProvider,
} from "./src/fish-realtime.js";

export const VOICE_THREAD_CHANNEL = "voice:thread";

export type VoiceThreadEventPayload =
  | { kind: "active"; threadId: string; status: string }
  | {
      kind: "idle";
      threadId: string;
      status: string;
      summary: string;
    }
  | { kind: "failed"; threadId: string; error: string }
  | { kind: "interaction_pending"; threadId: string; title: string };

const sessionUpdateSchema = z.object({
  type: z.literal("session.update"),
  session: z.object({
    type: z.literal("realtime"),
    instructions: z.string(),
    tools: z.array(z.any()),
    tool_choice: z.literal("auto"),
    audio: z
      .object({
        output: z
          .object({
            voice: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
  }),
});

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z.object({
      provider: z.enum(["openrouter", "fish-audio"]),
      configured: z.boolean(),
      defaultVoiceId: z.string(),
      idleTimeoutSec: z.number(),
      mutePauseSec: z.number(),
      maxSessionSec: z.number(),
      dailyBudgetUsd: z.number(),
      todayUsedSeconds: z.number(),
      todayEstimatedCostUsd: z.number(),
      budgetExceeded: z.boolean(),
      attachedThreadIds: z.array(z.string()),
    }),
  },
  createSession: {
    input: z
      .object({
        threadId: z.string().min(1),
        voiceId: z.string().optional(),
      })
      .strict(),
    output: z.object({
      transport: z.enum(["direct", "relay"]),
      wsUrl: z.string(),
      token: z.string().optional(),
      expiresAt: z.string().optional(),
      model: z.string(),
      threadId: z.string(),
      threadTitle: z.string(),
      threadStatus: z.string(),
      sessionUpdate: sessionUpdateSchema,
      guardrails: z.object({
        idleTimeoutSec: z.number(),
        mutePauseSec: z.number(),
        maxSessionSec: z.number(),
        dailyBudgetUsd: z.number(),
        todayEstimatedCostUsd: z.number(),
      }),
    }),
  },
  detachSession: {
    input: z
      .object({
        threadId: z.string().min(1),
        elapsedSeconds: z.number().min(0).max(86_400),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      todayUsedSeconds: z.number(),
      todayEstimatedCostUsd: z.number(),
    }),
  },
  dispatchToThread: {
    input: z
      .object({
        threadId: z.string().min(1),
        message: z.string().trim().min(1).max(16_000),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      threadId: z.string(),
      status: z.string(),
    }),
  },
  stopThread: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  getThreadStatus: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: z.object({
      threadId: z.string(),
      title: z.string(),
      status: z.string(),
      runningTasks: z.array(z.string()),
      lastAssistantText: z.string(),
      recentTurns: z.array(
        z.object({
          role: z.enum(["user", "assistant"]),
          text: z.string(),
        }),
      ),
    }),
  },
});

interface DailyUsageRecord {
  seconds: number;
  sessions: number;
}

function todayUsageKey(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `usage:${yyyy}-${mm}-${dd}`;
}

function extractRecentMessages(timeline: unknown): RealtimeMessageContext[] {
  const out: RealtimeMessageContext[] = [];
  if (!timeline || typeof timeline !== "object") return out;
  const rec = timeline as Record<string, unknown>;
  const rows = Array.isArray(rec.rows)
    ? rec.rows
    : Array.isArray(rec.items)
      ? rec.items
      : [];

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const kind = typeof item.kind === "string" ? item.kind : "";
    const roleRaw = typeof item.role === "string" ? item.role : "";
    const textCandidate =
      typeof item.text === "string"
        ? item.text
        : typeof item.content === "string"
          ? item.content
          : typeof item.summary === "string"
            ? item.summary
            : "";
    if (!textCandidate.trim()) continue;
    if (
      roleRaw === "user" ||
      kind === "user-message" ||
      kind === "user"
    ) {
      out.push({ role: "user", text: textCandidate });
    } else if (
      roleRaw === "assistant" ||
      kind === "assistant-message" ||
      kind === "assistant"
    ) {
      out.push({ role: "assistant", text: textCandidate });
    }
  }
  return out.slice(-8);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    provider: {
      type: "select",
      label: "Realtime Provider",
      options: ["openrouter", "fish-audio"],
      experimental_optionLabels: {
        openrouter: "OpenRouter (fish-audio/realtime-1-mini)",
        "fish-audio": "Fish Audio Direct (realtime-1-mini)",
      },
      default: "openrouter",
    },
    openrouterApiKey: {
      type: "string",
      label: "OpenRouter API key",
      secret: true,
    },
    fishApiKey: {
      type: "string",
      label: "Fish Audio API key (optional, for Direct provider)",
      secret: true,
    },
    defaultVoiceId: {
      type: "string",
      label: "Default Fish Voice ID (32-char hex, optional)",
      default: "",
    },
    idleTimeoutSec: {
      type: "number",
      label: "Idle auto-pause (seconds)",
      experimental_schema: z.number().int().min(15).max(600),
      default: 90,
    },
    mutePauseSec: {
      type: "number",
      label: "Auto-pause when muted (seconds)",
      experimental_schema: z.number().int().min(5).max(300),
      default: 20,
    },
    maxSessionSec: {
      type: "number",
      label: "Max session duration (seconds)",
      experimental_schema: z.number().int().min(60).max(3600),
      default: 1800,
    },
    dailyBudgetUsd: {
      type: "number",
      label: "Soft daily budget cap (USD)",
      experimental_schema: z.number().min(0.1).max(100),
      default: 2,
    },
  });

  const attachedThreads = new Map<string, number>();

  function resolveProviderConfig(cfg: Awaited<ReturnType<typeof settings.get>>): {
    provider: VoiceProvider;
    apiKey: string;
    model: string;
    upstreamWsUrl: string;
  } {
    const provider: VoiceProvider =
      cfg.provider === "fish-audio" ? "fish-audio" : "openrouter";
    if (provider === "openrouter") {
      return {
        provider,
        apiKey: cfg.openrouterApiKey?.trim() ?? "",
        model: OPENROUTER_FISH_REALTIME_MODEL,
        upstreamWsUrl: OPENROUTER_REALTIME_WS_URL,
      };
    }
    return {
      provider,
      apiKey: cfg.fishApiKey?.trim() ?? "",
      model: FISH_REALTIME_MODEL,
      upstreamWsUrl: FISH_REALTIME_WS_URL,
    };
  }

  const initialCfg = await settings.get();
  if (!resolveProviderConfig(initialCfg).apiKey) {
    bb.status.needsConfiguration(
      "Set openrouterApiKey (or fishApiKey) in Settings → Fish Voice.",
    );
  }

  async function readTodayUsage(): Promise<DailyUsageRecord> {
    const stored = await bb.storage.kv.get<DailyUsageRecord>(todayUsageKey());
    if (!stored || typeof stored.seconds !== "number") {
      return { seconds: 0, sessions: 0 };
    }
    return stored;
  }

  async function recordUsage(elapsedSeconds: number): Promise<DailyUsageRecord> {
    const current = await readTodayUsage();
    const next: DailyUsageRecord = {
      seconds: Math.round(current.seconds + Math.max(0, elapsedSeconds)),
      sessions: current.sessions + 1,
    };
    await bb.storage.kv.set(todayUsageKey(), next);
    return next;
  }

  // Push async thread lifecycle events to active voice clients.
  bb.events.on("thread.active", ({ thread }) => {
    if (!attachedThreads.has(thread.id)) return;
    const payload: VoiceThreadEventPayload = {
      kind: "active",
      threadId: thread.id,
      status: thread.status,
    };
    bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (!attachedThreads.has(thread.id)) return;
    const payload: VoiceThreadEventPayload = {
      kind: "idle",
      threadId: thread.id,
      status: thread.status,
      summary: truncateForSpeech(
        lastAssistantText ?? "The agent finished its turn.",
        900,
      ),
    };
    bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
  });

  bb.events.on("thread.failed", ({ thread, error }) => {
    if (!attachedThreads.has(thread.id)) return;
    const payload: VoiceThreadEventPayload = {
      kind: "failed",
      threadId: thread.id,
      error: truncateForSpeech(error ?? "The agent turn failed.", 300),
    };
    bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
  });

  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    if (!attachedThreads.has(thread.id)) return;
    const payloadObj = interaction.payload as { title?: unknown } | undefined;
    const title =
      typeof payloadObj?.title === "string"
        ? payloadObj.title
        : "The agent is waiting for your input.";
    const payload: VoiceThreadEventPayload = {
      kind: "interaction_pending",
      threadId: thread.id,
      title: truncateForSpeech(title, 240),
    };
    bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
  });

  bb.rpc.register(rpcContract, {
    async status() {
      const cfg = await settings.get();
      const resolved = resolveProviderConfig(cfg);
      const usage = await readTodayUsage();
      const todayEstimatedCostUsd = Number(
        estimateSessionCostUsd(usage.seconds).toFixed(4),
      );
      return {
        provider: resolved.provider,
        configured: Boolean(resolved.apiKey),
        defaultVoiceId: cfg.defaultVoiceId.trim(),
        idleTimeoutSec: cfg.idleTimeoutSec,
        mutePauseSec: cfg.mutePauseSec,
        maxSessionSec: cfg.maxSessionSec,
        dailyBudgetUsd: cfg.dailyBudgetUsd,
        todayUsedSeconds: usage.seconds,
        todayEstimatedCostUsd,
        budgetExceeded: todayEstimatedCostUsd >= cfg.dailyBudgetUsd,
        attachedThreadIds: Array.from(attachedThreads.keys()),
      };
    },

    async createSession({ threadId, voiceId }) {
      const cfg = await settings.get();
      const resolved = resolveProviderConfig(cfg);
      if (!resolved.apiKey) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message:
            resolved.provider === "openrouter"
              ? "OpenRouter API key is not configured. Set openrouterApiKey in Fish Voice settings."
              : "Fish Audio API key is not configured. Set fishApiKey in Fish Voice settings.",
        });
      }

      const usage = await readTodayUsage();
      const todayEstimatedCostUsd = Number(
        estimateSessionCostUsd(usage.seconds).toFixed(4),
      );

      const thread = await bb.sdk.threads.get({ threadId });
      let recentMessages: RealtimeMessageContext[] = [];
      let runningTasks: string[] = [];
      try {
        const timeline = await bb.sdk.threads.timeline({ threadId });
        recentMessages = extractRecentMessages(timeline);
      } catch {
        // Fallback to last output if timeline shape differs.
      }
      if (recentMessages.length === 0) {
        try {
          const out = await bb.sdk.threads.output({ threadId });
          if (out.output?.trim()) {
            recentMessages = [{ role: "assistant", text: out.output }];
          }
        } catch {
          // Non-fatal: start without recent context.
        }
      }
      try {
        const bg = await bb.sdk.threads.experimental_backgroundTasks.list({
          threadId,
        });
        runningTasks = bg.backgroundTasks
          .filter((t) => t.taskStatus === "running" || t.taskStatus === "pending")
          .map((t) => t.description)
          .filter(Boolean)
          .slice(0, 5);
      } catch {
        // Non-fatal if background tasks API unavailable.
      }

      const instructions = buildVoiceShellInstructions({
        threadTitle: thread.title,
        threadStatus: thread.status,
        providerId: thread.providerId,
        runningTasks,
        recentMessages,
      });

      const resolvedVoice =
        sanitizeFishVoiceId(voiceId) ??
        sanitizeFishVoiceId(cfg.defaultVoiceId);

      let transport: "direct" | "relay" = "relay";
      let wsUrl = `/api/v1/plugins/${bb.pluginId}/http/realtime`;
      let token: string | undefined;
      let expiresAt: string | undefined;

      if (resolved.provider === "fish-audio") {
        try {
          const minted = await mintFishRealtimeToken(resolved.apiKey, {
            maxSessionDurationSeconds: cfg.maxSessionSec,
            ttlSeconds: 120,
          });
          transport = "direct";
          wsUrl = FISH_REALTIME_WS_URL;
          token = minted.token;
          expiresAt = minted.expiresAt;
        } catch (err) {
          if (
            !(
              err instanceof FishTokenMintError &&
              (err.code === "classic_key_cannot_mint" || err.status === 403)
            )
          ) {
            throw err;
          }
        }
      }

      attachedThreads.set(threadId, Date.now());
      bb.log.info(
        `Prepared ${resolved.provider} Realtime session (${transport}) for thread ${threadId}`,
      );

      return {
        transport,
        wsUrl,
        ...(token ? { token } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        model: resolved.model,
        threadId,
        threadTitle: thread.title || "Untitled thread",
        threadStatus: thread.status,
        sessionUpdate: buildSessionUpdateEvent({
          instructions,
          voice: resolvedVoice,
          model: resolved.model,
        }),
        guardrails: {
          idleTimeoutSec: cfg.idleTimeoutSec,
          mutePauseSec: cfg.mutePauseSec,
          maxSessionSec: cfg.maxSessionSec,
          dailyBudgetUsd: cfg.dailyBudgetUsd,
          todayEstimatedCostUsd,
        },
      };
    },

    async detachSession({ threadId, elapsedSeconds }) {
      attachedThreads.delete(threadId);
      const usage = await recordUsage(elapsedSeconds);
      return {
        ok: true,
        todayUsedSeconds: usage.seconds,
        todayEstimatedCostUsd: Number(
          estimateSessionCostUsd(usage.seconds).toFixed(4),
        ),
      };
    },

    async dispatchToThread({ threadId, message }) {
      attachedThreads.set(threadId, Date.now());
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text: message, mentions: [] }],
      });
      const thread = await bb.sdk.threads.get({ threadId });
      return {
        ok: true,
        threadId,
        status: thread.status,
      };
    },

    async stopThread({ threadId }) {
      await bb.sdk.threads.stop({ threadId });
      return { ok: true };
    },

    async getThreadStatus({ threadId }) {
      const thread = await bb.sdk.threads.get({ threadId });
      let lastText = "";
      let recentTurns: RealtimeMessageContext[] = [];
      let runningTasks: string[] = [];
      try {
        const out = await bb.sdk.threads.output({ threadId });
        lastText = truncateForSpeech(out.output, 900);
      } catch {
        lastText = "";
      }
      try {
        const timeline = await bb.sdk.threads.timeline({ threadId });
        recentTurns = extractRecentMessages(timeline)
          .slice(-4)
          .map((m) => ({ role: m.role, text: truncateForSpeech(m.text, 280) }));
      } catch {
        recentTurns = [];
      }
      try {
        const bg = await bb.sdk.threads.experimental_backgroundTasks.list({
          threadId,
        });
        runningTasks = bg.backgroundTasks
          .filter((t) => t.taskStatus === "running" || t.taskStatus === "pending")
          .map((t) => t.description)
          .filter(Boolean)
          .slice(0, 5);
      } catch {
        runningTasks = [];
      }
      return {
        threadId,
        title: thread.title || "Untitled thread",
        status: thread.status,
        runningTasks,
        lastAssistantText: lastText,
        recentTurns,
      };
    },
  });

  bb.cli.register({
    name: "fish-voice",
    summary: "Inspect Fish Voice real-time voice plugin status",
    commands: [
      {
        name: "status",
        summary: "Show configuration, active voice threads, and today's usage",
        usage: "bb fish-voice status [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command] = argv.filter((arg) => arg !== "--json");
      if (!command || command === "status") {
        const cfg = await settings.get();
        const resolved = resolveProviderConfig(cfg);
        const usage = await readTodayUsage();
        const cost = Number(estimateSessionCostUsd(usage.seconds).toFixed(4));
        const info = {
          provider: resolved.provider,
          configured: Boolean(resolved.apiKey),
          model: resolved.model,
          defaultVoiceId: cfg.defaultVoiceId.trim() || "(default)",
          idleTimeoutSec: cfg.idleTimeoutSec,
          mutePauseSec: cfg.mutePauseSec,
          maxSessionSec: cfg.maxSessionSec,
          dailyBudgetUsd: cfg.dailyBudgetUsd,
          todayUsedSeconds: usage.seconds,
          todayEstimatedCostUsd: cost,
          attachedThreads: Array.from(attachedThreads.keys()),
        };
        if (json) {
          return { exitCode: 0, stdout: JSON.stringify(info, null, 2) };
        }
        return {
          exitCode: 0,
          stdout: [
            `Fish Voice (${info.provider} · ${info.model})`,
            `  Configured:       ${info.configured ? "yes" : "no (set openrouterApiKey or fishApiKey in Settings → Fish Voice)"}`,
            `  Default voice:    ${info.defaultVoiceId}`,
            `  Guardrails:       idle ${info.idleTimeoutSec}s | mute-pause ${info.mutePauseSec}s | cap ${info.maxSessionSec}s`,
            `  Today's usage:    ${info.todayUsedSeconds}s (~$${info.todayEstimatedCostUsd.toFixed(2)} / $${info.dailyBudgetUsd.toFixed(2)} cap)`,
            `  Attached threads: ${info.attachedThreads.length ? info.attachedThreads.join(", ") : "none"}`,
          ].join("\n"),
        };
      }
      return {
        exitCode: 0,
        stdout: "Usage: bb fish-voice status [--json]",
      };
    },
  });

  // Authenticated server-side WebSocket relay for classic Fish Audio API keys
  // (keeps fishApiKey strictly on the server while bridging full-duplex PCM16 frames).
  const activeRelays = new Set<WebSocket>();
  bb.http.experimental_websocket(
    "/realtime",
    () => {
      let upstream: WebSocket | null = null;
      const pendingFrames: string[] = [];

      return {
        onOpen(clientSocket) {
          void settings.get().then((cfg) => {
            const resolved = resolveProviderConfig(cfg);
            if (!resolved.apiKey) {
              clientSocket.send(
                JSON.stringify({
                  type: "error",
                  error: {
                    message:
                      resolved.provider === "openrouter"
                        ? "OpenRouter API key is not configured."
                        : "Fish Audio API key is not configured.",
                  },
                }),
              );
              clientSocket.close(1008, "Missing API key");
              return;
            }

            const headers: Record<string, string> = {
              Authorization: `Bearer ${resolved.apiKey}`,
            };
            if (resolved.provider === "openrouter") {
              headers["X-OpenRouter-Title"] = "BB Fish Voice";
            }

            const ws = new WebSocket(resolved.upstreamWsUrl, { headers });
            upstream = ws;
            activeRelays.add(ws);

            ws.on("open", () => {
              for (const frame of pendingFrames.splice(0)) {
                ws.send(frame);
              }
            });

            ws.on("message", (data) => {
              const text =
                typeof data === "string" ? data : data.toString("utf8");
              try {
                clientSocket.send(text);
              } catch {
                // Client socket already closed.
              }
            });

            ws.on("unexpected-response", (_req, res) => {
              const code = res.statusCode ?? 502;
              const message =
                code === 402
                  ? resolved.provider === "openrouter"
                    ? "OpenRouter credits are empty (HTTP 402). Top up at https://openrouter.ai/settings/credits."
                    : "Fish Audio account balance is empty (HTTP 402). Top up at https://fish.audio/app/developers/billing."
                  : `${resolved.provider} Realtime rejected connection (HTTP ${code}).`;
              try {
                clientSocket.send(
                  JSON.stringify({ type: "error", error: { message, code } }),
                );
                clientSocket.close(1008, message.slice(0, 120));
              } catch {
                // Ignore close error.
              }
            });

            ws.on("error", () => {
              try {
                clientSocket.close(1011, "Upstream Fish Audio connection error");
              } catch {
                // Ignore close error.
              }
            });

            ws.on("close", (code) => {
              activeRelays.delete(ws);
              if (upstream === ws) upstream = null;
              try {
                clientSocket.close(code === 1000 ? 1000 : 1011);
              } catch {
                // Ignore close error.
              }
            });
          });
        },
        onMessage(_clientSocket, data) {
          const text =
            typeof data === "string"
              ? data
              : new TextDecoder().decode(data);
          if (upstream && upstream.readyState === WebSocket.OPEN) {
            upstream.send(text);
          } else if (pendingFrames.length < 64) {
            pendingFrames.push(text);
          }
        },
        onClose() {
          pendingFrames.length = 0;
          if (upstream) {
            activeRelays.delete(upstream);
            try {
              upstream.close();
            } catch {
              // Ignore close error.
            }
            upstream = null;
          }
        },
      };
    },
    { auth: "local" },
  );

  bb.onDispose(() => {
    attachedThreads.clear();
    for (const ws of activeRelays) {
      try {
        ws.close();
      } catch {
        // Ignore close error.
      }
    }
    activeRelays.clear();
  });
}
