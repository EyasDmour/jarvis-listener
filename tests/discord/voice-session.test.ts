// tests/discord/voice-session.test.ts
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VoiceSessionController } from "../../src/discord/voice-session.js";

describe("VoiceSessionController", () => {
  it("suppresses duplicate mistake flags via cooldown and deletes temp WAV after passive flush", async () => {
    const tmpWav = path.join(os.tmpdir(), `jarvis-test-${Date.now()}.wav`);
    fs.writeFileSync(tmpWav, Buffer.alloc(100));
    const postChat = vi.fn(async () => {});
    const stt = {
      transcribePassive: vi.fn(async () => ({
        text: "let's use LDAP",
        provider: "elevenlabs" as const,
        latencyMs: 50,
      })),
    };
    const agy = {
      sendTurn: vi.fn(async () => ({
        kind: "mistake_flag" as const,
        replyInChat: "WayBill excludes LDAP.",
        topicKey: "ldap",
        kbBullet: null,
      })),
    };

    const ctrl = VoiceSessionController.createForTest({ postChat, stt, agy, cooldownMs: 180_000 });
    await ctrl.handlePassiveFlush(tmpWav, "[00:00-00:05] Mohammad");
    expect(fs.existsSync(tmpWav)).toBe(false);
    expect(postChat).toHaveBeenCalledTimes(1);

    const tmpWav2 = path.join(os.tmpdir(), `jarvis-test2-${Date.now()}.wav`);
    fs.writeFileSync(tmpWav2, Buffer.alloc(100));
    await ctrl.handlePassiveFlush(tmpWav2, "[00:05-00:10] Mohammad");
    expect(postChat).toHaveBeenCalledTimes(1); // suppressed by cooldown
  });

  it("ignores wake triggers from speakers lacking Jarvis Access", async () => {
    const openCommandStream = vi.fn();
    const ctrl = VoiceSessionController.createForTest({
      openCommandStream,
      speakerAccessLookup: () => false,
    });
    await ctrl.handleWakeTrigger("unauthorized-guest");
    expect(openCommandStream).not.toHaveBeenCalled();
  });

  it("cleans up temp files and compacts pinned agy session on sudden stop", async () => {
    const closeAndCompact = vi.fn(async () => ({ checkOk: true }));
    const ctrl = VoiceSessionController.createForTest({ closeAndCompact });
    await ctrl.stop("SIGINT");
    expect(closeAndCompact).toHaveBeenCalledTimes(1);
  });
});

import { downsample } from "../../src/discord/voice-session.js";
import { tempWav } from "../../src/audio/silence-trimmer.js";
import type { Turn } from "../../src/agy/bridge.js";
import { afterEach } from "vitest";
afterEach(() => {
  vi.useRealTimers();
});
const auth = { userId: "1", speakerName: "A", hasJarvisAccess: true, isOwner: false, startSec: 0, endSec: 2 };
const guest = { ...auth, userId: "2", speakerName: "B", hasJarvisAccess: false };
const tone = Buffer.alloc(640, 13);
const answer = { kind: "answer" as const, replyInChat: "OK" };

it("decimates stereo and mixes both channels", () => {
  const pcm = Buffer.alloc(3840);
  for (let i = 0; i < pcm.length; i += 4) pcm.writeInt16LE(12000, i);
  const out = downsample(pcm);
  expect(out.length).toBe(640);
  expect(out.readInt16LE(638)).toBe(6000);
});

it("feeds only the authorized speaker pre-roll and live command, closes after silence and never posts twice", async () => {
  vi.useFakeTimers();
  const writePcm = vi.fn();
  const end = vi.fn(async () => ({
    provider: "voxtype-parakeet" as const,
    text: "hey jarvis status",
    latencyMs: 1,
  }));
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  const postChat = vi.fn(async () => {});
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: (id) => id === "1",
    postChat,
    openCommandStream: () => ({ writePcm, end, abort: vi.fn() }),
    agy: { sendTurn },
  });
  ctrl.ingestPcm(auth, tone);
  ctrl.ingestPcm(guest, Buffer.alloc(640, 7));
  await ctrl.handleWakeTrigger("1");
  ctrl.ingestPcm(guest, Buffer.alloc(640, 8));
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1801);
  expect(writePcm.mock.calls.map((a) => a[0])).toEqual([tone, tone]);
  expect(end).toHaveBeenCalledOnce();
  expect(sendTurn.mock.calls[0][0]).toMatchObject({ type: "COMMAND", speakerId: "1" });
  expect(postChat).toHaveBeenCalledOnce();
  await ctrl.stop();
});

