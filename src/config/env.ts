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
    commandSttProvider: c.COMMAND_STT_PROVIDER, passiveSttProvider: c.PASSIVE_STT_PROVIDER,
    passiveSttFallback: c.PASSIVE_STT_FALLBACK,
    agyModel: c.AGY_MODEL, agyEffort: c.AGY_EFFORT, agyMaxTurns: c.AGY_MAX_TURNS,
    kbPath: c.KB_PATH, projectsConfig: c.PROJECTS_CONFIG, defaultProjectSlug: c.DEFAULT_PROJECT_SLUG,
  };
}
export type AppConfig = ReturnType<typeof loadEnvConfig>;
