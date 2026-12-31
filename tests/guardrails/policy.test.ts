// tests/guardrails/policy.test.ts
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateToolCall, type SessionPolicy } from "../../src/guardrails/policy.js";

const basePolicy = (tmp: string): SessionPolicy => ({
  activeProject: "waybill",
  kbFiles: [path.join(tmp, "kb/projects/waybill.md")],
  kbInboxDir: path.join(tmp, "kb/inbox"),
  kbCheckScript: path.join(tmp, "kb/scripts/kb.sh"),
  repoPath: path.join(tmp, "WayBill"),
  allowedDiscordChannels: ["1587105679368396860"],
  turnSpeakerId: "1089621752218390678",
  isOwnerTurn: false,
  phase: "live",
  approvedActionToken: null,
});

describe("PreToolUse policy evaluator", () => {
  it("allows reading allowlisted KB file and repo source, denies .env and traversal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-pol-"));
    fs.mkdirSync(path.join(tmp, "kb/projects"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "kb/runbooks"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "WayBill"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "kb/projects/waybill.md"), "# ok");
    fs.writeFileSync(path.join(tmp, "kb/runbooks/gpu.md"), "# private");
    fs.writeFileSync(path.join(tmp, "WayBill/README.md"), "# readme");
    const p = basePolicy(tmp);

    expect(evaluateToolCall({ name: "read_file", args: { Path: path.join(tmp, "kb/projects/waybill.md") } }, p).decision).toBe("allow");
    expect(evaluateToolCall({ name: "read_file", args: { Path: path.join(tmp, "WayBill/README.md") } }, p).decision).toBe("allow");
    expect(evaluateToolCall({ name: "read_file", args: { Path: path.join(tmp, "kb/projects/../runbooks/gpu.md") } }, p).decision).toBe("deny");
    expect(evaluateToolCall({ name: "read_file", args: { Path: path.join(tmp, "WayBill/.env") } }, p).decision).toBe("deny");
  });

  it("blocks symlink escape inside kb/inbox during closing phase", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-sym-"));
    fs.mkdirSync(path.join(tmp, "kb/inbox"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "outside"), { recursive: true });
    fs.symlinkSync(path.join(tmp, "outside"), path.join(tmp, "kb/inbox/escape"));
    const p = { ...basePolicy(tmp), phase: "closing" as const };

    expect(evaluateToolCall({ name: "write_file", args: { Path: path.join(tmp, "kb/inbox/2026-12-31-waybill-call.md") } }, p).decision).toBe("allow");
    expect(evaluateToolCall({ name: "write_file", args: { Path: path.join(tmp, "kb/inbox/escape/2026-12-31-evil.md") } }, p).decision).toBe("deny");
    expect(evaluateToolCall({ name: "write_file", args: { Path: path.join(tmp, "kb/inbox/2026-12-31-waybill-call.md") } }, { ...p, phase: "live" }).decision).toBe("deny");
  });

  it("enforces Discord read vs owner-only allowlisted writes and blocks destructive MCPs", () => {
    const p = basePolicy("/tmp/x");
    expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_read_messages", Arguments: { channel_id: "1587105679368396860" } } }, p).decision).toBe("allow");
    expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_send_message", Arguments: { channel_id: "1587105679368396860" } } }, p).decision).toBe("deny");
    expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_send_message", Arguments: { channel_id: "1587105679368396860" } } }, { ...p, isOwnerTurn: true }).decision).toBe("allow");
    expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_ban_member", Arguments: {} } }, { ...p, isOwnerTurn: true }).decision).toBe("deny");
    expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "unityMCP", ToolName: "anything", Arguments: {} } }, { ...p, isOwnerTurn: true }).decision).toBe("deny");
  });

  it("only allows kb.sh check during closing phase", () => {
    const p = basePolicy("/tmp/x");
    expect(evaluateToolCall({ name: "run_command", args: { CommandLine: "/tmp/x/kb/scripts/kb.sh check" } }, p).decision).toBe("deny");
    expect(evaluateToolCall({ name: "run_command", args: { CommandLine: "/tmp/x/kb/scripts/kb.sh check" } }, { ...p, phase: "closing" }).decision).toBe("allow");
    expect(evaluateToolCall({ name: "run_command", args: { CommandLine: "/tmp/x/kb/scripts/kb.sh check && rm -rf /" } }, { ...p, phase: "closing" }).decision).toBe("deny");
  });
});

