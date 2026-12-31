import fs from "node:fs";
import path from "node:path";
import type { VoiceChannel } from "discord.js";
import {
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type VoiceConnection,
} from "@discordjs/voice";
import prism from "prism-media";
import { pipeline } from "node:stream";
import { loadEnvConfig, type AppConfig, type SttProviderName } from "../config/env.js";
import type { ProjectProfile } from "../config/projects.js";
import { AgyBridge, type JarvisDecision, type Turn } from "../agy/bridge.js";
import { MistakeCooldown } from "../agy/cooldown.js";
import { AudioMixer, formatTimeline, type Speaker, type SpeakerSpan } from "../audio/mixer.js";
import { SoftSilenceTrimmer, type Flush } from "../audio/silence-trimmer.js";
import { WakeWordDetector } from "../audio/wakeword.js";
import { writeTools } from "../guardrails/policy.js";
import { audioPrefix } from "../stt/agy-direct.js";
import { SttRouter } from "../stt/router.js";
import type { StreamingSttSession, SttResult } from "../stt/types.js";
import { ElevenLabsStreamingTts, VOICE_PRESET_ORDER, presetForVoiceId } from "../tts/elevenlabs.js";
import type { TtsOutput, VoicePresetName } from "../tts/types.js";
import { detectArabicWakeCommand, hasJarvisAccess, isOwner } from "./auth.js";

type TestPorts = {
  postChat?: (text: string) => Promise<void>;
  speakerAccessLookup?: (id: string) => boolean;
  stt?: Pick<SttRouter, "transcribePassive">;
  openCommandStream?: () => StreamingSttSession;
  agy?: Pick<AgyBridge, "sendTurn"> & Partial<Pick<AgyBridge, "steer" | "drainUnconsumedSteering">>;
  closeAndCompact?: AgyBridge["closeAndCompact"];
  cooldownMs?: number;
  ownerUserId?: string;
  allowedDiscordChannels?: string[];
};
type CaptureMode = "wake" | "followup" | "steering";
type Capture = {
  id: string;
  stream: StreamingSttSession;
  silence: NodeJS.Timeout;
  cap: NodeJS.Timeout;
  hasSpeech: boolean;
  mode: CaptureMode;
  remainingFollowUps: number;
  triggeredAtMs: number;
  wakeScore?: number;
  captureEndedAtMs?: number;
};
type FollowUp = {
  id: string;
  remainingTurns: number;
  idle: NodeJS.Timeout;
};
type Approval = NonNullable<JarvisDecision["pendingApproval"]> & { expiresAtMs: number };

const SPEECH_RMS_THRESHOLD = 400;
const EMOTION_TAG_RE =
  /\s*\[(?:sighs?|breathes?|giggles?|laughs?|chuckles?|excited|bored|whispers?|gasps?|pauses?|sarcastic|amused|playful|teasing|yawns?|groans?|snickers?|clears throat)\]\s*/gi;