it("requires exclusive attribution and current access for passive commands, rate-limiting passive chime-ins", async () => {
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  const postChat = vi.fn(async () => {});
  let allowed = true;
  const stt = {
    transcribePassive: async () => ({
      text: "يا جارفس وين الملف",
      provider: "elevenlabs" as const,
      latencyMs: 20,
    }),
  };
  const ctrl = VoiceSessionController.createForTest({
    stt,
    agy: { sendTurn },
    postChat,
    speakerAccessLookup: (id) => allowed && id === "1",
  });
  for (const spans of [[guest], [auth, guest], [auth]])
    await ctrl.handlePassiveFlush(tempWav(tone), "", spans);
  allowed = false;
  await ctrl.handlePassiveFlush(tempWav(tone), "", [auth]);
  expect(sendTurn.mock.calls.map(([t]) => t.type)).toEqual([
    "TRANSCRIPT_CHUNK",
    "TRANSCRIPT_CHUNK",
    "COMMAND",
    "TRANSCRIPT_CHUNK",
  ]);
  expect(postChat).toHaveBeenCalledTimes(2); // 1 passive chime-in (others cooldown-suppressed) + 1 COMMAND
});

it("matches word times after a different speaker, rejects overlapping wake words", async () => {
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  const words = [
    { text: "yes", start: 0, end: 1 },
    { text: "يا", start: 2.2, end: 2.4 },
    { text: "جارفس", start: 2.5, end: 3 },
    { text: "وين", start: 3.1, end: 3.6 },
  ];
  const stt = {
    transcribePassive: async () => ({
      text: "yes يا جارفس وين",
      words,
      provider: "elevenlabs" as const,
      latencyMs: 1,
    }),
  };
  const ctrl = VoiceSessionController.createForTest({
    stt,
    agy: { sendTurn },
    speakerAccessLookup: (id) => id === "1",
  });
  for (const endSec of [1, 2.6])
    await ctrl.handlePassiveFlush(tempWav(tone), "", [
      { ...guest, endSec },
      { ...auth, startSec: 2, endSec: 4 },
    ]);
  expect(sendTurn.mock.calls.map(([t]) => t.type)).toEqual(["COMMAND", "TRANSCRIPT_CHUNK"]);
});

it("offers one exact pending action for two minutes and limits approval to the owner", async () => {
  vi.useFakeTimers();
  const target = "1587105679368396860";
  const args = { channel_id: target, content: "hello" };
  const pendingApproval = { tool: "discord_send_message", target, summary: "Post hello", args };
  const sendTurn = vi.fn(async (_t: Turn) => ({
    kind: "approval_needed" as const,
    pendingApproval,
    replyInChat: "Approve?",
  }));
  const stt = {
    transcribePassive: async () => ({
      text: "hey jarvis post hello",
      provider: "groq" as const,
      latencyMs: 1,
    }),
  };
  const ctrl = VoiceSessionController.createForTest({
    stt,
    agy: { sendTurn },
    speakerAccessLookup: () => true,
    ownerUserId: "owner",
    allowedDiscordChannels: [target],
  });
  await ctrl.handlePassiveFlush(tempWav(tone), "", [auth]);
  await ctrl.approvePendingAction("guest");
  expect(sendTurn).toHaveBeenCalledTimes(1);
  await ctrl.approvePendingAction("owner");
  expect(sendTurn.mock.calls[1][0]).toMatchObject({
    isOwner: false,
    approvedActionToken: { tool: pendingApproval.tool, target, args },
  });
  await ctrl.approvePendingAction("owner");
  expect(sendTurn).toHaveBeenCalledTimes(2);
  await ctrl.handlePassiveFlush(tempWav(tone), "", [auth]);
  await vi.advanceTimersByTimeAsync(120001);
  await ctrl.approvePendingAction("owner");
  expect(sendTurn).toHaveBeenCalledTimes(3);
});

