import type { VoiceConnection } from "@discordjs/voice";

export type VoicePresetName = "gigi" | "gigachad" | "jarvis" | "arabic" | "cowboy" | "diva";

export type TtsSpeakResult = {
  spoken: boolean;
  synthMs: number;
  durationMs: number;
};

export interface TtsOutput {
  readonly available: boolean;
  readonly speaking: boolean;
  start(): Promise<{ available: boolean; reason?: string }>;
  attach(connection: VoiceConnection): void;
  speak(text: string, memberNames?: Map<string, string>): Promise<TtsSpeakResult>;
  setVoicePreset?(preset: VoicePresetName): VoicePresetName;
  getVoicePreset?(): VoicePresetName;
  stopSpeaking(): void;
  close(): Promise<void>;
}
