import path from "node:path";
import { z } from "zod";

const provider = z.enum(["voxtype-parakeet", "elevenlabs", "groq", "gemini", "voxtype-cohere", "agy-direct"]);
export type SttProviderName = z.infer<typeof provider>;
const id = z.string().regex(/^\d+$/);
const envSchema = z.object({
  DISCORD_VOICE_TOKEN: z.string().trim().min(1),
  DISCORD_CLIENT_ID: id,
  DISCORD_GUILD_ID: id.default("1567153206453207121"),
  OWNER_USER_ID: id.default("467419411557515275"),
  JARVIS_ACCESS_ROLE_ID: id.default("1588258254738423839"),
  COMMAND_STT_PROVIDER: provider.default("voxtype-parakeet"),
  COMMAND_PREROLL_MS: z.coerce.number().int().min(0).max(500).default(40),
  COMMAND_INITIAL_SILENCE_MS: z.coerce.number().int().min(300).max(10000).default(2200),
  COMMAND_SILENCE_MS: z.coerce.number().int().min(200).max(5000).default(1300),
  COMMAND_SPEAKING_END_MS: z.coerce.number().int().min(100).max(2000).default(900),
  FOLLOWUP_IDLE_MS: z.coerce.number().int().min(2000).max(60000).default(5000),
  FOLLOWUP_MAX_TURNS: z.coerce.number().int().min(0).max(20).default(6),
  TTS_ENABLED: z.string().default("true").transform(v => !/^(?:false|0|off|no)$/i.test(v.trim())),
  TTS_PROVIDER: z.enum(["elevenlabs", "kokoro", "off"]).default("elevenlabs"),
  ELEVENLABS_VOICE_ID: z.string().min(1).default("n7Wi4g1bhpw4Bs8HK5ph"),
  ELEVENLABS_TTS_MODEL: z.string().min(1).default("eleven_v3"),
  TTS_VOICE: z.string().min(1).default("bm_george"),
  TTS_SPEED: z.coerce.number().min(0.5).max(2.0).default(1.05),
  PASSIVE_STT_PROVIDER: provider.default("elevenlabs"),
  PASSIVE_STT_FALLBACK: z.string().default("groq,voxtype-cohere")
    .transform(s => s.split(",").map(x => x.trim()).filter(Boolean)).pipe(z.array(provider)),
  ELEVENLABS_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  AGY_MODEL: z.string().min(1).default("gemini-helium-low"),
  AGY_EFFORT: z.string().min(1).default("low"),
  AGY_MAX_TURNS: z.coerce.number().int().positive().default(60),
  KB_PATH: z.string().refine(path.isAbsolute).default("/home/eyas/Projects/kb"),
  PROJECTS_CONFIG: z.string().min(1).default("./projects.json"),
  DEFAULT_PROJECT_SLUG: z.string().regex(/^[a-z0-9-]+$/).default("waybill"),
});

export function loadEnvConfig(env: Record<string, string | undefined> = process.env) {
  const result = envSchema.safeParse(env);
  if (!result.success) throw new Error("Invalid configuration fields " +
    result.error.issues.map(i => i.path.join(".")).join(", "));
  const c = result.data;
  return {
    discordVoiceToken: c.DISCORD_VOICE_TOKEN, discordClientId: c.DISCORD_CLIENT_ID,
    discordGuildId: c.DISCORD_GUILD_ID, ownerUserId: c.OWNER_USER_ID,
    jarvisAccessRoleId: c.JARVIS_ACCESS_ROLE_ID,
    commandSttProvider: c.COMMAND_STT_PROVIDER,
    commandPrerollMs: c.COMMAND_PREROLL_MS,
    commandInitialSilenceMs: c.COMMAND_INITIAL_SILENCE_MS,
    commandSilenceMs: c.COMMAND_SILENCE_MS,
    commandSpeakingEndMs: c.COMMAND_SPEAKING_END_MS,
    followUpIdleMs: c.FOLLOWUP_IDLE_MS,
    followUpMaxTurns: c.FOLLOWUP_MAX_TURNS,
    ttsEnabled: c.TTS_ENABLED,
    ttsProvider: c.TTS_PROVIDER,
    elevenLabsVoiceId: c.ELEVENLABS_VOICE_ID,
    elevenLabsTtsModel: c.ELEVENLABS_TTS_MODEL,
    ttsVoice: c.TTS_VOICE,
    ttsSpeed: c.TTS_SPEED,
    passiveSttProvider: c.PASSIVE_STT_PROVIDER,
    passiveSttFallback: c.PASSIVE_STT_FALLBACK,
    agyModel: c.AGY_MODEL, agyEffort: c.AGY_EFFORT, agyMaxTurns: c.AGY_MAX_TURNS,
    kbPath: c.KB_PATH, projectsConfig: c.PROJECTS_CONFIG, defaultProjectSlug: c.DEFAULT_PROJECT_SLUG,
  };
}
export type AppConfig = ReturnType<typeof loadEnvConfig>;
