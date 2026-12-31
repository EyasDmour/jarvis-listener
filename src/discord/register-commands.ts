import { REST, Routes } from "discord.js";
import { config } from "dotenv";
import { loadEnvConfig } from "../config/env.js";
import { loadProjectsManifest } from "../config/projects.js";
import { buildSlashCommands } from "./commands.js";

async function register() {
  config({quiet:true});
  const cfg = loadEnvConfig();
  const body = buildSlashCommands(loadProjectsManifest(cfg.projectsConfig));
  const rest = new REST({version:"10"}).setToken(cfg.discordVoiceToken);
  const route = Routes.applicationGuildCommands(cfg.discordClientId,cfg.discordGuildId);
  const result = await rest.put(route,{body});
  if (!Array.isArray(result) || !body.every(c => result.some(r => r.name===c.name && r.guild_id===cfg.discordGuildId)))
    throw Error("Unexpected guild command response");
  console.log("Registered "+body.map(c=>"/"+c.name).join(", ")+" in guild "+cfg.discordGuildId);
}

register().catch(error => {
  const status = typeof error?.status === "number" ? " (HTTP "+error.status+")" : "";
  console.error(error instanceof Error && error.message.startsWith("Invalid configuration fields ")
    ? error.message : "Guild registration failed"+status);
  process.exitCode = 1;
});
