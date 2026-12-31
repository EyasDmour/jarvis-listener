// tests/audio/audio.test.ts
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { AudioMixer } from "../../src/audio/mixer.js";
import { SoftSilenceTrimmer } from "../../src/audio/silence-trimmer.js";

function makeTonePcm(ms: number, amp = 8000): Buffer {
  const samples = Math.floor((16000 * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(i % 2 === 0 ? amp : -amp, i * 2);
  return buf;
}

describe("AudioMixer and SoftSilenceTrimmer", () => {
  it("isolates authorized speaker pre-roll from simultaneous unauthorized speaker and excludes command speaker from passive mix", () => {
    const mixer = new AudioMixer();
    mixer.pushSpeakerPcm("auth1", { speakerName: "Eyas", hasJarvisAccess: true, isOwner: true }, makeTonePcm(200, 10000), 1000);
    mixer.pushSpeakerPcm("guest1", { speakerName: "Guest", hasJarvisAccess: false, isOwner: false }, makeTonePcm(200, 5000), 1000);
    expect(mixer.getSpeakerPreRoll("auth1", 200).readInt16LE(0)).toBe(10000);

    mixer.setCommandIsolatedSpeaker("auth1");
    mixer.pushSpeakerPcm("auth1", { speakerName: "Eyas", hasJarvisAccess: true, isOwner: true }, makeTonePcm(100, 12000), 1200);
    const frame = mixer.drainMixedFrame(1300);
    expect(frame.activeSpeakers).not.toContain("Eyas");
  });

  it("retains ~350ms padding around speech, strips >700ms dead air, and flushes valid WAV", () => {
    const trimmer = new SoftSilenceTrimmer({ minFlushSpeechMs: 1000, naturalPauseMs: 800, maxChunkSpeechMs: 5000, padMs: 350, deadAirMs: 700 });
    trimmer.push(Buffer.alloc(32000), 0); // 1s silence
    trimmer.push(makeTonePcm(1200, 6000), 1000); // 1.2s speech
    const res = trimmer.push(Buffer.alloc(32000), 2200); // 1s trailing silence -> natural pause flush
    expect(res?.flushWavPath).toBeTruthy();
    const stat = fs.statSync(res!.flushWavPath!);
    expect(stat.size).toBeGreaterThan(44 + 16000 * 2); // >1s audio + 44B WAV header
    fs.unlinkSync(res!.flushWavPath!);
  });
});

it("saturates every sample, consumes once, tracks overlaps and bounds pre-roll", () => {
  const mixer = new AudioMixer();
  for (const name of ["A","B"]) mixer.pushSpeakerPcm(name,{speakerName:name,hasJarvisAccess:true,isOwner:false},makeTonePcm(1100,22000),0);
  expect(mixer.getSpeakerPreRoll("A",2000)).toHaveLength(32000);
  const {pcm} = mixer.drainMixedFrame(0);
  expect(pcm.readInt16LE()).toBe(32767);
  expect(pcm.readInt16LE(2)).toBe(-32768);
  expect(mixer.getTimelineHeader(0,1000)).toBe("[00:00-00:01] A | [00:00-00:01] B");
  for (let i=1;i<55;i++) mixer.drainMixedFrame(20*i);
  expect(mixer.drainMixedFrame(1100).activeSpeakers).toEqual([]);
});

it("retains exactly two pads across long silence and maps speakers to trimmed time", () => {
  const t = new SoftSilenceTrimmer();
  const speaker = {userId:"1",speakerName:"E",hasJarvisAccess:true,isOwner:true};
  t.push(makeTonePcm(100),0,[speaker]);
  t.push(Buffer.alloc(32000*4),100);
  t.push(makeTonePcm(100),4100,[speaker]);
  const out = t.forceFlush()!;
  try {
    const wav = fs.readFileSync(out.flushWavPath);
    expect(wav.toString("ascii",0,4)).toBe("RIFF");
    expect(wav.readUInt32LE(40)).toBe(900*32);
    expect(out.spans[1].startSec).toBeCloseTo(0.8);
    expect(out.speechMs).toBe(200);
    expect(t.forceFlush()).toBeNull();
  } finally { fs.unlinkSync(out.flushWavPath); }
});

it("hard flushes without losing the next samples", () => {
  const t = new SoftSilenceTrimmer({maxChunkSpeechMs:100});
  const a = t.push(makeTonePcm(160),0)!;
  const b = t.forceFlush()!;
  try { expect([a.speechMs,b.speechMs]).toEqual([100,60]); }
  finally { fs.unlinkSync(a.flushWavPath); fs.unlinkSync(b.flushWavPath); }
});
