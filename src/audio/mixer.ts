export type Speaker = { userId: string; speakerName: string; hasJarvisAccess: boolean; isOwner: boolean };
export type SpeakerSpan = Speaker & { startSec: number; endSec: number };
export const bytesPerMs = 32;
const frameBytes = bytesPerMs * 20;

export function appendSpan(spans: SpeakerSpan[], speaker: Speaker, startSec: number, endSec: number) {
  const last = spans.findLast(s => s.userId === speaker.userId);
  if (last && startSec <= last.endSec + 0.001 && last.hasJarvisAccess === speaker.hasJarvisAccess
      && last.isOwner === speaker.isOwner && last.speakerName === speaker.speakerName) {
    last.endSec = Math.max(last.endSec, endSec);
  } else spans.push({ ...speaker, startSec, endSec });
}

function clock(seconds: number) {
  return [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(n => String(n).padStart(2, "0")).join(":");
}
export function formatTimeline(spans: SpeakerSpan[]) {
  return spans.map(s => "[" + clock(s.startSec) + "-" + clock(s.endSec) + "] " + s.speakerName).join(" | ");
}

class PcmRing {
  private data = Buffer.alloc(32000);
  private cursor = 0;
  private size = 0;
  push(input: Buffer) {
    const pcm = input.subarray(-this.data.length);
    const first = pcm.copy(this.data, this.cursor);
    pcm.copy(this.data, 0, first);
    this.size = Math.min(this.size + pcm.length, this.data.length);
    this.cursor = (this.cursor + pcm.length) % this.data.length;
  }
  tail(ms: number) {
    const count = Math.min(this.size, ms * bytesPerMs);
    const start = this.cursor - count;
    if (start >= 0) return Buffer.from(this.data.subarray(start, this.cursor));
    return Buffer.concat([this.data.subarray(start), this.data.subarray(0, this.cursor)]);
  }
}

type Track = { ring: PcmRing; queue: Buffer; speaker: Speaker; endMs: number };
export class AudioMixer {
  private tracks = new Map<string, Track>();
  private spans: SpeakerSpan[] = [];
  private isolated: string | null = null;

  pushSpeakerPcm(userId: string, meta: Omit<Speaker,"userId">, pcm: Buffer, nowMs: number) {
    const speaker = { ...meta, userId };
    let track = this.tracks.get(userId);
    if (!track || nowMs - track.endMs > 1000) {
      track = { speaker, ring: new PcmRing(), queue: Buffer.alloc(0), endMs: nowMs };
      this.tracks.set(userId, track);
    }
    track.ring.push(pcm);
    track.speaker = speaker;
    const start = nowMs - track.endMs < 40 ? track.endMs : nowMs;
    track.endMs = start + pcm.length / bytesPerMs;
    if (userId === this.isolated) return;
    track.queue = Buffer.concat([track.queue, pcm]).subarray(-64000);
    appendSpan(this.spans, speaker, start / 1000, track.endMs / 1000);
    while (this.spans[0]?.endSec < nowMs / 1000 - 125) this.spans.shift();
  }

  getSpeakerPreRoll(userId: string, durationMs: number) {
    return this.tracks.get(userId)?.ring.tail(durationMs) ?? Buffer.alloc(0);
  }

  setCommandIsolatedSpeaker(userId: string | null) {
    this.isolated = userId;
    const track = userId && this.tracks.get(userId);
    if (track) track.queue = Buffer.alloc(0);
  }

  drainMixedFrame(nowMs: number) {
    const sums = new Int32Array(frameBytes / 2);
    const speakers: Speaker[] = [];
    for (const [id, track] of this.tracks) {
      if (!track.queue.length && nowMs > track.endMs + 2000) this.tracks.delete(id);
      if (this.isolated === id || !track.queue.length) continue;
      speakers.push(track.speaker);
      const frame = track.queue.subarray(0, frameBytes);
      track.queue = track.queue.subarray(frameBytes);
      for (let i = 0; i < frame.length / 2; i++) sums[i] += frame.readInt16LE(i * 2);
    }
    const pcm = Buffer.alloc(frameBytes);
    sums.forEach((v, i) => pcm.writeInt16LE(Math.max(-32768, Math.min(32767, v)), 2*i));
    return { pcm, speakers, activeSpeakers: speakers.map(s => s.speakerName) };
  }

  getTimelineHeader(sinceMs: number, untilMs: number) {
    const from = sinceMs / 1000, to = untilMs / 1000;
    return formatTimeline(this.spans.filter(s => s.startSec < to && s.endSec > from).map(s => ({
      ...s, startSec: Math.max(0, s.startSec - from), endSec: Math.min(to, s.endSec) - from,
    })));
  }
}
