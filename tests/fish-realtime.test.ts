import { describe, expect, it, vi } from "vitest";
import {
  FISH_AUTH_TOKENS_URL,
  FISH_REALTIME_MODEL,
  FISH_REALTIME_SAMPLE_RATE,
  FISH_VOICE_TOOLS,
  buildSessionUpdateEvent,
  buildVoiceShellInstructions,
  downsampleFloat32,
  estimateSessionCostUsd,
  float32ToPcm16Base64,
  mintFishRealtimeToken,
  pcm16Base64ToFloat32,
  sanitizeFishVoiceId,
  truncateForSpeech,
} from "../src/fish-realtime.js";

describe("fish-realtime helpers", () => {
  it("validates 32-char hex Fish Audio voice IDs", () => {
    expect(sanitizeFishVoiceId("a1b2c3d4e5f60718293a4b5c6d7e8f90")).toBe(
      "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    );
    expect(sanitizeFishVoiceId("  A1B2C3D4E5F60718293A4B5C6D7E8F90  ")).toBe(
      "A1B2C3D4E5F60718293A4B5C6D7E8F90",
    );
    expect(sanitizeFishVoiceId("alloy")).toBeUndefined();
    expect(sanitizeFishVoiceId("")).toBeUndefined();
    expect(sanitizeFishVoiceId(null)).toBeUndefined();
  });

  it("builds unified first-person instructions with recent thread context", () => {
    const prompt = buildVoiceShellInstructions({
      threadTitle: "Fix flaky auth test",
      threadStatus: "idle",
      providerId: "claude-code",
      runningTasks: ["vitest run"],
      recentMessages: [
        { role: "user", text: "Can you check why login.test.ts failed?" },
        { role: "assistant", text: "Looking into the session cookie helper." },
      ],
    });
    expect(prompt).toContain("Fix flaky auth test");
    expect(prompt).toContain("run_coding_task");
    expect(prompt).toContain("get_live_context");
    expect(prompt).toContain("[INTERNAL RESULT]");
    expect(prompt).toContain("vitest run");
    expect(prompt).toContain("- User: Can you check why login.test.ts failed?");
    expect(prompt).toContain("- You: Looking into the session cookie helper.");
  });

  it("builds OpenAI Realtime GA session.update event with BB bridge tools", () => {
    const evt = buildSessionUpdateEvent({
      instructions: "Test instructions",
      voice: "0123456789abcdef0123456789abcdef",
    });
    expect(evt.type).toBe("session.update");
    expect(evt.session.type).toBe("realtime");
    expect(evt.session.audio?.output?.voice).toBe(
      "0123456789abcdef0123456789abcdef",
    );
    expect(evt.session.tools).toEqual(FISH_VOICE_TOOLS);
    expect(evt.session.tool_choice).toBe("auto");
  });

  it("mints ephemeral ek-fish- token via Fish Audio auth endpoint", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(FISH_AUTH_TOKENS_URL);
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body));
      expect(body.scopes).toEqual(["realtime:write"]);
      expect(body.max_session_duration_seconds).toBe(1800);
      return new Response(
        JSON.stringify({
          token: "ek-fish-ephemeral-test-token",
          expires_at: "2026-12-18T18:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const result = await mintFishRealtimeToken("sk-fish-secret-never-logged", {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(result.token).toBe("ek-fish-ephemeral-test-token");
    expect(result.expiresAt).toBe("2026-12-18T18:00:00Z");
  });

  it("downsamples 48kHz audio to 24kHz and round-trips PCM16 base64", () => {
    const input = new Float32Array(960);
    for (let i = 0; i < input.length; i++) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
    }
    const downsampled = downsampleFloat32(input, 48_000, FISH_REALTIME_SAMPLE_RATE);
    expect(downsampled.length).toBe(480);

    const b64 = float32ToPcm16Base64(downsampled);
    const decoded = pcm16Base64ToFloat32(b64);
    expect(decoded.length).toBe(480);
    for (let i = 0; i < decoded.length; i++) {
      expect(Math.abs(decoded[i] - downsampled[i])).toBeLessThan(0.001);
    }
  });

  it("strips markdown code fences and links for crisp spoken summaries", () => {
    const raw =
      "Fixed [auth.ts](file:///repo/auth.ts) using `jwtVerify`:\n```ts\nconst ok = true;\n```\nAll 12 tests pass.";
    const spoken = truncateForSpeech(raw, 200);
    expect(spoken).not.toContain("```");
    expect(spoken).toContain("auth.ts");
    expect(spoken).toContain("jwtVerify");
    expect(spoken).toContain("All 12 tests pass.");
  });

  it("estimates session cost at $0.02/min", () => {
    expect(estimateSessionCostUsd(0)).toBe(0);
    expect(estimateSessionCostUsd(60)).toBeCloseTo(0.02, 5);
    expect(estimateSessionCostUsd(300)).toBeCloseTo(0.1, 5);
  });
});
