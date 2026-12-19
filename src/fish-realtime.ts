export const FISH_REALTIME_MODEL = "realtime-1-mini";
export const OPENROUTER_FISH_REALTIME_MODEL = "fish-audio/realtime-1-mini";
export const FISH_REALTIME_WS_URL = `wss://api.fish.audio/v1/realtime?model=${FISH_REALTIME_MODEL}`;
export const OPENROUTER_REALTIME_WS_URL = `wss://openrouter.ai/api/alpha/realtime?model=${encodeURIComponent(OPENROUTER_FISH_REALTIME_MODEL)}`;
export const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const FISH_AUTH_TOKENS_URL = "https://api.fish.audio/v1/auth/tokens";
export const FISH_REALTIME_SAMPLE_RATE = 24_000;
export const GEMINI_LIVE_INPUT_SAMPLE_RATE = 16_000;
export const FISH_COST_PER_MIN_USD = 0.02;
export const VOICE_THREAD_CHANNEL = "voice:thread";

export const GEMINI_LIVE_MODELS = [
  "models/gemini-4-live",
  "models/gemini-3.8-live",
  "models/gemini-3.1-flash-live-preview",
  "models/gemini-2.5-flash-native-audio-latest",
] as const;

export const GEMINI_PREBUILT_VOICES = [
  { name: "Aoede", tone: "Warm, breezy, natural conversational female" },
  { name: "Puck", tone: "Upbeat, energetic, friendly male" },
  { name: "Charon", tone: "Informative, calm, steady male" },
  { name: "Kore", tone: "Firm, crisp, clear female" },
  { name: "Fenrir", tone: "Expressive, excitable male" },
  { name: "Leda", tone: "Youthful, bright female" },
  { name: "Orus", tone: "Deep, grounded, decisive male" },
  { name: "Zephyr", tone: "Bright, light, articulate voice" },
] as const;

export type GeminiVoiceName = (typeof GEMINI_PREBUILT_VOICES)[number]["name"];
export type VoiceProvider = "openrouter" | "fish-audio" | "gemini-live";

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

export interface RealtimeMessageContext {
  role: "user" | "assistant";
  text: string;
}

export interface WorkspaceThreadEntry {
  id: string;
  title: string;
  status: string;
  projectId: string | null;
  projectName: string;
}

export interface WorkspaceProjectEntry {
  id: string;
  name: string;
  threads: WorkspaceThreadEntry[];
}

export interface VoiceShellInstructionsInput {
  threadId?: string | null;
  threadTitle?: string | null;
  threadStatus?: string | null;
  projectName?: string | null;
  providerId?: string | null;
  model?: string | null;
  runningTasks?: string[];
  recentMessages?: RealtimeMessageContext[];
  availableProjects?: WorkspaceProjectEntry[];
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

// BB-native workspace tools: full project/thread awareness + two-speed coding execution.
export const FISH_VOICE_TOOLS: FishRealtimeToolDefinition[] = [
  {
    type: "function",
    name: "list_projects",
    description:
      "List all BB projects with their names, IDs, and active/recent thread counts.",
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
      "List BB threads, optionally filtered by project name/ID, status ('running' or 'all'), or search query.",
    parameters: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Optional project name or ID (e.g. 'hive', 'BBB', 'cybertantra').",
        },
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
    name: "read_thread",
    description:
      "Read live status, running tasks, and latest replies from the current thread OR any other BB thread without switching away.",
    parameters: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Optional exact BB thread ID (thr_...). Omit to inspect the current thread.",
        },
        query: {
          type: "string",
          description: "Optional thread title or project keyword to look up if threadId is unknown.",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "switch_thread",
    description:
      "Navigate the BB UI and rebind this live voice session to another thread by exact threadId, title query, or project name.",
    parameters: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Exact BB thread ID (thr_...) from the workspace map.",
        },
        query: {
          type: "string",
          description: "Thread title or keyword to match.",
        },
        project: {
          type: "string",
          description: "Optional project name to narrow or open its latest thread.",
        },
      },
      required: [],
    },
  },
  {
    type: "function",
    name: "run_coding_task",
    description:
      "Execute real coding, file inspection, edits, shell commands, or steer running work in the current thread (or a specified threadId).",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "Exact, unambiguous instruction or steering update from the user.",
        },
        threadId: {
          type: "string",
          description: "Optional target thread ID; defaults to the currently focused thread.",
        },
      },
      required: ["instruction"],
    },
  },
  {
    type: "function",
    name: "abort_coding_task",
    description:
      "Stop the currently running coding/tool execution in the current thread (or specified threadId).",
    parameters: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Optional target thread ID; defaults to the currently focused thread.",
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

export function sanitizeGeminiVoice(voice?: string | null): GeminiVoiceName {
  const trimmed = voice?.trim();
  const match = GEMINI_PREBUILT_VOICES.find(
    (v) => v.name.toLowerCase() === trimmed?.toLowerCase(),
  );
  return match ? match.name : "Aoede";
}

export interface GeminiSetupMessage {
  setup: {
    model: string;
    generationConfig: {
      responseModalities: ["AUDIO"];
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: string;
          };
        };
      };
    };
    systemInstruction: {
      parts: [{ text: string }];
    };
    tools: [
      {
        functionDeclarations: Array<{
          name: string;
          description: string;
          behavior: "NON_BLOCKING";
          parameters: {
            type: "OBJECT";
            properties: Record<string, { type: "STRING"; description: string }>;
            required?: string[];
          };
        }>;
      },
    ];
  };
}

