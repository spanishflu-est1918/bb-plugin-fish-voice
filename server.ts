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
  GEMINI_LIVE_MODELS,
  GEMINI_LIVE_WS_BASE,
  GEMINI_PREBUILT_VOICES,
  OPENROUTER_FISH_REALTIME_MODEL,
  OPENROUTER_REALTIME_WS_URL,
  VOICE_THREAD_CHANNEL,
  buildGeminiSetupMessage,
  buildSessionUpdateEvent,
  buildVoiceShellInstructions,
  estimateSessionCostUsd,
  mintFishRealtimeToken,
  sanitizeFishVoiceId,
  sanitizeGeminiVoice,
  truncateForSpeech,
  type RealtimeMessageContext,
  type VoiceProvider,
  type VoiceThreadEventPayload,
  type WorkspaceProjectEntry,
  type WorkspaceThreadEntry,
} from "./src/fish-realtime.js";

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

const voiceCatalogItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  sampleUrl: z.string().nullable(),
  isMine: z.boolean(),
});

const threadSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string(),
});

export const rpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z.object({
      provider: z.enum(["openrouter", "fish-audio", "gemini-live"]),
      configured: z.boolean(),
      hasFishCatalogKey: z.boolean(),
      defaultVoiceId: z.string(),
      defaultVoiceName: z.string(),
      geminiModel: z.string(),
      geminiVoice: z.string(),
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
  searchVoices: {
    input: z
      .object({
        query: z.string().max(120).optional(),
        mineOnly: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      voices: z.array(voiceCatalogItemSchema),
      source: z.enum(["fish-api", "presets"]),
    }),
  },
  setDefaultVoice: {
    input: z
      .object({
        voiceId: z.string().max(64),
        voiceName: z.string().max(120).optional(),
      })
      .strict(),
    output: z.object({
      defaultVoiceId: z.string(),
      defaultVoiceName: z.string(),
    }),
  },
  listProjectVoices: {
    input: z.null(),
    output: z.object({
      projects: z.array(
        z.object({
          projectId: z.string(),
          projectName: z.string(),
          voiceId: z.string(),
          voiceName: z.string(),
        }),
      ),
    }),
  },
  setProjectVoice: {
    input: z
      .object({
        projectId: z.string().min(1),
        voiceId: z.string().max(64),
        voiceName: z.string().max(120).optional(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  listProjects: {
    input: z.null(),
    output: z.object({
      projects: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          runningCount: z.number(),
          recentThreads: z.array(threadSummarySchema),
        }),
      ),
    }),
  },
  listThreads: {
    input: z
      .object({
        project: z.string().max(120).optional(),
        filter: z.enum(["all", "running"]).optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    output: z.object({
      threads: z.array(threadSummarySchema),
    }),
  },
  switchThread: {
    input: z
      .object({
        fromThreadId: z.string().optional(),
        threadId: z.string().optional(),
        query: z.string().max(120).optional(),
        project: z.string().max(120).optional(),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      threadId: z.string(),
      threadTitle: z.string(),
      threadStatus: z.string(),
      voiceId: z.string().optional(),
      sessionUpdate: sessionUpdateSchema,
      contextUpdateText: z.string(),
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
      protocol: z.enum(["openai-realtime", "gemini-live"]),
      transport: z.enum(["direct", "relay"]),
      wsUrl: z.string(),
      token: z.string().optional(),
      expiresAt: z.string().optional(),
      model: z.string(),
      threadId: z.string(),
      threadTitle: z.string(),
      threadStatus: z.string(),
      sessionUpdate: sessionUpdateSchema.optional(),
      geminiSetup: z.any().optional(),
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
        threadId: z.string().optional(),
        query: z.string().max(120).optional(),
      })
      .strict(),
    output: z.object({
      threadId: z.string(),
      title: z.string(),
      projectName: z.string(),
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

interface VoiceOverrideEntry {
  voiceId: string;
  voiceName: string;
}

const CURATED_FISH_PRESETS: Array<{
  id: string;
  title: string;
  description: string;
  sampleUrl: string | null;
  isMine: boolean;
}> = [
  {
    id: "",
    title: "Reese (Fish Default)",
    description: "Built-in default Realtime1-Mini conversational voice.",
    sampleUrl: null,
    isMine: false,
  },
  {
    id: "e47ccbcdcf4642f2b4b2174e3938cca7",
    title: "AI Assistant",
    description: "Clear, crisp, neutral assistant voice.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/a0c5085caaf84862b0f4dd80e9fe5d6f.mp3",
    isMine: false,
  },
  {
    id: "b233b95443144019bf4f9581284a1055",
    title: "Lisa (Clear Female)",
    description: "Clear, conversational female voice for technical walk-throughs.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/47efdc490ac243499089046a1f94c3a0.mp3",
    isMine: false,
  },
  {
    id: "933563129e564b19a115bedd57b7406a",
    title: "Sarah (Engaged Female)",
    description: "Warm, engaged female conversational speaker.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/4e204945670c460c86fdab57512cb308.mp3",
    isMine: false,
  },
  {
    id: "1ec44051717d47c7a8cba49b7ec57950",
    title: "Adriana (Warm Female)",
    description: "Warm, natural conversational female voice.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/ed32f026a1ed4f5dbf8c5f76afbca3dd.mp3",
    isMine: false,
  },
  {
    id: "d3887d0374974c69893468c3372740e9",
    title: "Calm Conversational (Male)",
    description: "Calm, clear, measured male voice.",
    sampleUrl:
      "https://platform.r2.fish.audio/tasks/2026-09-06/fd7eaf0ffd3f493ea4b5200bd1f69b06.mp3",
    isMine: false,
  },
  {
    id: "0568d1965123484c9a6275bbb18b8e95",
    title: "Verity (Energetic Male)",
    description: "Energetic, friendly young male assistant voice.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/dedf6a184529412e949ecb6f866bea4b.mp3",
    isMine: false,
  },
  {
    id: "542fc7aab61e4561bae5ebd536d717c0",
    title: "Conversational Narrator (Male)",
    description: "Clear, engaging, professional male narrator.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/0883e673cf354037a5a0c25563705f76.mp3",
    isMine: false,
  },
  {
    id: "0327fdb5da9e4fd782899a8058c8ae2b",
    title: "Deep Narrator (Male)",
    description: "Deep, authoritative, calm male voice.",
    sampleUrl:
      "https://platform.r2.fish.audio/task/fde911e7bc8744cf831edc31f5b2a495.mp3",
    isMine: false,
  },
];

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
      options: ["openrouter", "fish-audio", "gemini-live"],
      experimental_optionLabels: {
        openrouter: "OpenRouter (fish-audio/realtime-1-mini)",
        "fish-audio": "Fish Audio Direct (realtime-1-mini)",
        "gemini-live": "Gemini Live (models/gemini-4-live)",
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
      label: "Fish Audio API key (optional, for Direct & voice catalog)",
      secret: true,
    },
    geminiApiKey: {
      type: "string",
      label: "Gemini API key (for Gemini Live provider)",
      secret: true,
    },
    geminiModel: {
      type: "select",
      label: "Gemini Live Model",
      options: [...GEMINI_LIVE_MODELS],
      experimental_optionLabels: {
        "models/gemini-4-live": "Gemini 4 Live (Recommended)",
        "models/gemini-3.8-live": "Gemini 3.8 Live",
        "models/gemini-3.1-flash-live-preview": "Gemini 3.1 Flash Live Preview",
        "models/gemini-2.5-flash-native-audio-latest": "Gemini 2.5 Flash Native Audio",
      },
      default: "models/gemini-4-live",
    },
    geminiVoice: {
      type: "select",
      label: "Gemini Live Voice",
      options: GEMINI_PREBUILT_VOICES.map((v) => v.name),
      default: "Aoede",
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
      cfg.provider === "gemini-live"
        ? "gemini-live"
        : cfg.provider === "fish-audio"
          ? "fish-audio"
          : "openrouter";
    if (provider === "gemini-live") {
      const apiKey = cfg.geminiApiKey?.trim() ?? "";
      return {
        provider,
        apiKey,
        model: cfg.geminiModel,
        upstreamWsUrl: `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`,
      };
    }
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
    if (attachedThreads.size === 0) return;
    const detail = truncateForSpeech(error ?? "The agent turn failed.", 240);
    if (attachedThreads.has(thread.id)) {
      const payload: VoiceThreadEventPayload = {
        kind: "failed",
        threadId: thread.id,
        error: detail,
      };
      bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
    } else {
      const payload: VoiceThreadEventPayload = {
        kind: "other_thread_alert",
        threadId: thread.id,
        threadTitle: thread.title || "Another thread",
        reason: "failed",
        detail,
      };
      bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
    }
  });

  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    if (attachedThreads.size === 0) return;
    const payloadObj = interaction.payload as { title?: unknown } | undefined;
    const title = truncateForSpeech(
      typeof payloadObj?.title === "string"
        ? payloadObj.title
        : "Waiting for your input.",
      200,
    );
    if (attachedThreads.has(thread.id)) {
      const payload: VoiceThreadEventPayload = {
        kind: "interaction_pending",
        threadId: thread.id,
        title,
      };
      bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
    } else {
      const payload: VoiceThreadEventPayload = {
        kind: "other_thread_alert",
        threadId: thread.id,
        threadTitle: thread.title || "Another thread",
        reason: "interaction_pending",
        detail: title,
      };
      bb.realtime.publish(VOICE_THREAD_CHANNEL, payload);
    }
  });

  async function readProjectVoices(): Promise<Record<string, VoiceOverrideEntry>> {
    return (
      (await bb.storage.kv.get<Record<string, VoiceOverrideEntry>>(
        "project-voices",
      )) ?? {}
    );
  }

  async function readDefaultVoiceName(defaultVoiceId: string): Promise<string> {
    if (!defaultVoiceId.trim()) return "Reese (Default)";
    const stored = await bb.storage.kv.get<string>("default-voice-name");
    return stored?.trim() || `${defaultVoiceId.slice(0, 8)}…`;
  }

  let cachedWorkspace: {
    atMs: number;
    projects: WorkspaceProjectEntry[];
    allThreads: WorkspaceThreadEntry[];
  } | null = null;

  async function getWorkspaceMap(forceRefresh = false): Promise<{
    projects: WorkspaceProjectEntry[];
    allThreads: WorkspaceThreadEntry[];
  }> {
    if (!forceRefresh && cachedWorkspace && Date.now() - cachedWorkspace.atMs < 10_000) {
      return {
        projects: cachedWorkspace.projects,
        allThreads: cachedWorkspace.allThreads,
      };
    }

    const projectsRes = await bb.sdk.projects.list({ includePersonal: true });
    const projectRows = Array.isArray(projectsRes)
      ? projectsRes
      : ((projectsRes as { projects?: Array<{ id: string; name: string }> })
          .projects ?? []);

    const perProjectResults = await Promise.all(
      projectRows.map(async (p) => {
        try {
          const res = await bb.sdk.threads.list({
            projectId: p.id,
            limit: 6,
            archived: false,
          });
          const rows = Array.isArray(res)
            ? res
            : ((
                res as {
                  threads?: Array<{
                    id: string;
                    title?: string | null;
                    status: string;
                    projectId?: string | null;
                  }>;
                }
              ).threads ?? []);
          const threads: WorkspaceThreadEntry[] = rows.map((t) => ({
            id: t.id,
            title: t.title || "Untitled thread",
            status: t.status,
            projectId: p.id,
            projectName: p.name || p.id,
          }));
          return { id: p.id, name: p.name || p.id, threads };
        } catch {
          return { id: p.id, name: p.name || p.id, threads: [] };
        }
      }),
    );

    const allThreads: WorkspaceThreadEntry[] = [];
    const seen = new Set<string>();
    for (const p of perProjectResults) {
      for (const t of p.threads) {
        if (!seen.has(t.id)) {
          seen.add(t.id);
          allThreads.push(t);
        }
      }
    }

    cachedWorkspace = {
      atMs: Date.now(),
      projects: perProjectResults,
      allThreads,
    };
    return { projects: perProjectResults, allThreads };
  }

  function findBestThreadMatch(
    allThreads: WorkspaceThreadEntry[],
    query?: string,
    project?: string,
  ): WorkspaceThreadEntry | null {
    const pq = (project ?? "").trim().toLowerCase();
    const q = (query ?? "").trim().toLowerCase();
    let pool = allThreads;
    if (pq) {
      const byProj = allThreads.filter(
        (t) =>
          t.projectName.toLowerCase().includes(pq) ||
          (t.projectId ?? "").toLowerCase() === pq,
      );
      if (byProj.length > 0) pool = byProj;
    }
    if (!q) return pool[0] ?? null;
    const exact = pool.find((t) => t.title.toLowerCase() === q);
    if (exact) return exact;
    const substr = pool.find((t) =>
      `${t.title} ${t.projectName} ${t.id}`.toLowerCase().includes(q),
    );
    if (substr) return substr;
    const tokens = q.split(/\s+/).filter((tok) => tok.length >= 2);
    let best: WorkspaceThreadEntry | null = null;
    let bestScore = 0;
    for (const t of pool) {
      const hay = `${t.title} ${t.projectName} ${t.id}`.toLowerCase();
      const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }
    return best;
  }

  async function buildThreadContextForVoice(threadId: string) {
    const t0 = Date.now();
    const [thread, workspace, timeline, bg] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      getWorkspaceMap().catch(() => ({ projects: [], allThreads: [] })),
      bb.sdk.threads.timeline({ threadId }).catch(() => null),
      bb.sdk.threads.experimental_backgroundTasks
        .list({ threadId })
        .catch(() => null),
    ]);

    let recentMessages = timeline ? extractRecentMessages(timeline) : [];
    if (recentMessages.length === 0) {
      try {
        const out = await bb.sdk.threads.output({ threadId });
        if (out.output?.trim()) {
          recentMessages = [{ role: "assistant", text: out.output }];
        }
      } catch {
        // Non-fatal.
      }
    }

    const runningTasks = bg
      ? bg.backgroundTasks
          .filter((t) => t.taskStatus === "running" || t.taskStatus === "pending")
          .map((t) => t.description)
          .filter(Boolean)
          .slice(0, 5)
      : [];

    const projectName =
      workspace.projects.find((p) => p.id === thread.projectId)?.name ??
      thread.projectId ??
      "Personal";

    bb.log.info(
      `[ctx] thread=${threadId} proj=${projectName} built in ${Date.now() - t0}ms (recent=${recentMessages.length}, projects=${workspace.projects.length}, threads=${workspace.allThreads.length})`,
    );
    return {
      thread,
      projectName,
      recentMessages,
      runningTasks,
      availableProjects: workspace.projects,
      availableThreads: workspace.allThreads,
    };
  }

  bb.rpc.register(rpcContract, {
    async status() {
      const cfg = await settings.get();
      const resolved = resolveProviderConfig(cfg);
      const usage = await readTodayUsage();
      const todayEstimatedCostUsd = Number(
        estimateSessionCostUsd(usage.seconds).toFixed(4),
      );
      const defaultVoiceId = cfg.defaultVoiceId.trim();
      return {
        provider: resolved.provider,
        configured: Boolean(resolved.apiKey),
        hasFishCatalogKey: Boolean(cfg.fishApiKey?.trim()),
        defaultVoiceId,
        defaultVoiceName: await readDefaultVoiceName(defaultVoiceId),
        geminiModel: cfg.geminiModel,
        geminiVoice: sanitizeGeminiVoice(cfg.geminiVoice),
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

    async searchVoices({ query, mineOnly }) {
      const q = (query ?? "").trim();
      // Default view (no search query and not Mine Only) always serves clean curated studio presets!
      if (!q && !mineOnly) {
        return { voices: CURATED_FISH_PRESETS, source: "presets" as const };
      }

      const cfg = await settings.get();
      const fishKey = cfg.fishApiKey?.trim();
      if (!fishKey) {
        const ql = q.toLowerCase();
        const filtered = ql
          ? CURATED_FISH_PRESETS.filter(
              (v) =>
                v.title.toLowerCase().includes(ql) ||
                v.description.toLowerCase().includes(ql),
            )
          : CURATED_FISH_PRESETS;
        return { voices: filtered, source: "presets" as const };
      }

      const params = new URLSearchParams({
        page_size: "16",
        sort_by: "score",
      });
      if (q) {
        params.set("title", q);
      } else {
        params.set("language", "en");
      }
      if (mineOnly) {
        params.set("self", "true");
      }

      try {
        const res = await fetch(
          `https://api.fish.audio/model?${params.toString()}`,
          {
            headers: { Authorization: `Bearer ${fishKey}` },
          },
        );
        if (!res.ok) {
          return { voices: CURATED_FISH_PRESETS, source: "presets" as const };
        }
        const payload = (await res.json()) as {
          items?: Array<{
            _id?: unknown;
            id?: unknown;
            title?: unknown;
            description?: unknown;
            samples?: Array<{ audio?: unknown }>;
          }>;
        };
        const items = Array.isArray(payload.items) ? payload.items : [];
        const mapped = items
          .map((m) => {
            const id =
              typeof m._id === "string"
                ? m._id
                : typeof m.id === "string"
                  ? m.id
                  : "";
            if (!sanitizeFishVoiceId(id)) return null;
            const sample =
              Array.isArray(m.samples) && typeof m.samples[0]?.audio === "string"
                ? m.samples[0].audio
                : null;
            return {
              id,
              title: typeof m.title === "string" ? m.title : id.slice(0, 8),
              description:
                typeof m.description === "string"
                  ? m.description.trim().slice(0, 110)
                  : "",
              sampleUrl: sample,
              isMine: Boolean(mineOnly),
            };
          })
          .filter((v): v is NonNullable<typeof v> => v !== null);
        return { voices: mapped, source: "fish-api" as const };
      } catch {
        return { voices: CURATED_FISH_PRESETS, source: "presets" as const };
      }
    },

    async setDefaultVoice({ voiceId, voiceName }) {
      const trimmed = voiceId.trim();
      const sanitized = trimmed ? sanitizeFishVoiceId(trimmed) : "";
      if (trimmed && !sanitized) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Fish Audio voice ID must be a 32-character hex string (or empty for default).",
        });
      }
      const nextId = sanitized ?? "";
      await settings.experimental_set({ defaultVoiceId: nextId });
      const nextName = nextId
        ? voiceName?.trim() || `${nextId.slice(0, 8)}…`
        : "Reese (Default)";
      await bb.storage.kv.set("default-voice-name", nextName);
      return { defaultVoiceId: nextId, defaultVoiceName: nextName };
    },

    async listProjectVoices() {
      const overrides = await readProjectVoices();
      const projectsRes = await bb.sdk.projects.list({ includePersonal: true });
      const rows = Array.isArray(projectsRes)
        ? projectsRes
        : ((projectsRes as { projects?: Array<{ id: string; name: string }> })
            .projects ?? []);
      return {
        projects: rows.map((p) => {
          const ov = overrides[p.id];
          return {
            projectId: p.id,
            projectName: p.name || p.id,
            voiceId: ov?.voiceId ?? "",
            voiceName: ov?.voiceName ?? "Inherit default",
          };
        }),
      };
    },

    async setProjectVoice({ projectId, voiceId, voiceName }) {
      const overrides = await readProjectVoices();
      const trimmed = voiceId.trim();
      if (!trimmed) {
        delete overrides[projectId];
      } else {
        const sanitized = sanitizeFishVoiceId(trimmed);
        if (!sanitized) {
          throw new experimental_PluginRpcRefusal({
            code: "invalid",
            message: "Fish Audio voice ID must be a 32-character hex string.",
          });
        }
        overrides[projectId] = {
          voiceId: sanitized,
          voiceName: voiceName?.trim() || `${sanitized.slice(0, 8)}…`,
        };
      }
      await bb.storage.kv.set("project-voices", overrides);
      return { ok: true };
    },

    async listProjects() {
      const { projects } = await getWorkspaceMap(true);
      return {
        projects: projects.map((p) => ({
          id: p.id,
          name: p.name,
          runningCount: p.threads.filter(
            (t) => t.status === "active" || t.status === "starting",
          ).length,
          recentThreads: p.threads,
        })),
      };
    },

    async listThreads({ project, filter, query }) {
      const { projects, allThreads } = await getWorkspaceMap(true);
      const pq = (project ?? "").trim().toLowerCase();
      let pool = allThreads;

      if (pq) {
        const matchedProj = projects.find(
          (p) =>
            p.name.toLowerCase() === pq ||
            p.name.toLowerCase().includes(pq) ||
            p.id.toLowerCase() === pq,
        );
        if (matchedProj) {
          const res = await bb.sdk.threads.list({
            projectId: matchedProj.id,
            limit: 20,
            archived: false,
          });
          const rows = Array.isArray(res)
            ? res
            : ((
                res as {
                  threads?: Array<{
                    id: string;
                    title?: string | null;
                    status: string;
                  }>;
                }
              ).threads ?? []);
          pool = rows.map((t) => ({
            id: t.id,
            title: t.title || "Untitled thread",
            status: t.status,
            projectId: matchedProj.id,
            projectName: matchedProj.name,
          }));
        }
      }

      const q = (query ?? "").trim().toLowerCase();
      const filtered = pool
        .filter((t) => {
          if (filter === "running" && t.status !== "active" && t.status !== "starting") {
            return false;
          }
          if (q) {
            return (
              t.title.toLowerCase().includes(q) ||
              t.projectName.toLowerCase().includes(q) ||
              t.id.toLowerCase().includes(q)
            );
          }
          return true;
        })
        .slice(0, 20);

      return { threads: filtered };
    },

    async switchThread({ fromThreadId, threadId, query, project }) {
      const t0 = Date.now();
      const cfg = await settings.get();
      const resolved = resolveProviderConfig(cfg);
      let targetId = threadId?.trim() || "";

      if (!targetId && (query?.trim() || project?.trim())) {
        const { allThreads } = await getWorkspaceMap(true);
        const match = findBestThreadMatch(allThreads, query, project);
        if (match) targetId = match.id;
      }

      if (!targetId) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: query || project
            ? `No matching thread found for "${query || project}".`
            : "Provide a threadId, query, or project to switch threads.",
        });
      }

      if (fromThreadId && fromThreadId !== targetId) {
        attachedThreads.delete(fromThreadId);
      }
      attachedThreads.set(targetId, Date.now());

      const {
        thread,
        projectName,
        recentMessages,
        runningTasks,
        availableProjects,
        availableThreads,
      } = await buildThreadContextForVoice(targetId);

      const projectOverrides = await readProjectVoices();
      const projectVoice = thread.projectId
        ? projectOverrides[thread.projectId]?.voiceId
        : undefined;
      const resolvedVoice =
        sanitizeFishVoiceId(projectVoice) ??
        sanitizeFishVoiceId(cfg.defaultVoiceId);

      const instructions = buildVoiceShellInstructions({
        threadId: targetId,
        threadTitle: thread.title,
        threadStatus: thread.status,
        projectName,
        providerId: thread.providerId,
        runningTasks,
        recentMessages,
        availableProjects,
        availableThreads,
      });

      bb.log.info(
        `[rpc:switchThread] ${fromThreadId ?? "none"} -> ${targetId} (${projectName} / ${thread.title || "Untitled"}) query=${JSON.stringify(query ?? "")} in ${Date.now() - t0}ms`,
      );

      const recentLines = recentMessages
        .slice(-4)
        .map(
          (m) =>
            `- ${m.role === "assistant" ? "You" : "User"}: ${truncateForSpeech(m.text, 220)}`,
        )
        .join("\n");

      const contextUpdateText = [
        `[INTERNAL CONTEXT SWITCH] You are now focused on project "${projectName}" -> thread "${thread.title || "Untitled thread"}" (${targetId}, status=${thread.status}).`,
        runningTasks.length > 0 ? `Running tasks: ${runningTasks.join("; ")}` : "",
        recentLines ? `Recent turns:\n${recentLines}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        ok: true,
        threadId: targetId,
        threadTitle: thread.title || "Untitled thread",
        threadStatus: thread.status,
        ...(resolvedVoice ? { voiceId: resolvedVoice } : {}),
        sessionUpdate: buildSessionUpdateEvent({
          instructions,
          voice: resolvedVoice,
          model: resolved.model,
        }),
        contextUpdateText,
      };
    },

    async createSession({ threadId, voiceId }) {
      const cfg = await settings.get();
      const resolved = resolveProviderConfig(cfg);
      if (!resolved.apiKey) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message:
            resolved.provider === "gemini-live"
              ? "Gemini API key is not configured. Set geminiApiKey in Fish Voice settings."
              : resolved.provider === "openrouter"
                ? "OpenRouter API key is not configured. Set openrouterApiKey in Fish Voice settings."
                : "Fish Audio API key is not configured. Set fishApiKey in Fish Voice settings.",
        });
      }

      const usage = await readTodayUsage();
      const todayEstimatedCostUsd = Number(
        estimateSessionCostUsd(usage.seconds).toFixed(4),
      );

      const {
        thread,
        projectName,
        recentMessages,
        runningTasks,
        availableProjects,
        availableThreads,
      } = await buildThreadContextForVoice(threadId);

      const instructions = buildVoiceShellInstructions({
        threadId,
        threadTitle: thread.title,
        threadStatus: thread.status,
        projectName,
        providerId: thread.providerId,
        runningTasks,
        recentMessages,
        availableProjects,
        availableThreads,
      });

      if (resolved.provider === "gemini-live") {
        attachedThreads.set(threadId, Date.now());
        bb.log.info(
          `Prepared gemini-live session (${resolved.model}) for thread ${threadId}`,
        );
        return {
          protocol: "gemini-live" as const,
          transport: "relay" as const,
          wsUrl: `/api/v1/plugins/${bb.pluginId}/http/realtime`,
          model: resolved.model,
          threadId,
          threadTitle: thread.title || "Untitled thread",
          threadStatus: thread.status,
          geminiSetup: buildGeminiSetupMessage({
            model: resolved.model,
            voiceName: cfg.geminiVoice,
            instructions,
          }),
          guardrails: {
            idleTimeoutSec: cfg.idleTimeoutSec,
            mutePauseSec: cfg.mutePauseSec,
            maxSessionSec: cfg.maxSessionSec,
            dailyBudgetUsd: cfg.dailyBudgetUsd,
            todayEstimatedCostUsd,
          },
        };
      }

      const projectOverrides = await readProjectVoices();
      const projectVoice = thread.projectId
        ? projectOverrides[thread.projectId]?.voiceId
        : undefined;
      const resolvedVoice =
        sanitizeFishVoiceId(voiceId) ??
        sanitizeFishVoiceId(projectVoice) ??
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
        protocol: "openai-realtime" as const,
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
      const t0 = Date.now();
      attachedThreads.set(threadId, Date.now());
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text: message, mentions: [] }],
      });
      const thread = await bb.sdk.threads.get({ threadId });
      bb.log.info(
        `[rpc:dispatchToThread] thread=${threadId} status=${thread.status} len=${message.length} in ${Date.now() - t0}ms`,
      );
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

    async getThreadStatus({ threadId, query }) {
      let targetId = threadId?.trim() || "";
      if (!targetId && query?.trim()) {
        const { allThreads } = await getWorkspaceMap(true);
        const match = findBestThreadMatch(allThreads, query);
        if (match) targetId = match.id;
      }
      if (!targetId) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: query ? `No matching thread for "${query}".` : "Missing threadId.",
        });
      }
      const { thread, projectName, recentMessages, runningTasks } =
        await buildThreadContextForVoice(targetId);
      let lastText = "";
      try {
        const out = await bb.sdk.threads.output({ threadId: targetId });
        lastText = truncateForSpeech(out.output, 900);
      } catch {
        lastText = "";
      }
      return {
        threadId: targetId,
        title: thread.title || "Untitled thread",
        projectName,
        status: thread.status,
        runningTasks,
        lastAssistantText: lastText,
        recentTurns: recentMessages
          .slice(-4)
          .map((m) => ({ role: m.role, text: truncateForSpeech(m.text, 280) })),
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

            const headers: Record<string, string> = {};
            if (resolved.provider !== "gemini-live") {
              headers.Authorization = `Bearer ${resolved.apiKey}`;
            }
            if (resolved.provider === "openrouter") {
              headers["X-OpenRouter-Title"] = "BB Fish Voice";
            }

            const ws =
              resolved.provider === "gemini-live"
                ? new WebSocket(resolved.upstreamWsUrl)
                : new WebSocket(resolved.upstreamWsUrl, { headers });
            const wsOpenedAt = Date.now();
            let firstAudioLogged = false;
            upstream = ws;
            activeRelays.add(ws);

            ws.on("open", () => {
              bb.log.info(
                `[ws:open] provider=${resolved.provider} handshake=${Date.now() - wsOpenedAt}ms queued=${pendingFrames.length}`,
              );
              for (const frame of pendingFrames.splice(0)) {
                ws.send(frame);
              }
            });

            ws.on("message", (data) => {
              const text =
                typeof data === "string" ? data : data.toString("utf8");
              // Log control/lifecycle events (never raw audio PCM chunks) for end-to-end latency debugging.
              try {
                const evt = JSON.parse(text) as Record<string, unknown>;
                const type = typeof evt.type === "string" ? evt.type : "";
                if (
                  type === "response.output_audio.delta" ||
                  type === "response.audio.delta"
                ) {
                  if (!firstAudioLogged) {
                    firstAudioLogged = true;
                    bb.log.info(`[ws:in] first_audio_delta`);
                  }
                } else if (type === "response.created") {
                  firstAudioLogged = false;
                  bb.log.info(`[ws:in] ${type}`);
                } else if (
                  type === "session.created" ||
                  type === "session.updated" ||
                  type === "input_audio_buffer.speech_started" ||
                  type === "input_audio_buffer.speech_stopped" ||
                  type === "response.done"
                ) {
                  bb.log.info(`[ws:in] ${type}`);
                } else if (type === "response.function_call_arguments.done") {
                  bb.log.info(
                    `[ws:in] tool_call name=${String(evt.name ?? "")} args=${String(evt.arguments ?? "").slice(0, 160)}`,
                  );
                } else if (type === "error") {
                  bb.log.warn(
                    `[ws:in] error=${JSON.stringify(evt.error ?? evt).slice(0, 300)}`,
                  );
                }
              } catch {
                // Ignore non-JSON frame.
              }
              try {
                clientSocket.send(text);
              } catch {
                // Client socket already closed.
              }
            });

            ws.on("unexpected-response", (_req, res) => {
              const code = res.statusCode ?? 502;
              bb.log.warn(`[ws:unexpected-response] provider=${resolved.provider} http=${code}`);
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

            ws.on("error", (err) => {
              bb.log.warn(`[ws:error] ${err?.message ?? "unknown"}`);
              try {
                clientSocket.close(1011, "Upstream Fish Audio connection error");
              } catch {
                // Ignore close error.
              }
            });

            ws.on("close", (code, reasonBuf) => {
              const reason = reasonBuf?.toString("utf8") || "";
              bb.log.info(
                `[ws:close] code=${code} duration=${Math.round((Date.now() - wsOpenedAt) / 1000)}s reason=${reason.slice(0, 160)}`,
              );
              activeRelays.delete(ws);
              if (upstream === ws) upstream = null;
              try {
                if (code !== 1000 && reason) {
                  clientSocket.send(
                    JSON.stringify({ type: "error", error: { message: reason, code } }),
                  );
                }
                clientSocket.close(code === 1000 ? 1000 : 1011, reason.slice(0, 120));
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
          if (!text.includes('"input_audio_buffer.append"')) {
            try {
              const evt = JSON.parse(text) as {
                type?: unknown;
                item?: { type?: unknown; output?: unknown };
              };
              if (typeof evt.type === "string") {
                const extra =
                  evt.item?.type === "function_call_output" &&
                  typeof evt.item.output === "string"
                    ? ` output=${evt.item.output.slice(0, 140)}`
                    : "";
                bb.log.info(
                  `[ws:out] ${evt.type}${evt.item?.type ? ` (${String(evt.item.type)})` : ""}${extra}`,
                );
              }
            } catch {
              // Ignore non-JSON.
            }
          }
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
