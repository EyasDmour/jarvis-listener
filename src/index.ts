import { pathToFileURL } from "node:url";
import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type ChatInputCommandInteraction,
} from "discord.js";
import { config } from "dotenv";
import { loadEnvConfig, type AppConfig } from "./config/env.js";
import { getProjectProfile, loadProjectsManifest, type ProjectsManifest } from "./config/projects.js";
import { hasJarvisAccess, isOwner } from "./discord/auth.js";
import { VoiceSessionController } from "./discord/voice-session.js";

export function configureClient(client: Client, cfg: AppConfig, manifest: ProjectsManifest) {
  let session: VoiceSessionController | undefined;
  let channelId: string | undefined;
  let shuttingDown = false;
  const stop = async (reason: string) => {
    const current = session;
    try {
      await current?.stop(reason);
    } finally {
      if (current === session) {
        session = undefined;
        channelId = undefined;
      }
    }
  };

  async function command(i: ChatInputCommandInteraction) {
    if (!i.inCachedGuild() || i.guildId !== cfg.discordGuildId || shuttingDown) return;
    const id = i.user.id;
    if (!hasJarvisAccess(id, [...i.member.roles.cache.keys()], cfg)) {
      await i.reply({ content: "Jarvis Access is required.", flags: MessageFlags.Ephemeral });
      return;
    }
    if (i.commandName === "jarvis-approve" && !isOwner(id, cfg)) {
      await i.reply({ content: "Owner only.", flags: MessageFlags.Ephemeral });
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (shuttingDown) return;
    if (i.commandName === "join") {
      if (session?.getStatus().active) return i.editReply("Jarvis is already in a session.");
      const channel = i.member.voice.channel;
      if (channel?.type !== ChannelType.GuildVoice) return i.editReply("Join a voice channel first.");
      const slug = i.options.getString("project") ?? cfg.defaultProjectSlug;
      const profile = getProjectProfile(manifest, slug);
      const current = (session = new VoiceSessionController(cfg));
      channelId = channel.id;
      await current.start(channel, profile);
      return i.editReply(
        current.getStatus().active ? "Listening in " + channel.name + " for " + slug + "." : "Session ended.",
      );
    }
    if (!session?.getStatus().active) return i.editReply("Jarvis is idle.");
    switch (i.commandName) {
      case "leave":
        await stop("leave");
        return i.editReply("Left the voice channel. Meeting notes are private.");
      case "jarvis-status": {
        const s = session.getStatus();
        return i.editReply(
          [
            s.project,
            s.uptimeSec + "s",
            s.passiveChunks + " chunks via " + s.passiveProvider,
            s.commandsHandled + " commands via " + s.commandProvider,
            s.wakeWord ? "Local wake enabled" : "Transcript wake only",
            s.voiceEnabled && s.tts ? "Voice ON" : "Voice OFF",
          ].join(" · "),
        );
      }
      case "jarvis-voice": {
        const arg = i.options.getBoolean("enabled") ?? undefined;
        const on = await session.setVoiceEnabled(arg);
        return i.editReply(on ? "Jarvis voice output enabled." : "Jarvis voice output muted (text replies still active).");
      }
      case "jarvis-stt": {
        const arg = (i.options.getString("mode") as "local" | "elevenlabs" | null) ?? undefined;
        const provider = session.setCommandSttMode(arg);
        return i.editReply(
          provider === "elevenlabs"
            ? "Hey Jarvis commands switched to **ElevenLabs Scribe v2** (Arabic + English + any language)."
            : "Hey Jarvis commands switched to **local Parakeet** (English, $0).",
        );
      }
      case "jarvis-approve":
        return i.editReply({
          content: await session.approvePendingAction(id),
          allowedMentions: { parse: [] },
        });
    }
  }

  client.on(Events.InteractionCreate, (i) => {
    if (!i.isChatInputCommand()) return;
    command(i).catch(async () => {
      console.error("Jarvis command failed.");
      if (i.deferred)
        await i.editReply("Could not complete that command. Check local setup.").catch(() => {});
    });
  });
  client.on(Events.VoiceStateUpdate, (before, after) => {
    if (
      after.id === client.user?.id &&
      channelId &&
      before.channelId === channelId &&
      after.channelId !== channelId
    )
      stop("voice channel changed").catch(() => console.error("Could not finalize the session."));
  });
  return async () => {
    shuttingDown = true;
    await stop("shutdown");
  };
}

async function main() {
  config({ quiet: true });
  const cfg = loadEnvConfig();
  const manifest = loadProjectsManifest(cfg.projectsConfig);
  getProjectProfile(manifest, cfg.defaultProjectSlug);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMembers],
  });
  const stop = configureClient(client, cfg, manifest);
  client.once(Events.ClientReady, () => console.log("Jarvis ready. Waiting for /join."));
  client.on(Events.Error, () => console.error("Discord client error."));
  const shutdown = () =>
    stop()
      .catch(() => {
        process.exitCode = 1;
      })
      .finally(() => client.destroy());
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await client.login(cfg.discordVoiceToken);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error("Jarvis startup failed. Check configuration and gateway intents.");
    process.exitCode = 1;
  });
