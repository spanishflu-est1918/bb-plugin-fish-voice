export const FISH_REALTIME_MODEL = "realtime-1-mini";
export const OPENROUTER_FISH_REALTIME_MODEL = "fish-audio/realtime-1-mini";
export const FISH_REALTIME_WS_URL = `wss://api.fish.audio/v1/realtime?model=${FISH_REALTIME_MODEL}`;
export const OPENROUTER_REALTIME_WS_URL = `wss://openrouter.ai/api/alpha/realtime?model=${encodeURIComponent(OPENROUTER_FISH_REALTIME_MODEL)}`;
export const FISH_AUTH_TOKENS_URL = "https://api.fish.audio/v1/auth/tokens";
export const FISH_REALTIME_SAMPLE_RATE = 24_000;
export const FISH_COST_PER_MIN_USD = 0.02;

export type VoiceProvider = "openrouter" | "fish-audio";

export interface RealtimeMessageContext {
  role: "user" | "assistant";
  text: string;
}

export interface VoiceShellInstructionsInput {
  threadTitle?: string | null;
  threadStatus?: string | null;
  providerId?: string | null;
  recentMessages?: RealtimeMessageContext[];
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

const MAX_RECENT_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 360;
const FISH_VOICE_ID_RE = /^[a-f0-9]{32}$/i;

export const FISH_VOICE_TOOLS: FishRealtimeToolDefinition[] = [
  {
    type: "function",
    name: "send_to_agent",
    description:
      "Send an instruction, question, code request, or mid-turn steer to the active BB agent thread. Use this for any real work, codebase/file lookup, command execution, or follow-up task.",
    parameters: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description:
            "Clear, concise prompt or steering instruction to send to the BB agent thread.",
        },
      },
      required: ["message"],
    },
  },
  {
    type: "function",
    name: "get_agent_status",
    description:
      "Check whether the active BB agent thread is running, idle, failed, or waiting for user input.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "stop_agent",
    description:
      "Stop the currently running turn in the active BB agent thread when the user asks to cancel or halt work.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    type: "function",
    name: "read_latest_output",
    description:
      "Read the latest full assistant reply from the active BB agent thread so you can summarize or quote key parts.",
    parameters: {
      type: "object",
      properties: {},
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
  const title = input.threadTitle?.trim() || "Untitled BB thread";
  const status = input.threadStatus?.trim() || "idle";
  const provider = input.providerId?.trim() || "BB agent";

  const lines: string[] = [
    "You are ONLY the voice bridge for a real AI coding/assistant agent running inside this BB thread. You are NOT the agent yourself.",
    `Active BB thread: ${JSON.stringify(title)} | Agent: ${provider} | Status: ${status}.`,
    "CRITICAL RULE: For EVERY user request, question, instruction, or follow-up — unless it is literally just 'hello' or 'stop' — you MUST call send_to_agent with the user's message so it lands in the real BB thread. NEVER answer questions about code, files, projects, status, or ideas yourself.",
    "When calling send_to_agent, keep any spoken acknowledgement to 3–6 words (like 'Sending that to the thread now').",
    "If the user asks what the agent is doing or what it said, call get_agent_status or read_latest_output. If they ask to stop/cancel, call stop_agent.",
    "When you receive a [THREAD UPDATE] message from BB (agent finished, failed, or needs input), summarize the agent's real reply concisely in 1 to 3 spoken sentences. Avoid markdown, code blocks, or bullet lists.",
    "If the user interrupts you while speaking, stop immediately and listen to their new instruction.",
  ];

  const recent = (input.recentMessages ?? [])
    .filter((m) => typeof m?.text === "string" && m.text.trim().length > 0)
    .slice(-MAX_RECENT_MESSAGES);

  if (recent.length > 0) {
    lines.push("Recent thread context (for reference only):");
    for (const msg of recent) {
      const label = msg.role === "assistant" ? "Agent" : "User";
      const snippet = msg.text
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, MAX_MESSAGE_CHARS);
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