it("removes audio on failure, drains outstanding work and closes only once", async () => {
  const file = tempWav(tone);
  const closeAndCompact = vi.fn(async () => ({ checkOk: true }));
  const ctrl = VoiceSessionController.createForTest({
    closeAndCompact,
    stt: {
      transcribePassive: async () => {
        throw Error("offline");
      },
    },
  });
  await expect(ctrl.handlePassiveFlush(file, "")).rejects.toThrow("offline");
  await Promise.all([ctrl.stop("SIGTERM"), ctrl.stop("disconnect")]);
  expect(fs.existsSync(file)).toBe(false);
  expect(closeAndCompact).toHaveBeenCalledOnce();
});

import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import prism from "prism-media";
import type { VoiceChannel, Client } from "discord.js";
import { joinVoiceChannel, VoiceConnectionStatus } from "@discordjs/voice";
import { WakeWordDetector } from "../../src/audio/wakeword.js";
import { AgyBridge } from "../../src/agy/bridge.js";
import { configureClient } from "../../src/index.js";
import { loadEnvConfig } from "../../src/config/env.js";

vi.mock("@discordjs/voice", async (importActual) => {
  const actual = await importActual<typeof import("@discordjs/voice")>();
  return { ...actual, joinVoiceChannel: vi.fn(), entersState: vi.fn(async () => {}) };
});

it("decodes a real Opus packet, flushes it on disconnect and cleans up without live services", async () => {
  const cfg = loadEnvConfig({ DISCORD_VOICE_TOKEN: "fake", DISCORD_CLIENT_ID: "123" });
  const guildId = cfg.discordGuildId;
  const speaking = Object.assign(new EventEmitter(), { users: new Map() });
  const opus = new PassThrough({ objectMode: true });
  const connection = Object.assign(new EventEmitter(), {
    receiver: { speaking, subscribe: () => opus },
    destroy: vi.fn(),
    state: { status: VoiceConnectionStatus.Ready },
  });
  vi.mocked(joinVoiceChannel).mockReturnValue(connection as unknown as ReturnType<typeof joinVoiceChannel>);
  vi.spyOn(WakeWordDetector.prototype, "start").mockResolvedValue({ available: false });
  const startSession = vi.spyOn(AgyBridge.prototype, "startSession").mockResolvedValue();
  const closeAndCompact = vi.fn(async () => ({ checkOk: true }));
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  let file = "";
  const stt = {
    transcribePassive: vi.fn(async (f: string) => {
      file = f;
      expect(fs.statSync(f).size).toBeGreaterThan(44);
      return { provider: "groq" as const, latencyMs: 1, text: "hello" };
    }),
  };
  const ctrl = new VoiceSessionController(cfg, { stt, closeAndCompact, agy: { sendTurn } });
  try {
    await ctrl.start(
      {
        guildId,
        id: "123",
        guild: {
          members: { cache: new Map() },
          channels: {
            cache: new Map([
              ["2", { id: "2", parentId: "1", isThread: () => true }],
              ["3", { id: "3", parentId: "4", isThread: () => true }],
              ["5", { id: "5", parentId: "1", isThread: () => false }],
            ]),
          },
        },
      } as unknown as VoiceChannel,
      { slug: "waybill", repoPath: "/tmp", domain: "university", kbFiles: [], allowedDiscordChannels: ["1"] },
    );
    expect(startSession.mock.calls[0][0].allowedDiscordChannels).toEqual(["1", "123", "2"]);
    expect(joinVoiceChannel).toHaveBeenCalledWith(
      expect.objectContaining({ selfDeaf: false, daveEncryption: true }),
    );
    const encoder = new prism.opus.Encoder({ rate: 48000, channels: 2, frameSize: 960 });
    const packet = once(encoder, "data");
    const pcm = Buffer.alloc(3840);
    for (let i = 0; i < 1920; i++) pcm.writeInt16LE(Math.round(10000 * Math.sin(i / 32)), i * 2);
    encoder.end(pcm);
    speaking.emit("start", "1");
    opus.write((await packet)[0]);
    speaking.emit("end", "1");
    connection.emit(VoiceConnectionStatus.Disconnected);
    await ctrl.stop();
    expect(sendTurn).toHaveBeenCalledOnce();
    expect(stt.transcribePassive).toHaveBeenCalledOnce();
    expect(fs.existsSync(file)).toBe(false);
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(closeAndCompact).toHaveBeenCalledOnce();
  } finally {
    opus.end();
    await ctrl.stop();
    vi.restoreAllMocks();
  }
});

