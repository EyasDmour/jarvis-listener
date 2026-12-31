// tests/stt/stt.test.ts
import { describe, it, expect, vi } from "vitest";
import { VoxtypeProvider } from "../../src/stt/voxtype.js";
import { SttRouter } from "../../src/stt/router.js";
import type { SttProvider } from "../../src/stt/types.js";

describe("STT providers and router", () => {
  it("streams PCM to voxtype stdin and returns plain stdout", async () => {
    const provider = new VoxtypeProvider("voxtype-parakeet", "parakeet", {
      binary: process.execPath,
      extraArgs: ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("check waybill auth\\n"));`],
    });
    const stream = provider.openPcmStream!({ timeoutMs: 2000 });
    stream.writePcm(Buffer.alloc(3200));
    const res = await stream.end();
    expect(res.text).toBe("check waybill auth");
    expect(res.provider).toBe("voxtype-parakeet");
  });

  it("falls back to passive provider when command voxtype hangs past timeout or exits non-zero", async () => {
    const hangingCmd: SttProvider = new VoxtypeProvider("voxtype-parakeet", "parakeet", {
      binary: process.execPath,
      extraArgs: ["-e", "setTimeout(() => {}, 10000);"],
    });
    const fallbackPassive: SttProvider = {
      name: "elevenlabs",
      transcribeFile: vi.fn(async () => ({ text: "fallback transcript", provider: "elevenlabs" as const, latencyMs: 120 })),
    };
    const router = new SttRouter({
      commandProvider: hangingCmd,
      passiveChain: [fallbackPassive],
      commandTimeoutMs: 150,
    });
    const session = router.openCommandStream();
    session.writePcm(Buffer.alloc(3200));
    const res = await session.end();
    expect(res.text).toBe("fallback transcript");
    expect(fallbackPassive.transcribeFile).toHaveBeenCalledTimes(1);
  });

  it("walks passive fallback chain on 429 rate-limit error", async () => {
    const primary: SttProvider = { name: "elevenlabs", transcribeFile: vi.fn(async () => { throw new Error("HTTP 429"); }) };
    const secondary: SttProvider = { name: "groq", transcribeFile: vi.fn(async () => ({ text: "مرحبا", provider: "groq" as const, latencyMs: 90 })) };
    const router = new SttRouter({ commandProvider: primary, passiveChain: [primary, secondary] });
    const res = await router.transcribePassive("/tmp/fake.wav", "[00:00-00:05] Eyas");
    expect(res.provider).toBe("groq");
    expect(res.text).toBe("مرحبا");
  });
});

import fs from "node:fs";
import { tempWav } from "../../src/audio/silence-trimmer.js";
import { providerFor } from "../../src/stt/router.js";

it("recovers the complete command after early nonzero exit and removes its WAV", async () => {
  let file = "";
  const fallback: SttProvider = {name:"groq", async transcribeFile(f) {
    file = f;
    expect(fs.readFileSync(f).subarray(44)).toEqual(Buffer.alloc(320,8));
    return {provider:"groq",text:"ok",latencyMs:2};
  }};
  const cmd = new VoxtypeProvider("voxtype-parakeet","parakeet",{binary:process.execPath,extraArgs:["-e","process.exit(1)"]});
  const stream = new SttRouter({commandProvider:cmd,passiveChain:[fallback]}).openCommandStream();
  await new Promise(r=>setTimeout(r,80));
  stream.writePcm(Buffer.alloc(320,8));
  expect((await stream.end()).text).toBe("ok");
  expect(fs.existsSync(file)).toBe(false);
});

it("uses Scribe v2, Groq and Gemini request formats and preserves word timestamps", async () => {
  const file = tempWav(Buffer.alloc(320));
  for(const key of ["ELEVENLABS_API_KEY","GROQ_API_KEY","GEMINI_API_KEY"]) vi.stubEnv(key,"test-only");
  const words = [{text:"hello",start:0,end:0.1,type:"word"}];
  vi.stubGlobal("fetch",vi.fn(async (url:string,init:RequestInit) => {
    if(url.includes("googleapis")) {
      expect(JSON.parse(String(init.body)).contents[0].parts[1].inlineData.mimeType).toBe("audio/wav");
      return Response.json({candidates:[{content:{parts:[{text:"hello"}]}}]});
    }
    const form = init.body as FormData;
    expect(form.get("file")).toBeInstanceOf(Blob);
    if (url.includes("elevenlabs")) {
      expect(form.get("model_id")).toBe("scribe_v2");
      expect(form.get("diarize")).toBe("false");
      expect(new Headers(init.headers).get("xi-api-key")).toBe("test-only");
    } else expect(form.get("model")).toBe("whisper-large-v3-turbo");
    return Response.json({text:"hello",words});
  }));
  try {
    for (const id of ["elevenlabs","groq","gemini"] as const) {
      const r = await providerFor(id).transcribeFile(file);
      expect(r.text).toBe("hello");
      if(id==="elevenlabs") expect(r.words?.[0].start).toBe(0);
    }
    expect((await providerFor("agy-direct").transcribeFile(file)).text).toBe("__AGY_DIRECT_AUDIO__:"+file);
  } finally { fs.unlinkSync(file); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

it("does not forward rejected audio to another service on HTTP 400", async () => {
  const p: SttProvider = {name:"groq",transcribeFile: vi.fn(async()=>{throw Error("HTTP 400")})};
  const router = new SttRouter({commandProvider:p,passiveChain:[p,p]});
  await expect(router.transcribePassive("unused","")).rejects.toThrow(/400/);
  expect(p.transcribeFile).toHaveBeenCalledTimes(1);
});

it("does not abort voxtype while speaker is still streaming past timeoutMs before end()", async () => {
  const provider = new VoxtypeProvider("voxtype-parakeet", "parakeet", {
    binary: process.execPath,
    extraArgs: ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("long utterance ok\\n"));`],
  });
  const stream = provider.openPcmStream!({ timeoutMs: 80 });
  stream.writePcm(Buffer.alloc(1600));
  await new Promise((r) => setTimeout(r, 150));
  stream.writePcm(Buffer.alloc(1600));
  const res = await stream.end();
  expect(res.text).toBe("long utterance ok");
});
