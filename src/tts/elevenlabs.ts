import { Readable, Transform, type TransformCallback } from "node:stream";
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import type { TtsOutput, TtsSpeakResult, VoicePresetName } from "./types.js";

export type VoicePresetConfig = {
  name: VoicePresetName;
  label: string;
  voiceId: string;
  stability: number;
  similarityBoost: number;
  monotone: boolean;
};

export const VOICE_PRESET_ORDER: readonly VoicePresetName[] = [
  "gigi",
  "gigachad",
  "jarvis",
  "arabic",
  "cowboy",
  "diva",
];

export const VOICE_PRESETS: Record<VoicePresetName, VoicePresetConfig> = {
  gigi: {
    name: "gigi",
    label: "Gigi (cute & emotive)",
    voiceId: "n7Wi4g1bhpw4Bs8HK5ph",
    stability: 0.5,
    similarityBoost: 0.78,
    monotone: false,
  },
  gigachad: {
    name: "gigachad",
    label: "Giga Chad (deep monotone)",
    voiceId: "dT6sKgPdhCdttFiM2eHs", // Russell — commanding low bass monotone
    stability: 1.0,
    similarityBoost: 0.88,
    monotone: true,
  },
  jarvis: {
    name: "jarvis",
    label: "Jarvis (posh British butler)",
    voiceId: "UEKYgullGqaF0keqT8Bu", // Chris Brift
    stability: 0.5,
    similarityBoost: 0.8,
    monotone: false,
  },
  arabic: {
    name: "arabic",
    label: "Arabic (Jordanian baritone)",
    voiceId: "pCKbQ4EPGE06zpEPGNvS", // Abdullah (ar-jordanian)
    stability: 0.5,
    similarityBoost: 0.8,
    monotone: false,
  },
  cowboy: {
    name: "cowboy",
    label: "Cowboy (gravelly Texas)",
    voiceId: "Bj9UqZbhQsanLzgalpEG", // Austin Knox V3
    stability: 0.5,
    similarityBoost: 0.8,
    monotone: false,
  },
  diva: {
    name: "diva",
    label: "Diva (entitled & annoyed)",
    voiceId: "a5zfmqTslZJBP0jutmVY", // Jen Frankie
    stability: 0.5,
    similarityBoost: 0.8,
    monotone: false,
  },
};

export function presetForVoiceId(voiceId: string): VoicePresetName {
  return VOICE_PRESET_ORDER.find((name) => VOICE_PRESETS[name].voiceId === voiceId) ?? "gigi";
}

const MONOTONE_TAG_RE = /\s*\[[^\]]{1,32}\]\s*/g;

/**
 * Streaming 24 kHz mono s16le PCM -> 48 kHz stereo s16le PCM upsampler.
 * Holds a 1-byte odd-chunk remainder and 1-sample interpolation tail across chunks.
 */
export class Pcm24kMonoTo48kStereo extends Transform {
  private leftover = Buffer.alloc(0);
  private prevSample: number | null = null;

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    const data = this.leftover.length > 0 ? Buffer.concat([this.leftover, chunk]) : chunk;
    const usable = data.length - (data.length % 2);
    this.leftover = usable < data.length ? Buffer.from(data.subarray(usable)) : Buffer.alloc(0);
    const count = usable / 2;
    if (count === 0) {
      cb();
      return;
    }

    // Output 2 stereo frames (8 bytes) per input sample except the very first sample starts the pair
    const framesToEmit: number[] = [];
    for (let i = 0; i < count; i++) {
      const sample = data.readInt16LE(i * 2);
      if (this.prevSample !== null) {
        const mid = Math.round((this.prevSample + sample) / 2);
        framesToEmit.push(this.prevSample, mid);
      }
      this.prevSample = sample;
    }

    if (framesToEmit.length > 0) {
      const out = Buffer.allocUnsafe(framesToEmit.length * 4);
      for (let i = 0; i < framesToEmit.length; i++) {
        const s = framesToEmit[i];
        out.writeInt16LE(s, i * 4);
        out.writeInt16LE(s, i * 4 + 2);
      }
      this.push(out);
    }
    cb();
  }

  _flush(cb: TransformCallback) {
    if (this.prevSample !== null) {
      const out = Buffer.allocUnsafe(8);
      out.writeInt16LE(this.prevSample, 0);
      out.writeInt16LE(this.prevSample, 2);
      out.writeInt16LE(this.prevSample, 4);
      out.writeInt16LE(this.prevSample, 6);
      this.push(out);
      this.prevSample = null;
    }
    this.leftover = Buffer.alloc(0);
    cb();
  }
}

export function cleanForElevenLabsTts(
  text: string,
  memberNames?: Map<string, string>,
  monotone = false,
): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<@!?(\d+)>/g, (_, id: string) => memberNames?.get(id) ?? "")
    .replace(/<@&\d+>/g, "team")
    .replace(/<#\d+>/g, "channel")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[*_`~>]/g, "");
  if (monotone) {
    out = out.replace(MONOTONE_TAG_RE, " ").replace(/!+/g, ".");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 800);
}