it("rejects slash commands from a guest without connecting or starting any service", async () => {
  const cfg = loadEnvConfig({ DISCORD_VOICE_TOKEN: "fake", DISCORD_CLIENT_ID: "123" });
  const client = new EventEmitter();
  const stop = configureClient(client as unknown as Client, cfg, { projects: {} });
  const reply = vi.fn();
  client.emit("interactionCreate", {
    isChatInputCommand: () => true,
    inCachedGuild: () => true,
    guildId: cfg.discordGuildId,
    member: { roles: { cache: new Map() } },
    user: { id: "guest" },
    commandName: "join",
    reply,
  });
  expect(reply).toHaveBeenCalledWith(
    expect.objectContaining({ content: expect.stringMatching(/Jarvis Access/) }),
  );
  await stop();
});

it("aborts a command if access is revoked before completion", async () => {
  vi.useFakeTimers();
  let allowed = true;
  const abort = vi.fn(),
    end = vi.fn();
  const ctrl = VoiceSessionController.createForTest({
    openCommandStream: () => ({ writePcm: vi.fn(), abort, end }),
    speakerAccessLookup: () => allowed,
  });
  await ctrl.handleWakeTrigger("1");
  allowed = false;
  await vi.advanceTimersByTimeAsync(2201);
  expect(abort).toHaveBeenCalledOnce();
  expect(end).not.toHaveBeenCalled();
  await ctrl.stop();
});

it("keeps the single session reserved until compaction finishes", async () => {
  let resolve!: (x: { checkOk: boolean }) => void;
  const promise = new Promise<{ checkOk: boolean }>((done) => {
    resolve = done;
  });
  const closeAndCompact = vi.fn(() => promise);
  const ctrl = VoiceSessionController.createForTest({ closeAndCompact });
  const stopped = ctrl.stop();
  await vi.waitFor(() => expect(closeAndCompact).toHaveBeenCalled());
  try {
    expect(ctrl.getStatus().active).toBe(true);
  } finally {
    resolve({ checkOk: true });
    await stopped;
  }
  expect(ctrl.getStatus().active).toBe(false);
});

it("does not replay a fast command through the transcript fallback after a detector failure", async () => {
  vi.useFakeTimers();
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  const postChat = vi.fn(async () => {});
  const result = { provider: "groq" as const, text: "hey jarvis show scope", latencyMs: 1 };
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: () => true,
    postChat,
    openCommandStream: () => ({ writePcm: vi.fn(), abort: vi.fn(), end: async () => result }),
    stt: { transcribePassive: async () => result },
    agy: { sendTurn },
  });
  await ctrl.handleWakeTrigger("1");
  await vi.advanceTimersByTimeAsync(2201);
  await ctrl.handlePassiveFlush(tempWav(tone), "", [auth]);
  expect(postChat).toHaveBeenCalledOnce();
  expect(sendTurn.mock.calls.filter(([t]) => t.type === "COMMAND")).toHaveLength(1);
  await ctrl.stop();
});

it("trims pre-roll to ~40ms so prior wake-word audio does not leak and cuts at 1300ms after speech", async () => {
  vi.useFakeTimers();
  const writePcm = vi.fn();
  const end = vi.fn(async () => ({
    provider: "voxtype-parakeet" as const,
    text: "can you hear me",
    latencyMs: 50,
  }));
  const sendTurn = vi.fn(async (_t: Turn) => answer);
  const postChat = vi.fn(async () => {});
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: (id) => id === "1",
    postChat,
    openCommandStream: () => ({ writePcm, end, abort: vi.fn() }),
    agy: { sendTurn },
  });
  // Push 200ms of older audio (e.g. tail of "Jarvis")
  for (let i = 0; i < 10; i++) ctrl.ingestPcm(auth, tone);
  await ctrl.handleWakeTrigger("1");
  const preRollBytes = writePcm.mock.calls[0][0].length;
  expect(preRollBytes).toBeLessThanOrEqual(40 * 32); // <= 40ms at 16kHz s16le (32 bytes/ms)

  // Speak command frame, then feed quiet background hiss (amp 200, below RMS threshold)
  ctrl.ingestPcm(auth, tone);
  const hiss = Buffer.alloc(640);
  for (let i = 0; i < hiss.length; i += 2) hiss.writeInt16LE(i % 4 === 0 ? 200 : -200, i);
  await vi.advanceTimersByTimeAsync(700);
  ctrl.ingestPcm(auth, hiss);
  await vi.advanceTimersByTimeAsync(650); // total 1350ms since speech -> must have cut already
  expect(end).toHaveBeenCalledOnce();
  await ctrl.stop();
});

