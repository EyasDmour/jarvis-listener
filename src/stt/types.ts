import fs from "node:fs";
import { z } from "zod";
import type { SttProviderName } from "../config/env.js";

export type SttOptions = { timeline?: string; languageHint?: string };
export type Word = { text: string; start: number; end: number };
export type SttResult = { text: string; provider: SttProviderName; latencyMs: number; words?: Word[] };
export interface StreamingSttSession {
  writePcm(chunk: Buffer): void;
  end(): Promise<SttResult>;
  abort(): void;
}
export interface SttProvider {
  name: SttProviderName;
  transcribeFile(wavPath: string, opts?: SttOptions): Promise<SttResult>;
  openPcmStream?(opts?: { timeoutMs?: number }): StreamingSttSession;
}

export function apiKey(name: string) {
  const key = process.env[name];
  if (!key) throw Error("STT provider unconfigured");
  return key;
}
export async function post(url: string, headers: Record<string,string>, body: BodyInit) {
  const response = await fetch(url, { method:"POST", body, headers, signal: AbortSignal.timeout(45000), redirect:"error" });
  if (!response.ok) throw Error("HTTP " + response.status);
  return response.json();
}

const transcript = z.object({
  text: z.string(),
  words: z.array(z.object({ text:z.string(), start:z.number(), end:z.number() })).optional().catch(undefined),
});
export async function multipart(provider: SttProviderName, file: string, url: string,
    headers: Record<string,string>, fields: Record<string,string | undefined>): Promise<SttResult> {
  const start = Date.now();
  const data = new FormData();
  data.set("file", new Blob([fs.readFileSync(file)], { type:"audio/wav" }), "audio.wav");
  for (const [key,value] of Object.entries(fields)) if (value) data.set(key, value);
  const result = transcript.parse(await post(url, headers, data));
  return { ...result, provider, latencyMs: Date.now() - start };
}
