// tests/audio/wakeword.test.ts
import { describe, it, expect } from "vitest";
import { WakeWordDetector } from "../../src/audio/wakeword.js";

describe("WakeWordDetector", () => {
  it("emits trigger events parsed from sidecar NDJSON stdout", async () => {
    const det = new WakeWordDetector({
      command: process.execPath,
      args: ["-e", `process.stdin.once("data", () => { console.log(JSON.stringify({ event: "trigger", userId: "467419411557515275", score: 0.87 })); });`],
    });
    const status = await det.start();
    expect(status.available).toBe(true);
    const triggered = new Promise<{ userId: string; score: number }>((resolve) => det.once("trigger", resolve));
    det.feedSpeakerPcm("467419411557515275", Buffer.alloc(2560));
    const ev = await triggered;
    expect(ev.userId).toBe("467419411557515275");
    expect(ev.score).toBeGreaterThan(0.5);
    await det.stop();
  });

  it("degrades gracefully when sidecar binary is missing", async () => {
    const det = new WakeWordDetector({ command: "/nonexistent-python-bin", args: [] });
    const status = await det.start();
    expect(status.available).toBe(false);
    expect(() => det.feedSpeakerPcm("u1", Buffer.alloc(320))).not.toThrow();
  });
});

it("handles split lines, ignores malformed events and marks a crashed detector unavailable", async () => {
  const det = new WakeWordDetector({command:process.execPath,args:["-e",`
    process.stdin.once("data", () => {
      console.log("noise");
      console.log('{"event":"trigger","score":1}');
      process.stdout.write('{"event":"trig');
      setTimeout(() => { console.log('ger","userId":"u","score":0.8}'); process.exit(2); }, 10);
    });
  `]});
  await det.start();
  const seen:string[] = [];
  det.on("trigger", e => seen.push(e.userId));
  const done = new Promise<void>(resolve => det.once("unavailable", resolve));
  det.feedSpeakerPcm("u",Buffer.alloc(2560));
  await done;
  expect(det.available).toBe(false);
  expect(seen).toEqual(["u"]);
  await det.stop();
});
