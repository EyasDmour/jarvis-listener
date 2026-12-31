import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";

type Status = { available: boolean; reason?: string };

export class WakeWordDetector extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  available = false;
  constructor(private options?: { command: string; args: string[] }) { super(); }

  start(): Promise<Status> {
    if (this.child) return Promise.resolve({ available: this.available });
    const child = this.child = spawn(this.options?.command ?? "sidecar/.venv/bin/python",
      this.options?.args ?? ["sidecar/wakeword_sidecar.py"], {
        env: { PATH: process.env.PATH, WAKEWORD_THRESHOLD: process.env.WAKEWORD_THRESHOLD },
      });
    child.stderr.resume();
    return new Promise(resolve => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); failed(); }, 15000);
      const ready = () => {
        if (this.child !== child) return;
        clearTimeout(timer);
        this.available = true;
        resolve({ available: true });
      };
      const failed = () => {
        if (this.child !== child) return;
        clearTimeout(timer);
        this.child = undefined;
        this.available = false;
        resolve({ available: false, reason: "Wake detector unavailable" });
        this.emit("unavailable");
      };
      child.on("error", failed);
      child.on("close", failed);
      child.stdin.on("error", () => child.kill());
      // Injected line processors may wait for their first frame before responding.
      if (this.options) child.once("spawn", ready);
      createInterface({ input: child.stdout }).on("line", line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.event === "ready") ready();
        if (event?.event === "trigger" && this.available && typeof event.userId === "string" &&
            Number.isFinite(event.score) && event.score >= 0 && event.score <= 1)
          this.emit("trigger", { userId: event.userId, score: event.score, timestampMs: Date.now() });
      });
    });
  }

  feedSpeakerPcm(userId: string, pcm: Buffer) {
    const input = this.child?.stdin;
    if (this.available && input?.writable && !input.writableNeedDrain)
      input.write(JSON.stringify({ userId, pcmB64: pcm.toString("base64") }) + "\n");
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    this.available = false;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 1000);
      child.once("close", () => { clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
}
