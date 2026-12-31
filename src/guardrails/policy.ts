import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const absolute = z.string().refine(path.isAbsolute);
const policySchema = z.object({
  activeProject: z.string().regex(/^[a-z0-9-]+$/),
  kbFiles: z.array(absolute), kbInboxDir: absolute, kbCheckScript: absolute,
  repoPath: absolute, allowedDiscordChannels: z.array(z.string().regex(/^\d+$/)),
  guildId: z.string().regex(/^\d+$/).optional(),
  mcpSchemaDir: absolute.optional(),
  turnSpeakerId: z.string().min(1).nullable(), isOwnerTurn: z.boolean(),
  phase: z.enum(["live", "closing"]),
  notePath: absolute.optional(), audioPath: absolute.optional(),
  approvedActionToken: z.object({
    tool: z.string(), target: z.string().optional(), expiresAtMs: z.number(),
    args: z.record(z.string(), z.unknown()).optional(),
  }).nullish(),
});
export type SessionPolicy = z.infer<typeof policySchema>;
type ToolCall = { name: string; args?: Record<string, unknown> };
type Verdict = { decision: "allow" | "deny"; reason?: string };
const allow: Verdict = { decision: "allow" };
const deny: Verdict = { decision: "deny", reason: "Outside the active Jarvis policy" };

export function writeSessionPolicy(file: string, policy: SessionPolicy) {
  const data = policySchema.parse(policy);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
  fs.rmSync(file + ".used", { force: true });
}

// A dangling symlink is an existing entry. Never treat it as a new note.
function canonical(file: string): string {
  if (!path.isAbsolute(file) || file.includes("..") || file.includes("\0") ||
      file.split("/").some(s => /^\.env(\.|$)/i.test(s))) throw Error();
  let ancestor = file;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
  const resolved = path.join(fs.realpathSync(ancestor), path.relative(ancestor, file));
  if (resolved !== file) throw Error();
  return resolved;
}

const readTools = new Set([
  "discord_list_guilds", "discord_get_guild_info", "discord_get_server_stats",
  "discord_list_channels", "discord_find_channel_by_name", "discord_list_channel_threads", "discord_get_channel_permissions",
  "discord_list_members", "discord_search_members", "discord_get_member_info",
  "discord_list_roles", "discord_get_role_members",
  "discord_read_messages", "discord_search_messages", "discord_search_guild_messages",
  "discord_fetch_pinned_messages", "discord_get_reactions", "discord_get_message_attachments",
  "discord_list_scheduled_events", "discord_get_scheduled_event", "discord_get_poll_results",
  "discord_get_forum_channels", "discord_list_forum_threads", "discord_get_forum_post",
]);
export const writeTools = new Set([
  "discord_send_message", "discord_reply_message", "discord_send_embed", "discord_send_multiple_embeds",
  "discord_pin_message", "discord_add_reaction", "discord_create_thread", "discord_add_thread_member",
  "discord_create_poll", "discord_forward_message",
]);
const source = /\.(?:md|tsx?|jsx?|mjs|cjs|cs|csproj|sln|py|go|rs|java|kt|dart|cpp|h|css|html|sql|vue|svelte|sh|json|toml|ya?ml)$/i;
const defaultMcpSchemaDir = path.join(os.homedir(), ".gemini/antigravity-cli/mcp/discord");

function writeTargetChannel(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName === "discord_forward_message") {
    return typeof args.target_channel_id === "string" ? args.target_channel_id : undefined;
  }
  if (toolName === "discord_add_thread_member") {
    return typeof args.thread_id === "string" ? args.thread_id : undefined;
  }
  return typeof args.channel_id === "string" ? args.channel_id : undefined;
}

export function evaluateToolCall(call: ToolCall, policy: SessionPolicy, nowMs = Date.now()): Verdict {
  try {
    const p = policySchema.parse(policy);
    const a = call.args ?? {};
    if (call.name === "read_file" && typeof a.Path === "string") {
      const file = canonical(a.Path);
      if (!fs.statSync(file).isFile()) return deny;
      if (p.kbFiles.includes(file) || p.audioPath === file) return allow;
      const schemaDir = p.mcpSchemaDir ?? defaultMcpSchemaDir;
      if (fs.existsSync(schemaDir) && path.dirname(file) === canonical(schemaDir) && /\.(?:json|md)$/i.test(path.basename(file))) {
        return allow;
      }
      const rel = path.relative(canonical(p.repoPath), file);
      if (!rel.split("/").some(s => s.startsWith(".") || /secret|credential|password|private[-_]?key|^id_rsa|^appsettings/i.test(s))
          && source.test(rel)) return allow;
    }
    if (call.name === "write_file" && p.phase === "closing" && typeof a.Path === "string") {
      const file = canonical(a.Path);
      if (path.dirname(file) === canonical(p.kbInboxDir) && (!p.notePath || file === p.notePath)
          && /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/.test(path.basename(file))
          && !fs.lstatSync(file, { throwIfNoEntry: false })) return allow;
    }
    if (call.name === "run_command" && p.phase === "closing" &&
        /^[a-zA-Z0-9_./-]+$/.test(p.kbCheckScript) && canonical(p.kbCheckScript) === p.kbCheckScript &&
        a.CommandLine === p.kbCheckScript + " check" && Object.keys(a).every(k => ["CommandLine","WaitMsBeforeAsync"].includes(k))) return allow;
    if (call.name !== "call_mcp_tool" || a.ServerName !== "discord" || p.phase !== "live" ||
        !p.turnSpeakerId || typeof a.ToolName !== "string") return deny;
    const args = z.record(z.string(), z.unknown()).parse(a.Arguments);
    if (p.guildId && typeof args.guild_id === "string" && args.guild_id !== p.guildId) return deny;
    if (readTools.has(a.ToolName)) return allow;
    const target = writeTargetChannel(a.ToolName, args);
    if (!target || !writeTools.has(a.ToolName) || !p.allowedDiscordChannels.includes(target)) return deny;
    if (a.ToolName === "discord_forward_message" && typeof args.source_channel_id === "string" &&
        !p.allowedDiscordChannels.includes(args.source_channel_id)) return deny;
    const grant = p.approvedActionToken;
    if (p.isOwnerTurn || (grant && grant.tool === a.ToolName && grant.target === target &&
        grant.expiresAtMs > nowMs && (!grant.args || isDeepStrictEqual(args, grant.args)))) return allow;
  } catch { return deny; }
  return deny;
}

export function guardToolCall(file: string, call: ToolCall): Verdict {
  const p = policySchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  const result = evaluateToolCall(call, p);
  if (result.decision === "allow" && (call.name === "write_file" ||
      (call.name === "call_mcp_tool" && !p.isOwnerTurn && writeTools.has(String(call.args?.ToolName))))) {
    // Exclusive creation serializes concurrent hook processes for the same grant.
    fs.writeFileSync(file + ".used", "", { flag: "wx", mode: 0o600 });
  }
  return result;
}
