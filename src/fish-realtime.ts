export const FISH_REALTIME_MODEL = "realtime-1-mini";
export const OPENROUTER_FISH_REALTIME_MODEL = "fish-audio/realtime-1-mini";
export const FISH_REALTIME_WS_URL = `wss://api.fish.audio/v1/realtime?model=${FISH_REALTIME_MODEL}`;
export const OPENROUTER_REALTIME_WS_URL = `wss://openrouter.ai/api/alpha/realtime?model=${encodeURIComponent(OPENROUTER_FISH_REALTIME_MODEL)}`;
export const FISH_AUTH_TOKENS_URL = "https://api.fish.audio/v1/auth/tokens";
export const FISH_REALTIME_SAMPLE_RATE = 24_000;
export const FISH_COST_PER_MIN_USD = 0.02;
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
  | { kind: "interaction_pending"; threadId: string; title: string }
  | {
      kind: "other_thread_alert";
      threadId: string;
      threadTitle: string;
      reason: "failed" | "interaction_pending";
      detail: string;
    };

export type VoiceProvider = "openrouter" | "fish-audio";

export interface RealtimeMessageContext {
  role: "user" | "assistant";
  text: string;
}

export interface WorkspaceThreadEntry {
  id: string;
  title: string;
  status: string;
  projectName: string;
}

export interface VoiceShellInstructionsInput {
  threadId?: string | null;
  threadTitle?: string | null;
  threadStatus?: string | null;
  providerId?: string | null;
  model?: string | null;
  runningTasks?: string[];
  recentMessages?: RealtimeMessageContext[];
  availableThreads?: WorkspaceThreadEntry[];
}

export interface FishRealtimeToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

export interface FishEphemeralTokenResult {
  token: string;
  expiresAt?: string;
}

export interface FishSessionUpdateEvent {
  type: "session.update";
  session: {
    type: "realtime";
    instructions: string;
    tools: FishRealtimeToolDefinition[];
    tool_choice: "auto";
    audio?: {
      output?: {
        voice?: string;
      };
    };
  };
}

const MAX_RECENT_MESSAGES = 6;
const MAX_MESSAGE_CHARS = 260;
const FISH_VOICE_ID_RE = /^[a-f0-9]{32}$/i;

// Two-speed toolset: fast read-only context lookup vs async coding execution.
export const FISH_VOICE_TOOLS: FishRealtimeToolDefinition[] = [
  {
    type: "function",
    name: "get_live_context",
    description:
      "Fast read-only snapshot of your current status, running background tasks, and latest output in this workspace. Call this before answering status questions if you need fresh state.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "run_coding_task",
    description:
      "Execute real coding, file inspection, edits, shell commands, web research, or steer your currently running work in the workspace. Always use this for any action that reads/writes files, runs commands, or needs deep reasoning.",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description:
            "Exact, unambiguous instruction or steering update from the user to execute.",
        },
      },
      required: ["instruction"],
    },
  },
  {
    type: "function",
    name: "abort_coding_task",
    description:
      "Stop your currently running coding/tool execution immediately when the user asks to cancel or halt.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "list_threads",
    description:
      "List recent or currently running BB threads so you can tell the user what's active or find a thread to switch to.",
    parameters: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Either 'all' (default) or 'running' to show only active threads.",
        },
        query: {
          type: "string",
          description: "Optional search keyword to filter threads by title.",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "switch_thread",
    description:
      "Navigate the BB UI and rebind this live voice session to a different thread by title/keyword or thread ID. Use whenever the user says 'switch to...', 'open the ... thread', or 'go to...'.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Thread title or keyword to match (e.g. 'Hive', 'press', 'auth bug').",
        },
        threadId: {
          type: "string",
          description: "Exact BB thread ID (thr_...) if known from list_threads.",
        },
      },
      required: [],
    },
  },
];