export function stripEmotionTags(text: string): string {
  return text.replace(EMOTION_TAG_RE, " ").replace(/\s+([,.;!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
}

export function frameRms(pcm: Buffer) {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples * 2; i += 2) {
    const s = pcm.readInt16LE(i);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

// Three stereo samples (12 bytes) become one mono sample (2 bytes).
export function downsample(stereo: Buffer) {
  const mono = Buffer.alloc(Math.floor(stereo.length / 12) * 2);
  for (let i = 0; i < mono.length; i += 2) {
    let sum = 0;
    for (let j = 0; j < 12; j += 2) sum += stereo.readInt16LE(i * 6 + j);
    mono.writeInt16LE(Math.round(sum / 6), i);
  }
  return mono;
}

function attribute(result: SttResult, spans: SpeakerSpan[], englishFallback: boolean) {
  let request = detectArabicWakeCommand(result.text);
  if (!request || (!englishFallback && /hey[\s,]+jarvis/i.test(result.text))) return;
  const words = result.words?.filter((w) => w.text.trim());
  let relevant = spans;
  if (words?.length) {
    const index = words.findIndex(
      (w, i) =>
        i + 1 < words.length && !!detectArabicWakeCommand(w.text + " " + words[i + 1].text + " request"),
    );
    if (index < 0 || !words[index + 2]) return;
    const start = words[index].start,
      end = words.at(-1)!.end;
    if (start < 0 || end <= start) return;
    relevant = spans.filter((s) => s.endSec > start && s.startSec < end);
    // Both the wake and the request must come from the same, unambiguous speaker.
    if (!words.slice(index).every((w) => relevant.some((s) => s.startSec < w.end && s.endSec > w.start)))
      return;
    request = words
      .slice(index + 2)
      .map((w) => w.text)
      .join(" ");
  }
  const speaker = relevant[0];
  if (!speaker || relevant.some((s) => s.userId !== speaker.userId || !(s.hasJarvisAccess || s.isOwner)))
    return;
  return { id: speaker.userId, request };
}

export class VoiceSessionController {
  private mixer = new AudioMixer();
  private trimmer = new SoftSilenceTrimmer();
  private wake = new WakeWordDetector();
  private tts?: TtsOutput;
  private voiceEnabled: boolean;
  private voicePreset: VoicePresetName;
  private seriousMode = true;
  private speakQueue = Promise.resolve();
  private router: SttRouter;
  private bridge: AgyBridge;
  private cooldown: MistakeCooldown;
  private channel?: VoiceChannel;
  private connection?: VoiceConnection;
  private project?: ProjectProfile;
  private capture?: Capture;
  private followUp?: FollowUp;
  private inFlightSpeakerId?: string;
  private pending?: Approval;
  private fastRequests = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private started = 0;
  private passiveChunks = 0;
  private commandsHandled = 0;
  private closing?: Promise<void>;
  private jobs = new Set<Promise<unknown>>();
  private files = new Set<string>();
  private subscriptions = new Set<string>();
  private sessionStarted = false;

  constructor(
    private cfg: AppConfig,
    private test?: TestPorts,
  ) {
    this.cooldown = new MistakeCooldown(test?.cooldownMs);
    this.router = SttRouter.fromConfig(cfg);
    this.voiceEnabled = cfg.ttsEnabled;
    this.voicePreset = presetForVoiceId(cfg.elevenLabsVoiceId);
    if (!test) {
      this.tts = new ElevenLabsStreamingTts({
        voiceId: cfg.elevenLabsVoiceId,
        modelId: cfg.elevenLabsTtsModel,
        preset: this.voicePreset,
      });
    }
    this.bridge = new AgyBridge({
      model: cfg.agyModel,
      effort: cfg.agyEffort,
      kbPath: cfg.kbPath,
      maxTurns: cfg.agyMaxTurns,
    });
  }

  static createForTest(ports: TestPorts) {
    const cfg = loadEnvConfig({ DISCORD_VOICE_TOKEN: "mock", DISCORD_CLIENT_ID: "1" });
    const controller = new VoiceSessionController(
      { ...cfg, ownerUserId: ports.ownerUserId ?? cfg.ownerUserId },
      ports,
    );
    controller.started = Date.now();
    controller.sessionStarted = true;
    return controller;
  }

  getStatus() {
    return {
      active: !!this.started,
      project: this.project?.slug,
      uptimeSec: this.started ? Math.floor((Date.now() - this.started) / 1000) : 0,
      passiveChunks: this.passiveChunks,
      commandsHandled: this.commandsHandled,
      passiveProvider: this.cfg.passiveSttProvider,
      commandProvider: this.router.getCommandProviderName(),
      wakeWord: this.wake.available,
      tts: this.tts?.available ?? false,
      voiceEnabled: this.voiceEnabled,
      voicePreset: this.voicePreset,
      seriousMode: this.seriousMode,
    };
  }

  setSeriousMode(serious?: boolean): boolean {
    const next = serious === undefined ? !this.seriousMode : serious;
    if (next === this.seriousMode) return next;
    this.seriousMode = next;
    if (!next) {
      // Drop any half-buffered passive audio so nothing flushes while in Silly Mode.
      this.trimmer = new SoftSilenceTrimmer();
      if (!this.test) console.log("[Jarvis MODE] switched to SILLY mode (passive chunk transcription stopped)");
    } else {
      if (!this.test) console.log("[Jarvis MODE] switched to SERIOUS mode (passive chunk transcription active)");
    }
    return this.seriousMode;
  }

  setVoicePreset(preset?: VoicePresetName): VoicePresetName {
    const idx = VOICE_PRESET_ORDER.indexOf(this.voicePreset);
    const next: VoicePresetName = preset ?? VOICE_PRESET_ORDER[(idx + 1) % VOICE_PRESET_ORDER.length];
    this.voicePreset = next;
    this.tts?.setVoicePreset?.(next);
    return next;
  }

  setCommandSttMode(mode?: "local" | "elevenlabs"): SttProviderName {
    const current = this.router.getCommandProviderName();
    const target: SttProviderName =
      mode === "local"
        ? "voxtype-parakeet"
        : mode === "elevenlabs"
          ? "elevenlabs"
          : current === "elevenlabs"
            ? "voxtype-parakeet"
            : "elevenlabs";
    return this.router.setCommandProvider(target);
  }

  async setVoiceEnabled(enabled?: boolean): Promise<boolean> {
    const next = enabled === undefined ? !this.voiceEnabled : enabled;
    this.voiceEnabled = next;
    if (!next) {
      this.tts?.stopSpeaking();
      return false;
    }
    if (this.tts && !this.tts.available) {
      await this.tts.start();
      if (this.tts.available && this.connection) this.tts.attach(this.connection);
    }
    return this.voiceEnabled && (this.test ? true : Boolean(this.tts?.available));
  }

  private allowed(id: string) {
    if (this.test) return this.test.speakerAccessLookup?.(id) ?? false;
    const m = this.channel?.guild.members.cache.get(id);
    return !!m && !m.user.bot && hasJarvisAccess(id, [...m.roles.cache.keys()], this.cfg);
  }

  private track<T>(job: Promise<T>) {
    this.jobs.add(job);
    job.then(
      () => this.jobs.delete(job),
      () => this.jobs.delete(job),
    );
    return job;
  }

  private background(job: Promise<unknown>) {
    this.track(job).catch(() => console.error("Jarvis could not finish a voice task."));
  }

  async start(channel: VoiceChannel, project: ProjectProfile) {
    if (this.started || this.closing) throw Error("Session already used");
    if (channel.guildId !== this.cfg.discordGuildId) throw Error("Wrong guild");
    this.started = Date.now();
    // Trust Discord's parent relationship, never a parent ID supplied by the model.
    const allowed = new Set([...project.allowedDiscordChannels, channel.id]);
    for (const candidate of channel.guild.channels.cache.values()) {
      if (
        candidate.isThread() &&
        candidate.parentId &&
        project.allowedDiscordChannels.includes(candidate.parentId)
      )
        allowed.add(candidate.id);
    }
    this.project = { ...project, allowedDiscordChannels: [...allowed] };
    this.channel = channel;
    await channel.guild.members.fetch?.().catch(() => {});
    try {
      this.wake.on("trigger", ({ userId, score }) => this.background(this.handleWakeTrigger(userId, score)));
      this.wake.on("unavailable", () => {
        if (!this.closing) console.warn("Using transcript wake detection.");
      });
      await this.wake.start();
      if (this.tts) {
        const ttsStatus = await this.tts.start();
        if (!ttsStatus.available) console.warn("ElevenLabs streaming TTS unavailable; falling back to text-only replies.");
      }
      if (this.closing) return;
      const connection = (this.connection = joinVoiceChannel({
        guildId: channel.guildId,
        channelId: channel.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        daveEncryption: true,
        selfDeaf: false,
        selfMute: false,
      }));
      if (this.tts?.available) this.tts.attach(connection);
      const lost = () => {
        if (!this.closing) this.stop("disconnect").catch(() => console.error("Session shutdown failed."));
      };
      connection.on("error", lost);
      connection.on(VoiceConnectionStatus.Disconnected, lost);
      connection.on(VoiceConnectionStatus.Destroyed, lost);
      await entersState(connection, VoiceConnectionStatus.Ready, 20000);
      if (this.closing) return;
      await this.bridge.startSession(this.project);
      this.sessionStarted = true;
      if (this.closing) {
        await this.bridge.closeAndCompact("Startup interrupted");
        return;
      }
      const speaking = connection.receiver.speaking;
      speaking.on("start", (id) => this.subscribe(connection, id));
      speaking.on("end", (id) => {
        if (this.capture?.id === id && this.capture.hasSpeech) {
          this.resetSilenceTimer(this.capture, this.cfg.commandSpeakingEndMs);
        }
      });
      for (const id of speaking.users.keys()) this.subscribe(connection, id);
      this.timer = setInterval(() => {
        try {
          this.mixFrame();
        } catch {
          lost();
        }
      }, 20);
      await this.post("Jarvis is listening and transcribing for " + project.slug + ". Use /leave to stop.");
    } catch (e) {
      await this.stop("startup failed");
      throw e;
    }
  }

  private subscribe(connection: VoiceConnection, id: string) {
    if (this.closing || this.subscriptions.has(id) || this.channel?.guild.members.cache.get(id)?.user.bot)
      return;
    const opus = connection.receiver.subscribe(id, {
      end: { behavior: EndBehaviorType.AfterInactivity, duration: 1000 },
    });
    const decoder = new prism.opus.Decoder({ frameSize: 960, rate: 48000, channels: 2 });
    this.subscriptions.add(id);
    decoder.on("data", (stereo: Buffer) => {
      if (this.closing) return;
      const m = this.channel?.guild.members.cache.get(id);
      if (m?.user.bot) return;
      this.ingestPcm(
        {
          userId: id,
          speakerName: m?.displayName ?? "Participant",
          hasJarvisAccess: this.allowed(id),
          isOwner: isOwner(id, this.cfg),
        },
        downsample(stereo),
      );
    });
    pipeline(opus, decoder, () => {
      this.subscriptions.delete(id);
    });
  }

  ingestPcm(speaker: Speaker, pcm: Buffer) {
    if (this.closing) return;
    const id = speaker.userId;
    this.mixer.pushSpeakerPcm(id, speaker, pcm, Date.now());
    if (this.capture?.id === id) {
      if (!this.allowed(id)) {
        this.finishCapture(true);
        return;
      }
      this.capture.stream.writePcm(pcm);
      if (frameRms(pcm) > SPEECH_RMS_THRESHOLD) {
        this.capture.hasSpeech = true;
        this.resetSilenceTimer(this.capture, this.cfg.commandSilenceMs);
      }
    } else if (!this.capture && this.inFlightSpeakerId === id) {
      if (this.allowed(id) && frameRms(pcm) > SPEECH_RMS_THRESHOLD) {
        this.startCommandCapture(id, undefined, "steering", this.cfg.followUpMaxTurns, pcm);
      }
    } else if (!this.capture && this.followUp?.id === id) {
      if (!this.allowed(id)) {
        this.clearFollowUp();
        return;
      }
      if (frameRms(pcm) > SPEECH_RMS_THRESHOLD) {
        const remaining = this.followUp.remainingTurns;
        this.clearFollowUp();
        this.startCommandCapture(id, undefined, "followup", remaining, pcm);
      }
    } else if (speaker.hasJarvisAccess && this.allowed(id)) {
      this.wake.feedSpeakerPcm(id, pcm);
    }
  }

  private clearFollowUp() {
    if (!this.followUp) return;
    clearTimeout(this.followUp.idle);
    this.followUp = undefined;
  }

  private armFollowUp(userId: string, remainingTurns: number) {
    this.clearFollowUp();
    if (this.closing || remainingTurns <= 0 || !this.allowed(userId)) return;
    const idleMs = this.cfg.followUpIdleMs;
    this.followUp = {
      id: userId,
      remainingTurns,
      idle: setTimeout(() => {
        this.followUp = undefined;
        if (!this.test) console.log(`[Jarvis FOLLOWUP] idle timeout (${idleMs}ms) — disarmed`);
      }, idleMs),
    };
    if (!this.test) console.log(`[Jarvis FOLLOWUP] armed (${idleMs}ms, remaining=${remainingTurns})`);
  }

  private resetSilenceTimer(active: Capture, ms: number) {
    clearTimeout(active.silence);
    active.silence = setTimeout(() => this.finishCapture(), ms);
  }

  private logMetric(metric: Record<string, unknown>, consoleLine: string) {
    if (this.test) return;
    console.log(consoleLine);
    try {
      const dir = path.resolve("runtime");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        path.join(dir, "metrics.jsonl"),
        JSON.stringify({ ts: new Date().toISOString(), ...metric }) + "\n",
        { mode: 0o600 },
      );
    } catch {
      /* non-fatal metrics write */
    }
  }

  private mixFrame() {
    const now = Date.now();
    const { pcm, speakers } = this.mixer.drainMixedFrame(now);
    if (this.seriousMode) {
      const flush = this.trimmer.push(pcm, now, speakers);
      if (flush) this.flush(flush);
    }
    return speakers.length > 0;
  }

  private flush(chunk: Flush) {
    this.background(this.handlePassiveFlush(chunk.flushWavPath, formatTimeline(chunk.spans), chunk.spans));
  }

  async handleWakeTrigger(userId: string, wakeScore?: number) {
    if (this.closing || this.capture || !this.allowed(userId)) return;
    this.clearFollowUp();
    this.startCommandCapture(userId, wakeScore, "wake", this.cfg.followUpMaxTurns);
  }

  private startCommandCapture(
    userId: string,
    wakeScore: number | undefined,
    mode: CaptureMode,
    remainingFollowUps: number,
    initialFrame?: Buffer,
  ) {
    if (this.closing || this.capture || !this.allowed(userId)) return;
    const stream = this.test ? this.test.openCommandStream?.() : this.router.openCommandStream();
    if (!stream) return;
    this.mixer.setCommandIsolatedSpeaker(userId);
    const now = Date.now();
    const hasInitialSpeech = !!initialFrame;
    this.capture = {
      id: userId,
      stream,
      silence: setTimeout(
        () => this.finishCapture(),
        hasInitialSpeech ? this.cfg.commandSilenceMs : this.cfg.commandInitialSilenceMs,
      ),
      cap: setTimeout(() => this.finishCapture(), 30000),
      hasSpeech: hasInitialSpeech,
      mode,
      remainingFollowUps,
      triggeredAtMs: now,
      wakeScore,
    };
    const preRollMs = mode !== "wake" ? Math.max(this.cfg.commandPrerollMs, 100) : this.cfg.commandPrerollMs;
    if (preRollMs > 0) {
      const preRoll = this.mixer.getSpeakerPreRoll(userId, preRollMs);
      if (preRoll.length > 0) stream.writePcm(preRoll);
      else if (initialFrame) stream.writePcm(initialFrame);
    } else if (initialFrame) {
      stream.writePcm(initialFrame);
    }
  }

  private finishCapture(cancel = false) {
    const active = this.capture;
    if (!active) return;
    clearTimeout(active.cap);
    clearTimeout(active.silence);
    this.capture = undefined;
    this.mixer.setCommandIsolatedSpeaker(null);
    if (cancel || !this.allowed(active.id)) {
      active.stream.abort();
      return;
    }
    active.captureEndedAtMs = Date.now();
    this.background(this.transcribeCommand(active));
  }

  private requestKey(id: string, text: string) {
    return (
      id +
      " " +
      (detectArabicWakeCommand(text) ?? text)
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "")
    );
  }

  private async transcribeCommand(active: Capture) {
    const sttWaitStart = Date.now();
    const result = await active.stream.end();
    const sttAfterSilenceMs = Date.now() - sttWaitStart;
    const file = result.provider === "agy-direct" ? result.text.slice(audioPrefix.length) : undefined;
    try {
      if (this.allowed(active.id) && result.text.trim()) {
        if (!file) {
          for (const [key, until] of this.fastRequests)
            if (until <= Date.now()) this.fastRequests.delete(key);
          this.fastRequests.set(this.requestKey(active.id, result.text), Date.now() + 150000);
        }
        // If captured while agy is mid-turn for this same speaker, inject as live PreInvocation steering!
        if (active.mode === "steering" && !file && this.inFlightSpeakerId === active.id) {
          this.enqueueSteer(result.text);
          this.logMetric(
            {
              lane: "steering",
              sttProvider: result.provider,
              sttAfterSilenceMs,
              transcript: result.text,
            },
            `[Jarvis STEER] stt=${sttAfterSilenceMs}ms (${result.provider}) -> queued mid-turn | "${result.text}"`,
          );
          return;
        }
        const inFollowUp = active.mode !== "wake";
        const meta = await this.command(
          active.id,
          file ? "Transcribe and answer the spoken request." : result.text,
          file,
          inFollowUp,
          active.remainingFollowUps,
        );
        const captureMs = (active.captureEndedAtMs ?? sttWaitStart) - active.triggeredAtMs;
        const totalAfterSilenceMs = Date.now() - (active.captureEndedAtMs ?? sttWaitStart);
        this.logMetric(
          {
            lane: inFollowUp ? "followup" : "command",
            inFollowUp,
            keepListening: meta.keepListening,
            wakeScore: active.wakeScore ?? null,
            captureMs,
            sttProvider: result.provider,
            sttStreamMs: result.latencyMs,
            sttAfterSilenceMs,
            agyMs: meta.agyMs,
            postMs: meta.postMs,
            ttsSynthMs: meta.ttsSynthMs,
            totalAfterSilenceMs,
            kind: meta.kind,
            transcript: file ? "[agy-direct-audio]" : result.text,
          },
          `[Jarvis ${inFollowUp ? "FOLLOWUP" : "CMD"}] capture=${captureMs}ms stt=${sttAfterSilenceMs}ms (${result.provider}) agy=${meta.agyMs}ms post=${meta.postMs}ms tts=${meta.ttsSynthMs}ms total=${totalAfterSilenceMs}ms keep=${meta.keepListening} | "${file ? "[audio]" : result.text}" -> ${meta.kind}`,
        );
      }
    } finally {
      if (file) fs.rmSync(file, { force: true });
    }
  }

  handlePassiveFlush(file: string, timeline: string, spans: SpeakerSpan[] = []) {
    return this.track(this.passive(file, timeline, spans));
  }

  private async passive(file: string, timeline: string, spans: SpeakerSpan[]) {
    this.files.add(file);
    try {
      if (!this.seriousMode) return;
      const stt = this.test ? this.test.stt : this.router;
      if (!stt) return;
      const result = await stt.transcribePassive(file, timeline);
      const direct = result.provider === "agy-direct";
      if (!direct) this.removeFile(file);
      this.passiveChunks++;
      if (!result.text.trim()) return;
      const wake = !direct && attribute(result, spans, !this.wake.available);
      if (wake && this.allowed(wake.id)) {
        const key = this.requestKey(wake.id, wake.request);
        if ((this.fastRequests.get(key) ?? 0) > Date.now()) {
          this.fastRequests.delete(key);
          return;
        }
        await this.command(wake.id, wake.request);
      } else {
        const agyStart = Date.now();
        const d = await this.send({
          type: "TRANSCRIPT_CHUNK",
          content: JSON.stringify({ timeline, text: direct ? "" : result.text }),
          audioPath: direct ? file : undefined,
        });
        const agyMs = Date.now() - agyStart;
        let postMs = 0;
        if (d.interruptAudio) this.tts?.stopSpeaking();
        if (
          (d.kind === "mistake_flag" || d.kind === "answer") &&
          d.replyInChat &&
          this.cooldown.shouldAllow(d.topicKey || d.replyInChat)
        ) {
          const postStart = Date.now();
          await this.post(d.replyInChat);
          postMs = Date.now() - postStart;
          await this.speakReply(d.spokenReply || d.replyInChat, Boolean(d.interruptAudio));
        }
        this.logMetric(
          {
            lane: "passive",
            sttProvider: result.provider,
            sttMs: result.latencyMs,
            agyMs,
            postMs,
            kind: d.kind,
            chars: result.text.length,
          },
          `[Jarvis PASSIVE] stt=${result.latencyMs}ms (${result.provider}) agy=${agyMs}ms post=${postMs}ms chars=${result.text.length} -> ${d.kind}`,
        );
      }
    } finally {
      this.removeFile(file);
    }
  }

  private removeFile(file: string) {
    if (this.files.has(file)) {
      fs.rmSync(file, { force: true });
      this.files.delete(file);
    }
  }

  private discordContext() {
    const ch = this.channel;
    if (!ch) return undefined;
    const members = [...ch.guild.members.cache.values()]
      .filter((m) => !m.user.bot)
      .map((m) => ({ id: m.id, displayName: m.displayName, username: m.user.username }));
    return {
      guildId: ch.guildId,
      voiceChannelId: ch.id,
      voiceChannelName: ch.name,
      members,
    };
  }

  private async send(turn: Turn): Promise<JarvisDecision> {
    const withState = {
      ...turn,
      isSpeakingNow: Boolean(this.tts?.speaking),
      voicePreset: this.voicePreset,
      seriousMode: this.seriousMode,
    };
    const enriched = this.channel ? { ...withState, discordContext: this.discordContext() } : withState;
    if (this.test) return this.test.agy?.sendTurn(enriched) ?? { kind: "noop", replyInChat: null };
    return this.bridge.sendTurn(enriched);
  }

  private async post(text: string) {
    if (this.closing) return;
    const content = stripEmotionTags(text).split(/\r?\n/).slice(0, 4).join("\n").slice(0, 2000);
    if (!content) return;
    if (this.test) await this.test.postChat?.(content);
    else
      await this.channel?.send({
        content,
        allowedMentions: { parse: ["users", "roles"] },
        flags: ["SuppressEmbeds"],
      });
  }

  private enqueueSteer(text: string) {
    if (this.test) this.test.agy?.steer?.(text);
    else this.bridge.steer(text);
  }

  private drainUnconsumedSteer(): string[] {
    if (this.test) return this.test.agy?.drainUnconsumedSteering?.() ?? [];
    return this.bridge.drainUnconsumedSteering();
  }

  private memberNameMap(): Map<string, string> {
    const names = new Map<string, string>();
    for (const m of this.channel?.guild.members.cache.values() ?? []) {
      names.set(m.id, m.displayName);
    }
    return names;
  }

  private async speakReply(text: string, interrupt = false): Promise<number> {
    if (this.closing || !this.voiceEnabled || !this.tts?.available) return 0;
    if (interrupt) this.tts.stopSpeaking();
    let synthMs = 0;
    const run = async () => {
      if (this.closing || !this.voiceEnabled || !this.tts?.available) return;
      const res = await this.tts.speak(text, this.memberNameMap());
      synthMs = res.synthMs;
    };
    const next = interrupt ? run() : this.speakQueue.then(run, run);
    this.speakQueue = next.then(() => {}, () => {});
    await next;
    return synthMs;
  }

  private async command(
    id: string,
    content: string,
    audioPath?: string,
    inFollowUp = false,
    remainingFollowUps = this.cfg.followUpMaxTurns,
  ): Promise<{ kind: JarvisDecision["kind"]; agyMs: number; postMs: number; ttsSynthMs: number; keepListening: boolean }> {
    this.commandsHandled++;
    const agyStart = Date.now();
    this.inFlightSpeakerId = id;
    let d: JarvisDecision;
    try {
      d = await this.send({
        type: "COMMAND",
        speakerId: id,
        isOwner: isOwner(id, this.cfg),
        inFollowUp,
        content,
        audioPath,
      });
    } finally {
      if (this.inFlightSpeakerId === id) this.inFlightSpeakerId = undefined;
    }
    const agyMs = Date.now() - agyStart;
    let postMs = 0;
    let ttsSynthMs = 0;
    if (d.interruptAudio) this.tts?.stopSpeaking();
    if (d.modeChange === "silly") this.setSeriousMode(false);
    else if (d.modeChange === "serious") this.setSeriousMode(true);
    if (d.voiceChange) this.setVoicePreset(d.voiceChange);
    const keepListening = false;
    this.clearFollowUp();
    if (d.kind === "approval_needed") {
      const action = d.pendingApproval;
      const channels = this.project?.allowedDiscordChannels ?? this.test?.allowedDiscordChannels ?? [];
      if (
        !action?.target ||
        !channels.includes(action.target) ||
        !writeTools.has(action.tool) ||
        action.args?.channel_id !== action.target
      ) {
        const pStart = Date.now();
        await this.post("I couldn't authorize that action.");
        postMs = Date.now() - pStart;
        this.clearFollowUp();
        return { kind: d.kind, agyMs, postMs, ttsSynthMs, keepListening: false };
      }
      if (this.pending && this.pending.expiresAtMs > Date.now()) {
        this.clearFollowUp();
        return { kind: d.kind, agyMs, postMs, ttsSynthMs, keepListening: false };
      }
      const preview = JSON.stringify(action.args);
      if (preview.length > 1500) {
        this.clearFollowUp();
        return { kind: d.kind, agyMs, postMs, ttsSynthMs, keepListening: false };
      }
      const pStart = Date.now();
      await this.post(
        "Owner approval needed within two minutes for " +
          action.tool +
          " " +
          preview +
          "\nUse /jarvis-approve.",
      );
      postMs = Date.now() - pStart;
      ttsSynthMs = await this.speakReply("Owner approval needed. Use slash jarvis approve.");
      this.pending = { ...action, expiresAtMs: Date.now() + 120000 };
    } else if (d.kind === "answer" && d.replyInChat) {
      const pStart = Date.now();
      await this.post(d.replyInChat);
      postMs = Date.now() - pStart;
      ttsSynthMs = await this.speakReply(d.spokenReply || d.replyInChat, Boolean(d.interruptAudio));
    }
    const nextRemaining = inFollowUp ? remainingFollowUps - 1 : remainingFollowUps;
    const unconsumed = this.drainUnconsumedSteer();
    if (unconsumed.length > 0 && !this.closing && this.allowed(id) && nextRemaining > 0) {
      this.background(this.command(id, unconsumed.join(" | "), undefined, true, nextRemaining));
    } else if (keepListening && nextRemaining > 0) {
      this.armFollowUp(id, nextRemaining);
    } else {
      this.clearFollowUp();
    }
    return { kind: d.kind, agyMs, postMs, ttsSynthMs, keepListening: keepListening && nextRemaining > 0 };
  }

  async approvePendingAction(actorUserId: string) {
    if (!isOwner(actorUserId, this.cfg)) return "Owner only.";
    const action = this.pending;
    this.pending = undefined;
    if (this.closing || !action || action.expiresAtMs <= Date.now()) return "No current action to approve.";
    const { tool, target, args, expiresAtMs } = action;
    const result = await this.track(
      this.send({
        type: "COMMAND",
        speakerId: actorUserId,
        isOwner: false,
        approvedActionToken: { tool, target, args, expiresAtMs },
        content: "Execute only the exact approved action once.",
      }),
    );
    return result.kind === "answer" && result.replyInChat
      ? result.replyInChat
      : "Execution was not confirmed.";
  }

  stop(reason = "leave") {
    this.closing ??= Promise.resolve()
      .then(() => this.shutdown(reason))
      .finally(() => {
        this.started = 0;
      });
    return this.closing;
  }

  private async shutdown(reason: string) {
    clearInterval(this.timer);
    this.clearFollowUp();
    this.tts?.stopSpeaking();
    this.pending = undefined;
    const connection = this.connection;
    if (connection && connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
    this.finishCapture();
    const stopped = this.wake.stop();
    const ttsClosed = this.tts?.close() ?? Promise.resolve();
    try {
      while (this.mixFrame()) {
        /* drain packets already decoded */
      }
      if (this.seriousMode) {
        let chunk;
        while ((chunk = this.trimmer.forceFlush())) this.flush(chunk);
      }
    } finally {
      this.mixer = new AudioMixer();
      this.trimmer = new SoftSilenceTrimmer();
      await stopped;
      await ttsClosed;
      await Promise.allSettled([...this.jobs]);
      for (const file of this.files) this.removeFile(file);
      if (this.sessionStarted) {
        this.sessionStarted = false;
        const summary = "Summarize this meeting only, including partial findings. End reason: " + reason;
        const result = await (this.test
          ? this.test.closeAndCompact?.(summary)
          : this.bridge.closeAndCompact(summary));
        if (result && !result.checkOk) console.warn("Private note or KB check needs attention.");
      }
    }
  }
}
