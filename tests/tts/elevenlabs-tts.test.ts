import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import {
  Pcm24kMonoTo48kStereo,
  cleanForElevenLabsTts,
  ElevenLabsStreamingTts,
} from "../../src/tts/elevenlabs.js";

describe("ElevenLabs streaming TTS", () => {
  it("upsamples 24kHz mono PCM to 48kHz stereo PCM cleanly across odd-byte chunk splits", async () => {
    // 4 mono int16 samples (8 bytes): [0, 1000, 2000, 3000]
    const mono = Buffer.alloc(8);
    mono.writeInt16LE(0, 0);
    mono.writeInt16LE(1000, 2);
    mono.writeInt16LE(2000, 4);
    mono.writeInt16LE(3000, 6);

    const xform = new Pcm24kMonoTo48kStereo();
    const outChunks: Buffer[] = [];
    xform.on("data", (c: Buffer) => outChunks.push(c));
    const done = new Promise<void>((r) => xform.on("end", r));

    // Feed odd-sized byte slices (3 bytes, then 2 bytes, then 3 bytes)
    xform.write(mono.subarray(0, 3));
    xform.write(mono.subarray(3, 5));
    xform.end(mono.subarray(5));
    await done;

    const stereo = Buffer.concat(outChunks);
    expect(stereo.length).toBe(mono.length * 4); // 2x sample rate * 2 channels = 32 bytes
    // First stereo frame L/R should both equal 0
    expect(stereo.readInt16LE(0)).toBe(0);
    expect(stereo.readInt16LE(2)).toBe(0);
    // Interpolated midpoint between 0 and 1000 -> 500 on both L/R
    expect(stereo.readInt16LE(4)).toBe(500);
    expect(stereo.readInt16LE(6)).toBe(500);
  });

  it("preserves ElevenLabs v3 emotive audio tags and Arabic while cleaning mentions and URLs", () => {
    const names = new Map([["1089621752218390678", "Mohammad"]]);
    expect(
      cleanForElevenLabsTts(
        "[sighs] Okay <@1089621752218390678>, check **WayBill** at https://example.com [giggles]",
        names,
      ),
    ).toBe("[sighs] Okay Mohammad, check WayBill at [giggles]");
    expect(cleanForElevenLabsTts("[excited] تمام يا محمد!")).toBe("[excited] تمام يا محمد!");
  });

  it("streams chunks directly to playback as they arrive without waiting for full synthesis", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        expect(url).toContain("/v1/text-to-speech/n7Wi4g1bhpw4Bs8HK5ph/stream");
        expect(url).toContain("output_format=pcm_24000");
        expect(url).not.toContain("optimize_streaming_latency");
        return new Response(body, { status: 200 });
      }),
    );

    try {
      const tts = new ElevenLabsStreamingTts({ voiceId: "n7Wi4g1bhpw4Bs8HK5ph", modelId: "eleven_v3" });
      expect((await tts.start()).available).toBe(true);

      const received: Buffer[] = [];
      let streamStarted = false;
      const speakPromise = tts.speak("[giggles] Hi there!", undefined, async (stream: Readable) => {
        streamStarted = true;
        for await (const chunk of stream) received.push(Buffer.from(chunk));
      });

      // Push first chunk BEFORE closing stream and verify playback already started receiving it
      await vi.waitFor(() => expect(streamStarted).toBe(true));
      controller.enqueue(new Uint8Array(16));
      await vi.waitFor(() => expect(received.length).toBeGreaterThan(0));
      controller.enqueue(new Uint8Array(16));
      controller.close();

      const res = await speakPromise;
      expect(res.spoken).toBe(true);
      expect(Buffer.concat(received).length).toBe(32 * 4);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("switches to gigachad preset with deep monotone voice, stability 1.0, and strips emotive tags", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key");
    let capturedUrl = "";
    let capturedBody: { text?: string; voice_settings?: { stability?: number } } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        capturedUrl = url;
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(16));
            c.close();
          },
        });
        return new Response(body, { status: 200 });
      }),
    );

    try {
      const tts = new ElevenLabsStreamingTts({ voiceId: "n7Wi4g1bhpw4Bs8HK5ph", modelId: "eleven_v3" });
      await tts.start();
      expect(tts.getVoicePreset()).toBe("gigi");
      expect(tts.setVoicePreset("gigachad")).toBe("gigachad");

      await tts.speak("[giggles] Yes! I agree!!", undefined, async (stream: Readable) => {
        for await (const _chunk of stream) {
          /* drain */
        }
      });

      expect(capturedUrl).toContain("/v1/text-to-speech/dT6sKgPdhCdttFiM2eHs/stream");
      expect(capturedBody.voice_settings?.stability).toBe(1);
      expect(capturedBody.text).toBe("Yes. I agree.");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
