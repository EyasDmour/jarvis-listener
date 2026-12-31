import { describe, it, expect } from "vitest";
import { cleanForTts, KokoroTtsOutput } from "../../src/tts/kokoro.js";

describe("Kokoro TTS text cleaner and sidecar bridge", () => {
  it("resolves Discord mentions, strips markdown and URLs, and skips predominantly Arabic text", () => {
    const names = new Map([
      ["1089621752218390678", "Mohammad"],
      ["1186315922529595404", "Aws"],
    ]);
    expect(cleanForTts("Pinged <@1089621752218390678> and <@!1186315922529595404> in **#dev**.", names)).toBe(
      "Pinged Mohammad and Aws in #dev.",
    );
    expect(cleanForTts("See `src/index.ts` and https://github.com/EyasDmour/WayBill for details.")).toBe(
      "See src/index.ts and for details.",
    );
    expect(cleanForTts("تم الاتفاق على عدم استخدام LDAP في المشروع.")).toBe("");
  });

  it("synthesizes PCM via NDJSON sidecar and degrades gracefully if binary is missing", async () => {
    const missing = new KokoroTtsOutput({ command: "/nonexistent-python", args: [] });
    expect((await missing.start()).available).toBe(false);
    expect((await missing.speak("hello")).spoken).toBe(false);

    const mockPcm = Buffer.alloc(1920, 1).toString("base64");
    const mock = new KokoroTtsOutput({
      command: process.execPath,
      args: [
        "-e",
        `console.log(JSON.stringify({event:"ready"}));
         const rl = require("readline").createInterface({input:process.stdin});
         rl.on("line", l => { const m = JSON.parse(l); console.log(JSON.stringify({id:m.id,pcmB64:"${mockPcm}",durationMs:10,synthMs:5})); });`,
      ],
    });
    expect((await mock.start()).available).toBe(true);
    const played: Buffer[] = [];
    const res = await mock.speak("Yes sir, loud and clear.", undefined, async (pcm) => {
      played.push(pcm);
    });
    expect(res.spoken).toBe(true);
    expect(res.synthMs).toBe(5);
    expect(played).toHaveLength(1);
    expect(played[0].length).toBe(1920);
    await mock.close();
  });
});