type ElevenLabsTtsOptions = {
  voiceId: string;
  modelId?: string;
  preset?: VoicePresetName;
};

export class ElevenLabsStreamingTts implements TtsOutput {
  available = false;
  speaking = false;
  private player?: AudioPlayer;
  private activeAbort?: AbortController;
  private stopPlayback?: () => void;
  private modelId: string;
  private preset: VoicePresetName;
  private customVoiceId: string;

  constructor(private opts: ElevenLabsTtsOptions) {
    this.modelId = opts.modelId ?? "eleven_v3";
    this.customVoiceId = opts.voiceId;
    this.preset = opts.preset ?? presetForVoiceId(opts.voiceId);
  }

  getVoicePreset(): VoicePresetName {
    return this.preset;
  }

  setVoicePreset(preset: VoicePresetName): VoicePresetName {
    this.preset = preset;
    this.customVoiceId = VOICE_PRESETS[preset].voiceId;
    return this.preset;
  }

  private activePresetConfig(): VoicePresetConfig {
    const base = VOICE_PRESETS[this.preset];
    return { ...base, voiceId: this.customVoiceId || base.voiceId };
  }

  async start(): Promise<{ available: boolean; reason?: string }> {
    const key = process.env.ELEVENLABS_API_KEY?.trim();
    this.available = Boolean(key);
    return this.available
      ? { available: true }
      : { available: false, reason: "ELEVENLABS_API_KEY missing" };
  }

  attach(connection: VoiceConnection) {
    if (!this.player) {
      this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
      this.player.on("error", () => {
        this.speaking = false;
        this.stopPlayback?.();
      });
    }
    connection.subscribe(this.player);
  }

  async speak(
    text: string,
    memberNames?: Map<string, string>,
    customPlay?: (stream: Readable) => Promise<void>,
  ): Promise<TtsSpeakResult> {
    const key = process.env.ELEVENLABS_API_KEY?.trim();
    if (!this.available || !key) return { spoken: false, synthMs: 0, durationMs: 0 };
    const presetCfg = this.activePresetConfig();
    const cleaned = cleanForElevenLabsTts(text, memberNames, presetCfg.monotone);
    if (!cleaned) return { spoken: false, synthMs: 0, durationMs: 0 };

    this.stopSpeaking();
    const ac = (this.activeAbort = new AbortController());
    const t0 = Date.now();
    try {
      const qs =
        this.modelId === "eleven_v3"
          ? "output_format=pcm_24000"
          : "output_format=pcm_24000&optimize_streaming_latency=3";
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(presetCfg.voiceId)}/stream?${qs}`;
      const res = await fetch(url, {
        method: "POST",
        signal: ac.signal,
        headers: {
          "xi-api-key": key,
          "Content-Type": "application/json",
          Accept: "audio/pcm",
        },
        body: JSON.stringify({
          text: cleaned,
          model_id: this.modelId,
          voice_settings: {
            stability: presetCfg.stability,
            similarity_boost: presetCfg.similarityBoost,
          },
        }),
      });
      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => "");
        console.warn(`[Jarvis TTS] ElevenLabs stream HTTP ${res.status}: ${errBody.slice(0, 240)}`);
        return { spoken: false, synthMs: Date.now() - t0, durationMs: 0 };
      }

      const ttfbMs = Date.now() - t0;
      const webStream = res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>;
      const nodeIn = Readable.fromWeb(webStream);
      const stereo = new Pcm24kMonoTo48kStereo();
      nodeIn.on("error", () => stereo.destroy());
      nodeIn.pipe(stereo);

      if (customPlay) {
        this.speaking = true;
        try {
          await customPlay(stereo);
        } finally {
          this.speaking = false;
        }
        return { spoken: true, synthMs: ttfbMs, durationMs: Date.now() - t0 - ttfbMs };
      }

      if (!this.player) {
        stereo.destroy();
        return { spoken: false, synthMs: ttfbMs, durationMs: 0 };
      }

      const playStart = Date.now();
      await this.playStream(stereo);
      return { spoken: true, synthMs: ttfbMs, durationMs: Date.now() - playStart };
    } catch {
      return { spoken: false, synthMs: Date.now() - t0, durationMs: 0 };
    } finally {
      if (this.activeAbort === ac) this.activeAbort = undefined;
    }
  }

  private playStream(stereo: Readable): Promise<void> {
    const player = this.player!;
    return new Promise((resolve) => {
      this.speaking = true;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.speaking = false;
        this.stopPlayback = undefined;
        player.off(AudioPlayerStatus.Idle, finish);
        stereo.destroy();
        resolve();
      };
      this.stopPlayback = () => {
        player.stop(true);
        finish();
      };
      player.once(AudioPlayerStatus.Idle, finish);
      const resource = createAudioResource(stereo, { inputType: StreamType.Raw });
      player.play(resource);
    });
  }

  stopSpeaking() {
    this.activeAbort?.abort();
    this.activeAbort = undefined;
    this.stopPlayback?.();
  }

  async close() {
    this.stopSpeaking();
    this.player?.stop(true);
    this.player = undefined;
    this.available = false;
  }
}
