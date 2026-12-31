import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import path from "node:path";
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import type { TtsOutput, TtsSpeakResult } from "./types.js";

const ARABIC_RE = /[\u0600-\u06FF]/g;
const LETTER_RE = /\p{L}/gu;

export function cleanForTts(text: string, memberNames?: Map<string, string>): string {
  let out = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<@!?(\d+)>/g, (_, id: string) => memberNames?.get(id) ?? "")
    .replace(/<@&\d+>/g, "team")
    .replace(/<#\d+>/g, "channel")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[*_`~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!out) return "";
  const letters = out.match(LETTER_RE) ?? [];
  const arabic = out.match(ARABIC_RE) ?? [];
  if (letters.length > 0 && arabic.length / letters.length > 0.4) return "";
  return out.slice(0, 600);
}

type KokoroOptions = {
  command?: string;
  args?: string[];
  voice?: string;
  speed?: number;
  timeoutMs?: number;
};

type PendingSynth = {
  resolve: (val: { pcm: Buffer; synthMs: number; durationMs: number }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

export class KokoroTtsOutput implements TtsOutput {
  available = false;
  speaking = false;
  private child?: ChildProcessWithoutNullStreams;
  private player?: AudioPlayer;
  private pending = new Map<string, PendingSynth>();
  private stopPlayback?: () => void;
  private voice: string;
  private speed: number;
  private timeoutMs: number;

  constructor(private opts: KokoroOptions = {}) {
    this.voice = opts.voice ?? "bm_george";
    this.speed = opts.speed ?? 1.05;
    this.timeoutMs = opts.timeoutMs ?? 15000;
  }

  start(): Promise<{ available: boolean; reason?: string }> {
    const command = this.opts.command ?? path.resolve("sidecar/.venv/bin/python");
    const args = this.opts.args ?? [path.resolve("sidecar/tts_sidecar.py")];
    return new Promise((resolve) => {
      let settled = false;
      const done = (available: boolean, reason?: string) => {
        if (settled) return;
        settled = true;
        this.available = available;
        resolve({ available, reason });
      };
      const timer = setTimeout(() => {
        this.child?.kill("SIGKILL");
        done(false, "TTS sidecar timed out on startup");
      }, 15000);
      try {
        const child = (this.child = spawn(command, args, {
          env: { ...process.env, TTS_VOICE: this.voice, TTS_SPEED: String(this.speed) },
        }));
        child.stderr.resume();
        child.on("error", () => {
          clearTimeout(timer);
          this.failAll("TTS sidecar unavailable");
          done(false, "spawn error");
        });
        child.on("close", () => {
          clearTimeout(timer);
          this.available = false;
          this.child = undefined;
          this.failAll("TTS sidecar exited");
          done(false, "exited before ready");
        });
        createInterface({ input: child.stdout }).on("line", (line) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (msg.event === "ready") {
            clearTimeout(timer);
            done(true);
            return;
          }
          if (typeof msg.id === "string") {
            const p = this.pending.get(msg.id);
            if (!p) return;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (typeof msg.error === "string") p.reject(new Error(msg.error));
            else
              p.resolve({
                pcm: typeof msg.pcmB64 === "string" && msg.pcmB64 ? Buffer.from(msg.pcmB64, "base64") : Buffer.alloc(0),
                synthMs: Number(msg.synthMs ?? 0),
                durationMs: Number(msg.durationMs ?? 0),
              });
          }
        });
      } catch {
        clearTimeout(timer);
        done(false, "spawn threw");
      }
    });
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

  private synthesize(text: string): Promise<{ pcm: Buffer; synthMs: number; durationMs: number }> {
    const child = this.child;
    if (!this.available || !child || !child.stdin.writable) {
      return Promise.reject(new Error("TTS sidecar not ready"));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("TTS synth timeout"));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, text, voice: this.voice, speed: this.speed }) + "\n");
    });
  }

  async speak(
    text: string,
    memberNames?: Map<string, string>,
    customPlay?: (pcm: Buffer) => Promise<void>,
  ): Promise<TtsSpeakResult> {
    if (!this.available) return { spoken: false, synthMs: 0, durationMs: 0 };
    const cleaned = cleanForTts(text, memberNames);
    if (!cleaned) return { spoken: false, synthMs: 0, durationMs: 0 };
    try {
      const { pcm, synthMs, durationMs } = await this.synthesize(cleaned);
      if (pcm.length === 0) return { spoken: false, synthMs, durationMs: 0 };
      if (customPlay) {
        this.speaking = true;
        try {
          await customPlay(pcm);
        } finally {
          this.speaking = false;
        }
        return { spoken: true, synthMs, durationMs };
      }
      if (!this.player) return { spoken: false, synthMs, durationMs };
      await this.playPcm(pcm);
      return { spoken: true, synthMs, durationMs };
    } catch {
      return { spoken: false, synthMs: 0, durationMs: 0 };
    }
  }

  private playPcm(pcm: Buffer): Promise<void> {
    const player = this.player!;
    this.stopSpeaking();
    return new Promise((resolve) => {
      this.speaking = true;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.speaking = false;
        this.stopPlayback = undefined;
        player.off(AudioPlayerStatus.Idle, finish);
        resolve();
      };
      this.stopPlayback = () => {
        player.stop(true);
        finish();
      };
      player.once(AudioPlayerStatus.Idle, finish);
      const resource = createAudioResource(Readable.from([pcm]), { inputType: StreamType.Raw });
      player.play(resource);
    });
  }

  stopSpeaking() {
    this.stopPlayback?.();
  }

  private failAll(reason: string) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  async close() {
    this.stopSpeaking();
    this.player?.stop(true);
    this.player = undefined;
    this.available = false;
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
}