import { spawnSync } from "node:child_process";
import { writeSessionPolicy } from "../../src/guardrails/policy.js";

it("fails closed on aliased secrets, dangling symlinks, overwrites and ambiguous paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-guard-"));
  const p = basePolicy(tmp);
  fs.mkdirSync(p.repoPath);
  fs.mkdirSync(p.kbInboxDir, {recursive:true});
  const file = path.join(p.repoPath, "foo.ts");
  fs.writeFileSync(file, "");
  fs.symlinkSync(file, path.join(p.repoPath, "alias.ts"));
  const note = path.join(p.kbInboxDir, "2026-12-31-note.md");
  fs.symlinkSync(tmp + "/missing", note);
  for (const name of ["alias.ts","../WayBill/foo.ts",".env.local"]) {
    expect(evaluateToolCall({name:"read_file", args:{Path:p.repoPath + "/" + name}}, p).decision).toBe("deny");
  }
  expect(evaluateToolCall({name:"write_file", args:{Path:note}}, {...p,phase:"closing"}).decision).toBe("deny");
  expect(evaluateToolCall({name:"edit_file", args:{Path:file}}, {...p,phase:"closing"}).decision).toBe("deny");
});

it("consumes approval once and rejects mismatched or expired grants", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"jarvis-grant-"));
  const p = basePolicy(tmp);
  const policyPath = path.join(tmp, "policy.json");
  const tool = "discord_send_message";
  const target = p.allowedDiscordChannels[0];
  const toolCall = {name:"call_mcp_tool",args:{ServerName:"discord", ToolName:tool, Arguments:{channel_id:target}}};
  p.approvedActionToken = {tool, target, expiresAtMs:Date.now()+60000};
  expect(evaluateToolCall(toolCall,p,Date.now()+61000).decision).toBe("deny");
  expect(evaluateToolCall({...toolCall,args:{...toolCall.args,ToolName:"discord_pin_message"}},p).decision).toBe("deny");
  writeSessionPolicy(policyPath,p);
  function check() {
    const r = spawnSync(process.execPath, ["runtime-workspace/.agents/pre-tool-guard.mjs"], {
      input:JSON.stringify({toolCall}), encoding:"utf8",env:{JARVIS_POLICY_PATH:policyPath}
    });
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout).decision;
  }
  expect(check()).toBe("allow");
  expect(check()).toBe("deny");
  fs.writeFileSync(policyPath,'{"isOwnerTurn":true}');
  expect(check()).toBe("deny");
});

it("allows reading Discord MCP schemas and expanded Discord lookup/message tools while blocking other MCPs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-mcp-"));
  const discordDir = path.join(tmp, "mcp/discord");
  const elevenDir = path.join(tmp, "mcp/elevenlabs");
  fs.mkdirSync(discordDir, { recursive: true });
  fs.mkdirSync(elevenDir, { recursive: true });
  const okSchema = path.join(discordDir, "discord_list_members.json");
  const otherSchema = path.join(elevenDir, "creative_generate_speech.json");
  fs.writeFileSync(okSchema, "{}");
  fs.writeFileSync(otherSchema, "{}");

  const p: SessionPolicy = {
    ...basePolicy(tmp),
    mcpSchemaDir: discordDir,
    isOwnerTurn: true,
  };
  expect(evaluateToolCall({ name: "read_file", args: { Path: okSchema } }, p).decision).toBe("allow");
  expect(evaluateToolCall({ name: "read_file", args: { Path: otherSchema } }, p).decision).toBe("deny");
  expect(evaluateToolCall({ name: "read_file", args: { Path: path.join(discordDir, "../elevenlabs/creative_generate_speech.json") } }, p).decision).toBe("deny");
  expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_list_members", Arguments: { guild_id: "1567153206453207121" } } }, { ...p, isOwnerTurn: false }).decision).toBe("allow");
  expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_reply_message", Arguments: { channel_id: p.allowedDiscordChannels[0], message_id: "1", content: "hi" } } }, p).decision).toBe("allow");
  expect(evaluateToolCall({ name: "call_mcp_tool", args: { ServerName: "discord", ToolName: "discord_send_dm", Arguments: { user_id: "1", content: "hi" } } }, p).decision).toBe("deny");
});
