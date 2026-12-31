import { SlashCommandBuilder } from "discord.js";
import type { ProjectsManifest } from "../config/projects.js";

type GuildCommand = {
  name:string; description:string;
  options?:{ name:string; choices?:{name:string; value:string}[] }[];
};
export function buildSlashCommands(manifest:ProjectsManifest):GuildCommand[] {
  const choices = Object.keys(manifest.projects).map(slug => ({name:slug,value:slug}));
  const join = new SlashCommandBuilder().setName("join").setDescription("Invite Jarvis to your voice channel")
    .addStringOption(option => option.setName("project").setDescription("Project for this meeting").addChoices(...choices));
  const voice = new SlashCommandBuilder()
    .setName("jarvis-voice")
    .setDescription("Switch Jarvis voice persona or mute/unmute VC audio")
    .addStringOption(option =>
      option
        .setName("preset")
        .setDescription("Voice persona (omit both options to cycle to the next voice)")
        .addChoices(
          { name: "Gigi (cute & emotive)", value: "gigi" },
          { name: "Giga Chad (deep monotone)", value: "gigachad" },
          { name: "Jarvis (posh British butler)", value: "jarvis" },
          { name: "Arabic (Jordanian baritone)", value: "arabic" },
          { name: "Cowboy (gravelly Texas)", value: "cowboy" },
          { name: "Diva (entitled & annoyed)", value: "diva" },
        ),
    )
    .addBooleanOption(option => option.setName("enabled").setDescription("Turn voice output on or off"));
  const stt = new SlashCommandBuilder().setName("jarvis-stt").setDescription("Switch Hey Jarvis command transcription between local Parakeet and ElevenLabs")
    .addStringOption(option => option.setName("mode").setDescription("STT backend for Hey Jarvis commands (omit to toggle)")
      .addChoices(
        { name: "local (Parakeet EN)", value: "local" },
        { name: "elevenlabs (Scribe v2 Arabic + EN)", value: "elevenlabs" },
      ));
  const mode = new SlashCommandBuilder()
    .setName("jarvis-mode")
    .setDescription("Toggle between Serious Mode (work + transcription) and Silly Mode (chill, no passive STT)")
    .addStringOption(option =>
      option
        .setName("mode")
        .setDescription("Mode to switch to (omit to toggle)")
        .addChoices(
          { name: "Serious (work + passive transcription)", value: "serious" },
          { name: "Silly (chill personality, passive transcription OFF)", value: "silly" },
        ),
    );
  const commands = [
    join,
    new SlashCommandBuilder().setName("leave").setDescription("End the call and save a private session note"),
    new SlashCommandBuilder().setName("jarvis-status").setDescription("Check the current listener session"),
    new SlashCommandBuilder().setName("jarvis-approve").setDescription("Approve the pending Discord action as owner"),
    voice,
    stt,
    mode,
  ];
  return commands.map(command => command.toJSON() as GuildCommand);
}