it("does not arm follow-up listening after a wake-word reply (wake word required for every command)", async () => {
  vi.useFakeTimers();
  const openCommandStream = vi.fn(() => ({
    writePcm: vi.fn(),
    end: vi.fn(async () => ({ provider: "voxtype-parakeet" as const, text: "check status", latencyMs: 50 })),
    abort: vi.fn(),
  }));
  const sendTurn = vi.fn(async () => ({ kind: "answer" as const, replyInChat: "Status OK.", keepListening: true }));
  const postChat = vi.fn(async () => {});
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: (id) => id === "1",
    openCommandStream,
    agy: { sendTurn },
    postChat,
  });

  // Turn 1: wake-word initiated
  await ctrl.handleWakeTrigger("1");
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(openCommandStream).toHaveBeenCalledTimes(1);
  expect(sendTurn).toHaveBeenCalledTimes(1);
  expect(postChat).toHaveBeenCalledTimes(1);

  // Speaking immediately after reply without wake word MUST NOT trigger follow-up capture
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(openCommandStream).toHaveBeenCalledTimes(1);
  expect(sendTurn).toHaveBeenCalledTimes(1);
  await ctrl.stop();
});

it("captures fast local Parakeet steering while agy is still thinking mid-turn", async () => {
  vi.useFakeTimers();
  let callNum = 0;
  const openCommandStream = vi.fn(() => ({
    writePcm: vi.fn(),
    end: vi.fn(async () => ({
      provider: "voxtype-parakeet" as const,
      text: ++callNum === 1 ? "find that correspondence number" : "it starts with 38",
      latencyMs: 60,
    })),
    abort: vi.fn(),
  }));
  let finishTurn1!: (d: { kind: "answer"; replyInChat: string; keepListening: boolean }) => void;
  const sendTurn = vi.fn(
    () =>
      new Promise<{ kind: "answer"; replyInChat: string; keepListening: boolean }>((resolve) => {
        finishTurn1 = resolve;
      }),
  );
  const steer = vi.fn();
  const postChat = vi.fn(async () => {});
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: (id) => id === "1",
    openCommandStream,
    agy: { sendTurn, steer, drainUnconsumedSteering: () => [] },
    postChat,
  });

  // Initial wake command starts thinking (pending promise)
  await ctrl.handleWakeTrigger("1");
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(sendTurn).toHaveBeenCalledTimes(1);

  // Speaker speaks AGAIN while agy is STILL thinking -> captured & steered immediately
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(openCommandStream).toHaveBeenCalledTimes(2);
  expect(steer).toHaveBeenCalledWith("it starts with 38");

  finishTurn1({ kind: "answer", replyInChat: "Found 3821.", keepListening: false });
  await Promise.resolve();
  await ctrl.stop();
});

