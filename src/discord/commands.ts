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
  const commands = [
    join,
    new SlashCommandBuilder().setName("leave").setDescription("End the call and save a private session note"),
    new SlashCommandBuilder().setName("jarvis-status").setDescription("Check the current listener session"),
    new SlashCommandBuilder().setName("jarvis-approve").setDescription("Approve the pending Discord action as owner"),
  ];
  return commands.map(command => command.toJSON() as GuildCommand);
}