export function sanitizeFishVoiceId(voice?: string | null): string | undefined {
  const trimmed = voice?.trim();
  if (!trimmed) return undefined;
  return FISH_VOICE_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function estimateSessionCostUsd(elapsedSeconds: number): number {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
  return (elapsedSeconds / 60) * FISH_COST_PER_MIN_USD;
}

export function truncateForSpeech(
  text: string | null | undefined,
  maxChars = 900,
): string {
  if (!text) return "";
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " [code block omitted] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

export function buildVoiceShellInstructions(
  input: VoiceShellInstructionsInput,
): string {
  const title = input.threadTitle?.trim() || "Current workspace session";
  const status = input.threadStatus?.trim() || "idle";
  const modelLabel = input.model?.trim() || input.providerId?.trim() || "coding assistant";

  const lines: string[] = [
    `You ARE the user's coding assistant (${modelLabel}) speaking live in first person during "${title}".`,
    "UNIFIED IDENTITY RULE: Speak as ONE assistant in first person ('I checked…', 'I'm running the tests now…'). NEVER refer to a separate 'thread', 'backend agent', or say 'sending that to the thread'. Present all results as your own work.",
    "STYLE: Crisp, natural, conversational speech. 1 to 3 sentences max unless asked for detail. Zero markdown, zero bullet lists, zero code fences.",
    "TWO-SPEED EXECUTION:",
    "- For quick status questions, recap, or clarifying discussion: answer directly in <1s using your live context below (or call get_live_context for fresh state).",
    "- For ANY real workspace action (reading/editing files, running tests/commands, searching, building, or steering active work): give a brief 3-5 word first-person ack ('On it, checking now') and call run_coding_task immediately. Never guess or fabricate file contents, diffs, or test outputs.",
    "- If the user asks what threads are running or wants to switch/open another thread: check the live thread map below and call switch_thread with the exact threadId immediately (or call list_threads if you need a fresh list). The BB UI will navigate right there and keep this voice call live.",
    "- If the user asks to stop or cancel active work: call abort_coding_task immediately.",
    "INTERRUPTION: If the user interrupts you while speaking, stop immediately and respond to their new point.",
    "COMPLETION UPDATES: When you receive an [INTERNAL RESULT] message, your background work just finished — speak the outcome naturally in first person in 1-2 crisp sentences, without mentioning any internal event.",
    `Current status: ${status}.`,
  ];

  if (input.runningTasks && input.runningTasks.length > 0) {
    lines.push(`Active background tasks: ${input.runningTasks.join("; ")}`);
  }

  if (input.availableThreads && input.availableThreads.length > 0) {
    lines.push(
      "Live BB thread map (pass exact threadId to switch_thread to navigate immediately):",
    );
    for (const t of input.availableThreads.slice(0, 15)) {
      const currentMark =
        input.threadId && t.id === input.threadId ? " [CURRENT]" : "";
      const proj = t.projectName ? `${t.projectName} / ` : "";
      lines.push(
        `- ${t.id} [${t.status}]${currentMark}: ${proj}${t.title}`,
      );
    }
  }

  const recent = (input.recentMessages ?? [])
    .filter((m) => typeof m?.text === "string" && m.text.trim().length > 0)
    .slice(-MAX_RECENT_MESSAGES);

  if (recent.length > 0) {
    lines.push("Recent conversation in this session:");
    for (const msg of recent) {
      const label = msg.role === "assistant" ? "You" : "User";
      const snippet = truncateForSpeech(msg.text, MAX_MESSAGE_CHARS);
      lines.push(`- ${label}: ${snippet}`);
    }
  }

  return lines.join("\n");
}

export function buildSessionUpdateEvent(options: {
  instructions: string;
  voice?: string | null;
  model?: string;
  tools?: FishRealtimeToolDefinition[];
}): FishSessionUpdateEvent {
  const voice = sanitizeFishVoiceId(options.voice);
  return {
    type: "session.update",
    session: {
      type: "realtime",
      instructions: options.instructions,
      tools: options.tools ?? FISH_VOICE_TOOLS,
      tool_choice: "auto",
      ...(voice ? { audio: { output: { voice } } } : {}),
    },
  };
}

export class FishTokenMintError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "FishTokenMintError";
  }
}

export async function mintFishRealtimeToken(
  apiKey: string,
  options?: {
    fetchImpl?: typeof fetch;
    maxSessionDurationSeconds?: number;
    ttlSeconds?: number;
  },
): Promise<FishEphemeralTokenResult> {
  const key = apiKey.trim();
  if (!key) {
    throw new FishTokenMintError("Missing Fish Audio API key", 400, "missing_key");
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const response = await fetchImpl(FISH_AUTH_TOKENS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      scopes: ["realtime:write"],
      max_session_duration_seconds: options?.maxSessionDurationSeconds ?? 1800,
      ttl_seconds: options?.ttlSeconds ?? 120,
    }),
  });

  if (!response.ok) {
    let code: string | undefined;
    try {
      const errBody = (await response.json()) as { code?: unknown; reason?: unknown };
      if (typeof errBody?.code === "string") code = errBody.code;
      else if (typeof errBody?.reason === "string") code = errBody.reason;
    } catch {
      // Ignore non-JSON error body.
    }
    throw new FishTokenMintError(
      `Fish Audio token mint failed (HTTP ${response.status}${code ? `: ${code}` : ""})`,
      response.status,
      code,
    );
  }

  const payload = (await response.json()) as {
    token?: unknown;
    access_token?: unknown;
    expires_at?: unknown;
    expiresAt?: unknown;
    client_secret?: { value?: unknown; expires_at?: unknown };
  };

  const token =
    typeof payload.token === "string"
      ? payload.token
      : typeof payload.client_secret?.value === "string"
        ? payload.client_secret.value
        : typeof payload.access_token === "string"
          ? payload.access_token
          : "";

  if (!token.trim()) {
    throw new Error("Fish Audio token response did not include a token");
  }

  const expiresAtRaw =
    payload.expires_at ?? payload.expiresAt ?? payload.client_secret?.expires_at;
  const expiresAt =
    typeof expiresAtRaw === "string"
      ? expiresAtRaw
      : typeof expiresAtRaw === "number"
        ? new Date(expiresAtRaw * 1000).toISOString()
        : undefined;

  return { token: token.trim(), expiresAt };
}

export function downsampleFloat32(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number = FISH_REALTIME_SAMPLE_RATE,
): Float32Array {
  if (inputSampleRate <= 0 || targetSampleRate <= 0) return input;
  if (inputSampleRate === targetSampleRate) return input;
  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const result = new Float32Array(outputLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < result.length) {
    const nextOffsetBuffer = Math.min(
      input.length,
      Math.round((offsetResult + 1) * ratio),
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    result[offsetResult] = count > 0 ? accum / count : 0;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result;
}

export function float32ToPcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(i * 2, Math.round(int16), true);
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLength = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const sampleCount = byteLength / 2;
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}
