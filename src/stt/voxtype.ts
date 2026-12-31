import fs from "node:fs";
import { spawn } from "node:child_process";
import type { StreamingSttSession, SttProvider, SttResult } from "./types.js";

export class VoxtypeProvider implements SttProvider {
  constructor(readonly name: "voxtype-parakeet" | "voxtype-cohere", private engine: "parakeet" | "cohere",
    private options?: { binary: string; extraArgs: string[] }) {}

  openPcmStream({ timeoutMs = 15000 } = {}): StreamingSttSession {
    const start = Date.now();
    const child = spawn(this.options?.binary ?? "/usr/bin/voxtype",
      this.options?.extraArgs ?? ["transcribe","--engine",this.engine,"--raw","--plain","-"]);
    let text = "", failed = false;
    const abort = () => { failed = true; child.kill("SIGKILL"); };
    let timer = setTimeout(abort, Math.max(45000, timeoutMs + 30000));
    child.stdout.setEncoding("utf8").on("data", chunk => { text += chunk; });
    child.stderr.resume();
    child.stdin.on("error", abort);
    child.on("error", () => { failed = true; });
    // Resolve early failures to a value so a crash before end() cannot be an unhandled rejection.
    const result = new Promise<SttResult | null>(resolve => child.once("close", code => {
      clearTimeout(timer);
      resolve(!failed && code === 0 ? { text:text.trim(), provider:this.name, latencyMs:Date.now()-start } : null);
    }));
    return {
      writePcm(chunk) { if (!failed && child.stdin.writable) child.stdin.write(chunk); },
      async end() {
        clearTimeout(timer);
        timer = setTimeout(abort, timeoutMs);
        if (child.stdin.writable) child.stdin.end();
        const value = await result;
        if (!value || failed) throw Error("voxtype failed or timed out");
        return value;
      },
      abort,
    };
  }

  async transcribeFile(file: string) {
    const pcm = fs.readFileSync(file).subarray(44);
    const stream = this.openPcmStream({timeoutMs:60000});
    stream.writePcm(pcm);
    return stream.end();
  }
}
