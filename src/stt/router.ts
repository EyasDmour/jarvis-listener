import fs from "node:fs";
import { tempWav } from "../audio/silence-trimmer.js";
import type { AppConfig, SttProviderName } from "../config/env.js";
import type { StreamingSttSession, SttProvider, SttResult } from "./types.js";
import { agyDirect } from "./agy-direct.js";
import { elevenlabs } from "./elevenlabs.js";
import { gemini } from "./gemini.js";
import { groq } from "./groq.js";
import { VoxtypeProvider } from "./voxtype.js";

export function providerFor(name: SttProviderName): SttProvider {
  switch (name) {
    case "voxtype-parakeet": return new VoxtypeProvider(name,"parakeet");
    case "voxtype-cohere": return new VoxtypeProvider(name,"cohere");
    case "elevenlabs": return elevenlabs;
    case "groq": return groq;
    case "gemini": return gemini;
    case "agy-direct": return agyDirect;
  }
}
export class SttRouter {
  constructor(private opts: { commandProvider: SttProvider; passiveChain: SttProvider[]; commandTimeoutMs?: number }) {}

  static fromConfig(c: AppConfig) {
    const names = new Set([c.passiveSttProvider, ...c.passiveSttFallback]);
    return new SttRouter({commandProvider:providerFor(c.commandSttProvider), passiveChain:Array.from(names,providerFor)});
  }

  getCommandProviderName(): SttProviderName {
    return this.opts.commandProvider.name;
  }

  setCommandProvider(name: SttProviderName): SttProviderName {
    this.opts.commandProvider = providerFor(name);
    return this.opts.commandProvider.name;
  }

  private async attempt(providers: SttProvider[], file: string, timeline: string) {
    let failure: unknown = Error("No STT provider");
    for (const provider of providers) {
      try { return await provider.transcribeFile(file, {timeline}); }
      catch (e) {
        if (e instanceof Error && /^HTTP 4/.test(e.message) && !/^HTTP (408|429)$/.test(e.message)) throw e;
        failure = e;
      }
    }
    throw failure;
  }

  transcribePassive(file: string, timeline: string) {
    return this.attempt(this.opts.passiveChain, file, timeline);
  }

  openCommandStream(): StreamingSttSession {
    const {commandProvider, commandTimeoutMs = 15000, passiveChain} = this.opts;
    const stream = commandProvider.openPcmStream?.({ timeoutMs:commandTimeoutMs });
    const chunks: Buffer[] = [];
    let aborted = false;
    return {
      writePcm(chunk) {
        if (aborted) return;
        chunks.push(Buffer.from(chunk));
        stream?.writePcm(chunk);
      },
      abort() { aborted = true; chunks.length = 0; stream?.abort(); },
      end: async (): Promise<SttResult> => {
        if (stream) {
          try { return await stream.end(); } catch { stream.abort(); }
        }
        if (aborted) throw Error("Command cancelled");
        const file = tempWav(Buffer.concat(chunks));
        let transferred = false;
        try {
          const chain = stream
            ? passiveChain
            : [commandProvider, ...passiveChain.filter((p) => p.name !== commandProvider.name)];
          const result = await this.attempt(chain, file, "");
          // The direct adapter transfers ownership to the bridge's caller until the turn completes.
          transferred = result.provider === "agy-direct";
          return result;
        } finally { if (!transferred) fs.rmSync(file, {force:true}); }
      },
    };
  }
}