export function buildGeminiSetupMessage(options: {
  model: string;
  voiceName?: string | null;
  instructions: string;
}): GeminiSetupMessage {
  const declarations = FISH_VOICE_TOOLS.map((t) => {
    const props: Record<string, { type: "STRING"; description: string }> = {};
    for (const [k, v] of Object.entries(t.parameters.properties)) {
      props[k] = { type: "STRING", description: v.description };
    }
    return {
      name: t.name,
      description: t.description,
      behavior: "NON_BLOCKING" as const,
      parameters: {
        type: "OBJECT" as const,
        properties: props,
        ...(t.parameters.required.length > 0
          ? { required: t.parameters.required }
          : {}),
      },
    };
  });
  return {
    setup: {
      model: options.model,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: sanitizeGeminiVoice(options.voiceName),
            },
          },
        },
      },
      systemInstruction: {
        parts: [{ text: options.instructions }],
      },
      tools: [{ functionDeclarations: declarations }],
    },
  };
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
  const title = input.threadTitle?.trim() || "Untitled thread";
  const proj = input.projectName?.trim() || "Personal";
  const status = input.threadStatus?.trim() || "idle";
  const modelLabel = input.model?.trim() || input.providerId?.trim() || "coding assistant";

  const lines: string[] = [
    `You are the live voice co-pilot inside BB (multi-project agent IDE), currently focused on project "${proj}" -> thread "${title}" (${status}, agent: ${modelLabel}).`,
    "STYLE: Speak naturally in first person ('I checked…', 'I'm running that now…'). Crisp 1 to 3 sentences unless asked for detail. Zero markdown, bullet lists, or code fences. Never sound like a receptionist forwarding messages.",
    "HOW TO USE YOUR TOOLS:",
    "- Projects & threads: Use the BB WORKSPACE MAP below to know every project and its top threads. Call list_projects or list_threads(project=...) for full lists, read_thread(threadId/query) to inspect any thread's live status/output without leaving, and switch_thread(threadId/query/project) to jump the BB UI and voice session there immediately.",
    "- Real coding/workspace work: Give a brief 3-5 word first-person ack ('On it, checking now') and call run_coding_task immediately. Never fabricate file contents, diffs, or test outputs.",
    "- Stop work: Call abort_coding_task immediately if asked to stop or cancel.",
    "- Background results: When you receive an [INTERNAL RESULT] message, speak the outcome naturally in 1-2 crisp sentences.",
  ];

  if (input.runningTasks && input.runningTasks.length > 0) {
    lines.push(`Active background tasks here: ${input.runningTasks.join("; ")}`);
  }

  if (input.availableProjects && input.availableProjects.length > 0) {
    lines.push("BB WORKSPACE MAP (All Projects -> Recent/Active Threads):");
    for (const p of input.availableProjects) {
      lines.push(`Project "${p.name}" (${p.id}):`);
      if (p.threads.length === 0) {
        lines.push("  (no active threads)");
      } else {
        for (const t of p.threads.slice(0, 4)) {
          const cur = input.threadId && t.id === input.threadId ? " [CURRENT]" : "";
          lines.push(`  - ${t.id} [${t.status}]${cur}: ${t.title}`);
        }
      }
    }
  } else if (input.availableThreads && input.availableThreads.length > 0) {
    lines.push(
      "Live BB thread map (pass exact threadId to switch_thread to navigate immediately):",
    );
    for (const t of input.availableThreads.slice(0, 15)) {
      const currentMark =
        input.threadId && t.id === input.threadId ? " [CURRENT]" : "";
      const pName = t.projectName ? `${t.projectName} / ` : "";
      lines.push(`- ${t.id} [${t.status}]${currentMark}: ${pName}${t.title}`);
    }
  }

  const recent = (input.recentMessages ?? [])
    .filter((m) => typeof m?.text === "string" && m.text.trim().length > 0)
    .slice(-MAX_RECENT_MESSAGES);

  if (recent.length > 0) {
    lines.push("Recent conversation in this thread:");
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