it("strips bracketed emotion tags from channel text and toggles voice output via setVoiceEnabled", async () => {
  const posted: string[] = [];
  const ctrl = VoiceSessionController.createForTest({
    postChat: async (t) => {
      posted.push(t);
    },
    stt: {
      transcribePassive: async () => ({ text: "hey", provider: "elevenlabs" as const, latencyMs: 10 }),
    },
    agy: {
      sendTurn: async () => ({
        kind: "answer" as const,
        replyInChat: "[sighs] Okay fine, [giggles] I found it!",
        spokenReply: "[sighs] Okay fine... [giggles] I found it!",
      }),
    },
  });
  await ctrl.handlePassiveFlush(tempWav(tone), "", [auth]);
  expect(posted[0]).toBe("Okay fine, I found it!");
  expect(await ctrl.setVoiceEnabled(false)).toBe(false);
  expect(ctrl.getStatus().voiceEnabled).toBe(false);
  expect(await ctrl.setVoiceEnabled(true)).toBe(true);
  expect(ctrl.getStatus().voiceEnabled).toBe(true);
  expect(ctrl.getStatus().voicePreset).toBe("gigi");
  expect(ctrl.setVoicePreset()).toBe("gigachad");
  expect(ctrl.setVoicePreset()).toBe("jarvis");
  expect(ctrl.setVoicePreset()).toBe("arabic");
  expect(ctrl.setVoicePreset()).toBe("cowboy");
  expect(ctrl.setVoicePreset()).toBe("diva");
  expect(ctrl.setVoicePreset()).toBe("gigi");
  expect(ctrl.setVoicePreset("cowboy")).toBe("cowboy");
  expect(ctrl.getStatus().voicePreset).toBe("cowboy");
  expect(ctrl.setCommandSttMode("elevenlabs")).toBe("elevenlabs");
  expect(ctrl.getStatus().commandProvider).toBe("elevenlabs");
  expect(ctrl.setCommandSttMode()).toBe("voxtype-parakeet");
  expect(ctrl.getStatus().commandProvider).toBe("voxtype-parakeet");
  await ctrl.stop();
});

it("stops passive chunk transcription in Silly Mode and lets the model toggle Silly <-> Serious mode", async () => {
  vi.useFakeTimers();
  const transcribePassive = vi.fn(async () => ({
    text: "random chatter",
    provider: "elevenlabs" as const,
    latencyMs: 20,
  }));
  const sendTurn = vi
    .fn()
    .mockResolvedValueOnce({
      kind: "answer" as const,
      replyInChat: "Silly mode engaged!",
      modeChange: "silly" as const,
    })
    .mockResolvedValueOnce({
      kind: "answer" as const,
      replyInChat: "Sounds like real WayBill work — switching back to Serious Mode!",
      modeChange: "serious" as const,
    });
  let cmdIdx = 0;
  const openCommandStream = vi.fn(() => ({
    writePcm: vi.fn(),
    end: vi.fn(async () => ({
      provider: "voxtype-parakeet" as const,
      text: ["go silly mode", "how should we structure the MongoDB audit log for WayBill?"][cmdIdx++],
      latencyMs: 40,
    })),
    abort: vi.fn(),
  }));
  const ctrl = VoiceSessionController.createForTest({
    speakerAccessLookup: (id) => id === "1",
    stt: { transcribePassive },
    openCommandStream,
    agy: { sendTurn },
    postChat: vi.fn(async () => {}),
  });

  expect(ctrl.getStatus().seriousMode).toBe(true);

  // Voice request to go silly mode -> model returns modeChange: "silly"
  await ctrl.handleWakeTrigger("1");
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(ctrl.getStatus().seriousMode).toBe(false);
  expect(sendTurn.mock.calls[0][0]).toMatchObject({ seriousMode: true });

  // Passive chunk during Silly Mode MUST NOT call passive STT and MUST delete temp WAV
  const wav = tempWav(tone);
  await ctrl.handlePassiveFlush(wav, "[00:00-00:05] A", [auth]);
  expect(transcribePassive).not.toHaveBeenCalled();
  expect(fs.existsSync(wav)).toBe(false);

  // Serious work question during Silly Mode -> model sees seriousMode:false and returns modeChange:"serious"
  await ctrl.handleWakeTrigger("1");
  ctrl.ingestPcm(auth, tone);
  await vi.advanceTimersByTimeAsync(1350);
  expect(sendTurn.mock.calls[1][0]).toMatchObject({ seriousMode: false });
  expect(ctrl.getStatus().seriousMode).toBe(true);

  // Passive chunk now works again in Serious Mode
  const wav2 = tempWav(tone);
  await ctrl.handlePassiveFlush(wav2, "[00:05-00:10] A", [auth]);
  expect(transcribePassive).toHaveBeenCalledTimes(1);
  await ctrl.stop();
});
