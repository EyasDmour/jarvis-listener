import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { appendSpan, bytesPerMs, type Speaker, type SpeakerSpan } from "./mixer.js";

export function writeWav16kMono(pcm: Buffer, outPath: string) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  const fd = fs.openSync(outPath, "wx", 0o600);
  try { fs.writeFileSync(fd, Buffer.concat([header, pcm])); }
  catch (e) { fs.unlinkSync(outPath); throw e; }
  finally { fs.closeSync(fd); }
}

export function tempWav(pcm: Buffer) {
  const file = path.join(os.tmpdir(), "jarvis-" + randomUUID() + ".wav");
  writeWav16kMono(pcm, file);
  return file;
}

function rms(frame: Buffer) {
  let energy = 0;
  for (let i = 0; i < frame.length; i += 2) energy += frame.readInt16LE(i) ** 2;
  return Math.sqrt(energy / (frame.length / 2));
}

const defaults = { sampleRate: 16000, rmsThreshold: 300, padMs: 350, deadAirMs: 700,
  minFlushSpeechMs: 45000, naturalPauseMs: 2500, maxChunkSpeechMs: 120000 };
export type Flush = { flushWavPath: string; speechMs: number; spans: SpeakerSpan[] };

export class SoftSilenceTrimmer {
  private cfg: typeof defaults;
  private frames: Buffer[] = [];
  private spans: SpeakerSpan[] = [];
  private speech = 0;
  private length = 0;
  private pause = 0;
  private pending = Buffer.alloc(0);
  private ready: Flush[] = [];

  constructor(options: Partial<typeof defaults> = {}) {
    this.cfg = { ...defaults, ...options };
  }

  private append(frame: Buffer, speakers: Speaker[] = []) {
    const end = this.length + frame.length / bytesPerMs;
    for (const s of speakers) appendSpan(this.spans, s, this.length / 1000, end / 1000);
    this.frames.push(frame);
    this.length = end;
  }

  push(pcm: Buffer, _nowMs: number, speakers: Speaker[] = []): Flush | null {
    const c = this.cfg;
    const pad = c.padMs * bytesPerMs;
    for (let i = 0; i < pcm.length; i += bytesPerMs * 20) {
      const frame = pcm.subarray(i, i + bytesPerMs * 20);
      const ms = frame.length / bytesPerMs;
      if (rms(frame) >= c.rmsThreshold) {
        if (this.pending.length) {
          const keep = this.speech && this.pause <= c.deadAirMs ? this.pending.length : pad;
          this.append(this.pending.subarray(this.pending.length - Math.min(keep, this.pending.length)));
        }
        this.pending = Buffer.alloc(0);
        this.pause = 0;
        this.speech += ms;
        this.append(frame, speakers);
      } else {
        // Commit the trailing pad once, then retain only the next leading pad.
        const post = this.speech ? Math.max(0, Math.min(frame.length, pad - this.pause * bytesPerMs)) : 0;
        if (post) this.append(frame.subarray(0, post));
        this.pause += ms;
        this.pending = Buffer.concat([this.pending, frame.subarray(post)]).subarray(-Math.max(pad, c.deadAirMs * bytesPerMs));
      }
      if (this.length >= c.maxChunkSpeechMs || (this.speech >= c.minFlushSpeechMs && this.pause >= c.naturalPauseMs))
        this.finish();
    }
    return this.ready.shift() ?? null;
  }

  private finish() {
    if (this.speech) this.ready.push({ flushWavPath: tempWav(Buffer.concat(this.frames)), speechMs: this.speech, spans: this.spans });
    this.frames = [];
    this.spans = [];
    this.speech = this.length = this.pause = 0;
    this.pending = Buffer.alloc(0);
  }

  forceFlush(): Flush | null {
    this.finish();
    return this.ready.shift() ?? null;
  }
}
