import {
  FISH_REALTIME_SAMPLE_RATE,
  downsampleFloat32,
  float32ToPcm16Base64,
  pcm16Base64ToFloat32,
} from "./fish-realtime.js";

const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

const WORKLET_PROCESSOR_NAME = "fish-voice-pcm-capture";

// Inline AudioWorkletProcessor emitting ~20ms Float32 frames off the main thread.
const WORKLET_SOURCE = `
class FishVoicePcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._bufferedSamples = 0;
    this._chunkSamples = Math.max(256, Math.round(sampleRate * 0.02));
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];
    this._buffer.push(new Float32Array(channel));
    this._bufferedSamples += channel.length;
    if (this._bufferedSamples >= this._chunkSamples) {
      const merged = new Float32Array(this._bufferedSamples);
      let offset = 0;
      for (const part of this._buffer) {
        merged.set(part, offset);
        offset += part.length;
      }
      this._buffer = [];
      this._bufferedSamples = 0;
      this.port.postMessage(merged, [merged.buffer]);
    }
    return true;
  }
}
registerProcessor("${WORKLET_PROCESSOR_NAME}", FishVoicePcmCapture);
`;

let iosAudioUnlocked = false;

/**
 * Unlock HTMLAudioElement + Web AudioContext synchronously inside a user tap
 * gesture (required by iOS Safari before async audio playback).
 */
export function unlockIosAudio(ctx?: AudioContext | null): void {
  if (ctx && ctx.state === "suspended") {
    void ctx.resume().catch(() => {});
  }
  if (iosAudioUnlocked || typeof Audio === "undefined") return;
  iosAudioUnlocked = true;
  try {
    const el = new Audio();
    el.setAttribute("playsinline", "true");
    el.src = SILENT_WAV_DATA_URI;
    void el
      .play()
      .then(() => {
        el.pause();
        el.currentTime = 0;
      })
      .catch(() => {
        iosAudioUnlocked = false;
      });
  } catch {
    iosAudioUnlocked = false;
  }
}

export class Pcm16PlaybackQueue {
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlaybackTime = 0;
  private speaking = false;

  constructor(
    private readonly getAudioContext: () => AudioContext | null,
    private readonly onSpeakingChange: (speaking: boolean) => void,
  ) {}

  get isSpeaking(): boolean {
    return this.speaking;
  }

  enqueue(
    base64Pcm16: string,
    sampleRate: number = FISH_REALTIME_SAMPLE_RATE,
  ): void {
    const ctx = this.getAudioContext();
    if (!ctx || !base64Pcm16) return;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const samples = pcm16Base64ToFloat32(base64Pcm16);
    if (samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);

    const nowSec = ctx.currentTime;
    const startAt = Math.max(nowSec + 0.01, this.nextPlaybackTime);
    this.nextPlaybackTime = startAt + buffer.duration;

    this.activeSources.add(node);
    if (!this.speaking) {
      this.speaking = true;
      this.onSpeakingChange(true);
    }

    node.onended = () => {
      this.activeSources.delete(node);
      if (this.activeSources.size === 0 && this.speaking) {
        this.speaking = false;
        this.onSpeakingChange(false);
      }
    };

    node.start(startAt);
  }

  /** Immediately stop all scheduled playback for instant barge-in. */
  flush(): void {
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        // Ignore already-stopped source nodes.
      }
    }
    this.activeSources.clear();
    this.nextPlaybackTime = 0;
    if (this.speaking) {
      this.speaking = false;
      this.onSpeakingChange(false);
    }
  }
}

export interface MicCaptureHandle {
  audioCtx: AudioContext;
  analyser: AnalyserNode;
  stop: () => void;
}

/**
 * Starts microphone capture with hardware AEC/NS/AGC and streams 24kHz PCM16
 * base64 chunks via AudioWorkletNode (falling back to ScriptProcessorNode).
 */
export async function startMicPcmCapture(options: {
  targetSampleRate?: number;
  isMuted: () => boolean;
  onPcm16Base64: (base64: string) => void;
}): Promise<MicCaptureHandle> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    throw new Error(
      "Microphone unavailable. HTTPS (BB Connect, Tailscale HTTPS, or localhost) is required.",
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error("Web Audio API is unavailable in this browser.");
  }

  const audioCtx = new AudioCtx();
  if (audioCtx.state === "suspended") {
    void audioCtx.resume().catch(() => {});
  }

  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.72;
  source.connect(analyser);

  const targetRate = options.targetSampleRate ?? FISH_REALTIME_SAMPLE_RATE;
  const emitChunk = (raw: Float32Array) => {
    if (options.isMuted()) return;
    const downsampled = downsampleFloat32(
      raw,
      audioCtx.sampleRate,
      targetRate,
    );
    options.onPcm16Base64(float32ToPcm16Base64(downsampled));
  };

  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let workletUrl: string | null = null;

  const canUseWorklet =
    typeof AudioWorkletNode !== "undefined" &&
    typeof audioCtx.audioWorklet?.addModule === "function" &&
    typeof URL?.createObjectURL === "function";

  if (canUseWorklet) {
    try {
      const blob = new Blob([WORKLET_SOURCE], {
        type: "application/javascript",
      });
      workletUrl = URL.createObjectURL(blob);
      await audioCtx.audioWorklet.addModule(workletUrl);
      workletNode = new AudioWorkletNode(audioCtx, WORKLET_PROCESSOR_NAME);
      workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data instanceof Float32Array) {
          emitChunk(event.data);
        }
      };
      // Connect through a zero-gain sink so WebKit keeps the graph pulling without feedback.
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      source.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    } catch {
      workletNode = null;
      if (workletUrl) {
        URL.revokeObjectURL(workletUrl);
        workletUrl = null;
      }
    }
  }

  if (!workletNode) {
    scriptNode = audioCtx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (event) => {
      emitChunk(event.inputBuffer.getChannelData(0));
    };
    silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    source.connect(scriptNode);
    scriptNode.connect(silentGain);
    silentGain.connect(audioCtx.destination);
  }

  const stop = () => {
    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch {
        // Ignore disconnect error.
      }
      workletNode = null;
    }
    if (scriptNode) {
      try {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
      } catch {
        // Ignore disconnect error.
      }
      scriptNode = null;
    }
    if (silentGain) {
      try {
        silentGain.disconnect();
      } catch {
        // Ignore disconnect error.
      }
      silentGain = null;
    }
    if (workletUrl) {
      URL.revokeObjectURL(workletUrl);
      workletUrl = null;
    }
    try {
      source.disconnect();
    } catch {
      // Ignore disconnect error.
    }
    stream.getTracks().forEach((track) => track.stop());
    void audioCtx.close().catch(() => {});
  };

  return { audioCtx, analyser, stop };
}
