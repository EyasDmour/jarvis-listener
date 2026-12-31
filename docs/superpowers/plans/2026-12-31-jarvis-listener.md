# Jarvis Listener Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local-first Discord voice copilot ("Jarvis") on Arch Linux / Omarchy that mixes Discord voice into one soft-trimmed stream with free speaker attribution, runs local English `"Hey Jarvis"` STT via `voxtype` (`parakeet-ultra-Q8_0.gguf`) + swappable Arabic/English passive STT (ElevenLabs Scribe default), drives a single pinned headless `agy` session guarded by declarative `Deny` rules and a `PreToolUse` allowlist hook, replies in voice text chat, and writes private session notes to `/home/eyas/Projects/kb/inbox/`.

**Architecture:** A TypeScript Node.js daemon (`discord.js` + `@discordjs/voice` + `@snazzah/davey`) manages voice capture, per-speaker PCM ring buffers, a soft-trimmed mixed stream, and Discord slash commands. Authorized speakers' PCM streams feed a lightweight Python `openWakeWord` (`hey_jarvis`) sidecar that triggers live streaming into `voxtype transcribe --engine parakeet --raw --plain -`, while mixed passive chunks flow through a swappable `SttProvider` (`elevenlabs` default, with `groq`, `gemini`, `voxtype-cohere`, and `agy-direct` fallbacks) into a persistent, pinned headless `agy` (`stream-json`) bridge guarded by `.agents/hooks.json` and session-only `--settings`.

**Tech Stack:** Node.js `v26.15.1` (TypeScript, ESM, `tsx`, `vitest`), `discord.js` v14, `@discordjs/voice`, `@snazzah/davey`, `prism-media` / `@discordjs/opus`, `dotenv`, `zod`, Python `3.14.10` (`openwakeword`, `onnxruntime`, `numpy`), `/usr/bin/voxtype`, `/usr/bin/ffmpeg`, `/usr/bin/agy`.

**Spec:** `/home/eyas/Projects/jarvis-listener/docs/superpowers/specs/2026-12-31-jarvis-listener-design.md`

## Global Constraints

- Runs locally on Arch Linux / Omarchy (`Node v26.15.1`, `Python 3.14.10`, `/usr/bin/ffmpeg`, `/usr/bin/voxtype`, `/usr/bin/agy`).
- Repository root is `/home/eyas/Projects/jarvis-listener/`; `.env`, temp audio (`*.pcm`, `*.wav`, `*.ogg`), and `runtime/` state must remain gitignored and never committed.
- Never open, print, or log secret values from `.env` (`DISCORD_VOICE_TOKEN`, `ELEVENLABS_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`).
- Dedicated Discord bot (`Jarvis`, role `1588257028613345333`) operates in guild `1567153206453207121` (`Meeting Room` `1567153207967223941`, `Chill` `1567153207967223942`); voice access gated by role **`Jarvis Access`** (`1588258254738423839`) and owner **`OWNER_USER_ID`** (`467419411557515275`).
- Fast `"Hey Jarvis"` lane is English-only via local `voxtype transcribe --engine parakeet --raw --plain -`; Arabic wake fallback `"يا جارفس"` runs through the passive Arabic-capable lane.
- Headless `agy` MUST reuse one single pinned `conversationId` stored in `runtime/agy-session.json` (`--conversation <id>`), run `agy conversations compact --yes --delete-backups <id>` on `/leave`, and run `agy conversations clean --yes <oldId>` on rollover so `/resume` never floods.
- Guardrails MUST enforce active-project-only KB reads (`projects.json`), deny live edits/shell/destructive MCPs, unlock only `/home/eyas/Projects/kb/inbox/YYYY-MM-DD-*.md` + `/home/eyas/Projects/kb/scripts/kb.sh check` during `/leave`, and never touch global `~/.gemini/` settings.
- Live replies are text-only in the voice channel's built-in text chat (no TTS playback in v1; include only a `TtsOutput` interface stub).
- Never process or persist real NDA / JHRC operational documents; delete every temp audio file immediately after transcription or on shutdown.

## Review Focus

1. **Overlapping speech & unauthorized speaker isolation:** When an unauthorized guest speaks simultaneously with a `Jarvis Access` member, the per-speaker wake-word and command pipeline must isolate only the authorized speaker's PCM stream and ignore wake triggers from non-role users (pinned in Task 3 & Task 8).
2. **`PreToolUse` hook path traversal & symlink escape:** A tool call attempting `../runbooks/legion-hybrid-gpu-vaapi.md`, `.env`, or a symlink inside `kb/inbox/` pointing elsewhere must canonicalize paths and return `{"decision":"deny"}` (pinned in Task 2).
3. **`voxtype` GPU contention or non-zero exit during `"Hey Jarvis"`:** If desktop push-to-talk holds the GPU and `voxtype transcribe` hangs past 15 s or errors, the command lane must terminate the child process and fall back to the passive STT provider cleanly without freezing the session (pinned in Task 5).
4. **Partial/malformed `agy` NDJSON stdout or sudden child exit:** Chunked/split pipe lines, stray non-JSON text, or unexpected `agy` process exit must not crash the daemon; the bridge must buffer lines safely and auto-respawn on the same pinned `conversationId` (or clean-rollover with `agy conversations clean --yes` on fatal corruption) (pinned in Task 6).
5. **No double-answering, cooldown enforcement & crash-safe temp cleanup:** Active command audio must not trigger a duplicate passive reply; repeated flags on the same topic within 3 minutes must be suppressed; and unexpected voice disconnect or `SIGINT`/`SIGTERM` must remove all temp audio files, flush a partial private session note, and compact the pinned `agy` conversation (pinned in Task 6 & Task 8).

---

## File Structure Map

- `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `projects.json` — project manifest, strict TS/Vitest config, and project allowlist.
- `src/config/env.ts` & `src/config/projects.ts` — Zod-validated environment and `projects.json` allowlist loader.
- `src/guardrails/policy.ts` — runtime `session-policy.json` writer + shared allowlist evaluator.
- `runtime-workspace/jarvis-settings.json`, `runtime-workspace/.agents/hooks.json`, `runtime-workspace/.agents/pre-tool-guard.mjs` — Antigravity declarative `Deny` rules and `PreToolUse` hook script.
- `src/audio/mixer.ts` — per-speaker 16 kHz mono s16le ring buffers, mixed stream builder, and Discord speaking-state timeline tracker.
- `src/audio/silence-trimmer.ts` — soft RMS VAD trimmer (~350 ms pre/post padding, >700 ms dead-air skip, 45 s + 2.5 s pause / 120 s cap chunker) and WAV/OGG temp writer.
- `src/audio/wakeword.ts`, `sidecar/wakeword_sidecar.py`, `sidecar/requirements.txt` — Python `openWakeWord` (`hey_jarvis`) stdio NDJSON sidecar manager with graceful fallback.
- `src/stt/types.ts`, `src/stt/voxtype.ts`, `src/stt/elevenlabs.ts`, `src/stt/groq.ts`, `src/stt/gemini.ts`, `src/stt/agy-direct.ts`, `src/stt/router.ts` — swappable `SttProvider` adapters, fallback chain, and timeout handling.
- `src/agy/cooldown.ts` & `src/agy/bridge.ts` — persistent headless `agy` `stream-json` bridge, single pinned `conversationId` lifecycle (`compact` / `clean`), structured JSON parsing, and 3-minute per-topic cooldown.
- `src/discord/auth.ts`, `src/discord/commands.ts`, `src/discord/register-commands.ts` — role/owner guards and slash commands (`/join`, `/leave`, `/jarvis-status`, `/jarvis-approve`).
- `src/discord/voice-session.ts` — live call coordinator connecting `@discordjs/voice` + `@snazzah/davey`, audio mixer/trimmer, dual-lane STT, `agy` bridge, voice-chat replies, and `/leave` KB capture.
- `src/tts/types.ts` — v2 `TtsOutput` interface stub (no playback implementation in v1).
- `src/index.ts` — daemon entrypoint and clean `SIGINT`/`SIGTERM` shutdown.

---

### Task 1: Project Scaffold, Config Validation & Project Allowlist

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `projects.json`
- Create: `src/config/env.ts`, `src/config/projects.ts`
- Modify: `.gitignore` (ensure `runtime/` is listed)
- Test: `tests/config/config.test.ts`

**Interfaces:**
- Consumes: Node `fs`, `path`, `zod`, `dotenv`.
- Produces:
  - `loadEnvConfig(env?: Record<string, string | undefined>): AppConfig` in `src/config/env.ts`
  - `loadProjectsManifest(filePath: string): ProjectsManifest` & `getProjectProfile(manifest: ProjectsManifest, slug: string): ProjectProfile` in `src/config/projects.ts`
  - Types `AppConfig`, `ProjectProfile`, `ProjectsManifest`, `SttProviderName` (`"voxtype-parakeet" | "elevenlabs" | "groq" | "gemini" | "voxtype-cohere" | "agy-direct"`).

- [ ] **Step 1: Initialize package manifest, TS/Vitest config, `.env.example`, and `projects.json`**

Create `package.json` (ESM `"type": "module"`, Node >=22, scripts `build`, `start`, `register-commands`, `test`), `tsconfig.json` (strict, `NodeNext`), `vitest.config.ts`, `.env.example` (matching Section 6 of the spec with empty secrets), and `projects.json` defining the `waybill` profile:
- `kbFiles`: `["/home/eyas/Projects/kb/projects/waybill.md", "/home/eyas/Projects/kb/decisions/waybill-locked-scope.md"]`
- `repoPath`: `"/home/eyas/Projects/WayBill"`
- `allowedDiscordChannels`: `["1587105679368396860", "1587105672758034522", "1587105676734369893"]`
- `domain`: `"university"`

Append `runtime/` to `.gitignore`. Install dependencies:
`npm install discord.js @discordjs/voice @snazzah/davey prism-media opusscript dotenv zod @elevenlabs/elevenlabs-js`
and dev dependencies:
`npm install -D typescript tsx vitest @types/node`.

- [ ] **Step 2: Write failing tests for env and `projects.json` validation**

```ts
// tests/config/config.test.ts
import { describe, it, expect } from "vitest";
import { loadEnvConfig } from "../../src/config/env.js";
import { loadProjectsManifest, getProjectProfile } from "../../src/config/projects.js";

describe("config loaders", () => {
  it("loads defaults and parses fallback provider list", () => {
    const cfg = loadEnvConfig({
      DISCORD_VOICE_TOKEN: "tok",
      DISCORD_CLIENT_ID: "123",
      DISCORD_GUILD_ID: "1567153206453207121",
      OWNER_USER_ID: "467419411557515275",
      JARVIS_ACCESS_ROLE_ID: "1588258254738423839",
    });
    expect(cfg.commandSttProvider).toBe("voxtype-parakeet");
    expect(cfg.passiveSttProvider).toBe("elevenlabs");
    expect(cfg.passiveSttFallback).toEqual(["groq", "voxtype-cohere"]);
    expect(cfg.agyModel).toBe("gemini-helium-low");
  });

  it("rejects missing required Discord credentials", () => {
    expect(() => loadEnvConfig({})).toThrow(/DISCORD_VOICE_TOKEN/);
  });

  it("rejects unknown project slug in getProjectProfile", () => {
    const manifest = loadProjectsManifest("projects.json");
    expect(getProjectProfile(manifest, "waybill").repoPath).toBe("/home/eyas/Projects/WayBill");
    expect(() => getProjectProfile(manifest, "../runbooks")).toThrow(/Unknown project slug/);
  });
});
```

- [ ] **Step 3: Run test to verify failure**

Run: `npx vitest run tests/config/config.test.ts`
Expected: FAIL with module-not-found for `src/config/env.js` / `src/config/projects.js`.

- [ ] **Step 4: Implement `src/config/env.ts` and `src/config/projects.ts`**

Validate all env fields with `zod` (defaults matching Section 6 of the spec; `PASSIVE_STT_FALLBACK` split on commas into `SttProviderName[]`). Validate `projects.json` with `zod`, enforcing slug regex `/^[a-z0-9-]+$/`, absolute paths in `kbFiles`/`repoPath`, and snowflake strings in `allowedDiscordChannels`.

- [ ] **Step 5: Run tests and verify pass**

Run: `npx vitest run tests/config/config.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add .gitignore package.json package-lock.json tsconfig.json vitest.config.ts .env.example projects.json src/config/ tests/config/
git commit -m "chore: scaffold jarvis-listener project and config loaders"
```

---

### Task 2: Antigravity Two-Layer Guardrails (`--settings` + `PreToolUse` Allowlist Hook)

**Files:**
- Create: `src/guardrails/policy.ts`
- Create: `runtime-workspace/jarvis-settings.json`
- Create: `runtime-workspace/.agents/hooks.json`
- Create: `runtime-workspace/.agents/pre-tool-guard.mjs`
- Test: `tests/guardrails/policy.test.ts`

**Interfaces:**
- Consumes: `ProjectProfile` from `src/config/projects.ts`.
- Produces:
  - `SessionPolicy` type (`{ activeProject: string; kbFiles: string[]; kbInboxDir: string; kbCheckScript: string; repoPath: string; allowedDiscordChannels: string[]; turnSpeakerId: string | null; isOwnerTurn: boolean; phase: "live" | "closing"; approvedActionToken?: { tool: string; target?: string; expiresAtMs: number } | null }`)
  - `writeSessionPolicy(policyPath: string, policy: SessionPolicy): void` in `src/guardrails/policy.ts`
  - `evaluateToolCall(toolCall: { name: string; args?: Record<string, unknown> }, policy: SessionPolicy, nowMs?: number): { decision: "allow" | "deny"; reason?: string }` in `src/guardrails/policy.ts`

- [ ] **Step 1: Write failing tests covering allowlists, phase rules, owner gating, and Review Focus #2 (path traversal & symlink escape)**

```ts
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
    fs.writeFileSync(path.join(tmp, "WayBill/.env"), "SECRET=1");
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
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/guardrails/policy.test.ts`
Expected: FAIL with module-not-found for `src/guardrails/policy.js`.

- [ ] **Step 3: Implement `src/guardrails/policy.ts`, `runtime-workspace/jarvis-settings.json`, `runtime-workspace/.agents/hooks.json`, and `runtime-workspace/.agents/pre-tool-guard.mjs`**

- Canonicalize target paths by walking up to the nearest existing ancestor with `fs.realpathSync` and re-appending remaining segments; reject any filename matching `/^\.env(\.|$)/` or containing `..` after resolution.
- During `phase: "closing"`, allow `write_file` ONLY for direct children of canonical `kbInboxDir` matching `/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/`, and allow `run_command` ONLY for exact string `${policy.kbCheckScript} check` (no shell metacharacters).
- Allow `call_mcp_tool` on `discord` read tools (`discord_read_messages`, `discord_search_messages`, `discord_search_guild_messages`, `discord_fetch_pinned_messages`, `discord_list_channels`, `discord_list_channel_threads`), and allow `discord_send_message`, `discord_pin_message`, `discord_create_thread` ONLY when `channel_id` is in `allowedDiscordChannels` and (`isOwnerTurn` or valid unexpired `approvedActionToken`). Deny all other MCP servers and tools.
- `runtime-workspace/.agents/pre-tool-guard.mjs` reads `PreToolUse` camelCase JSON from `stdin` (`{ toolCall: { name, args } }`), loads `JARVIS_POLICY_PATH` (failing closed with `{"decision":"deny","reason":"..."}` on any missing/invalid policy), runs the same evaluator logic, and prints strict protojson `{"decision":"allow"}` or `{"decision":"deny","reason":"..."}` to `stdout` with exit code `0`.
- `runtime-workspace/.agents/hooks.json` registers `"jarvis-guard"` with `PreToolUse` matcher `"*"` running `node ./pre-tool-guard.mjs`.
- `runtime-workspace/jarvis-settings.json` adds declarative `Deny` rules for `unityMCP`, `elevenlabs` generation tools, and destructive Discord MCP tools (verify exact `settings.json` schema against installed `/usr/bin/agy` during Task 6).

- [ ] **Step 4: Run tests and verify `pre-tool-guard.mjs` CLI behavior**

Run: `npx vitest run tests/guardrails/policy.test.ts && echo '{"toolCall":{"name":"run_command","args":{"CommandLine":"rm -rf /"}}}' | JARVIS_POLICY_PATH=/nonexistent node runtime-workspace/.agents/pre-tool-guard.mjs`
Expected: PASS (4 tests) and `{"decision":"deny",...}` on stdout with exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/guardrails/ runtime-workspace/ tests/guardrails/
git commit -m "feat: add two-layer Antigravity PreToolUse allowlist guardrails"
```

---

### Task 3: Audio Mixer, Per-Speaker Buffers & Soft Silence Trimmer

**Files:**
- Create: `src/audio/mixer.ts`
- Create: `src/audio/silence-trimmer.ts`
- Test: `tests/audio/audio.test.ts`

**Interfaces:**
- Consumes: Node `fs`, `path`, `crypto`, `/usr/bin/ffmpeg` (for optional `.ogg` conversion when needed).
- Produces:
  - `SpeakerSpan` (`{ startSec: number; endSec: number; userId: string; speakerName: string; hasJarvisAccess: boolean; isOwner: boolean }`)
  - `AudioMixer` class in `src/audio/mixer.ts`:
    - `pushSpeakerPcm(userId: string, meta: { speakerName: string; hasJarvisAccess: boolean; isOwner: boolean }, pcm16kMono: Buffer, nowMs: number): void`
    - `getSpeakerPreRoll(userId: string, durationMs: number): Buffer`
    - `drainMixedFrame(nowMs: number): { pcm: Buffer; activeSpeakers: string[] }`
    - `getTimelineHeader(sinceMs: number, untilMs: number): string`
    - `setCommandIsolatedSpeaker(userId: string | null): void` (excludes active command speaker from passive mix so Jarvis never double-answers)
  - `SoftSilenceTrimmer` class in `src/audio/silence-trimmer.ts`:
    - Constructor options: `{ sampleRate?: 16000; rmsThreshold?: number; padMs?: 350; deadAirMs?: 700; minFlushSpeechMs?: 45000; naturalPauseMs?: 2500; maxChunkSpeechMs?: 120000 }`
    - `push(pcm16kMono: Buffer, nowMs: number): { flushWavPath?: string; speechMs: number } | null`
    - `forceFlush(): { flushWavPath: string; speechMs: number } | null`
  - `writeWav16kMono(pcm: Buffer, outPath: string): void`

- [ ] **Step 1: Write failing tests covering mixing/clamping, command speaker isolation (Review Focus #1 & #5), timeline formatting, and soft silence padding**

```ts
// tests/audio/audio.test.ts
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { AudioMixer } from "../../src/audio/mixer.js";
import { SoftSilenceTrimmer } from "../../src/audio/silence-trimmer.js";

function makeTonePcm(ms: number, amp = 8000): Buffer {
  const samples = Math.floor((16000 * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(i % 2 === 0 ? amp : -amp, i * 2);
  return buf;
}

describe("AudioMixer and SoftSilenceTrimmer", () => {
  it("isolates authorized speaker pre-roll from simultaneous unauthorized speaker and excludes command speaker from passive mix", () => {
    const mixer = new AudioMixer();
    mixer.pushSpeakerPcm("auth1", { speakerName: "Eyas", hasJarvisAccess: true, isOwner: true }, makeTonePcm(200, 10000), 1000);
    mixer.pushSpeakerPcm("guest1", { speakerName: "Guest", hasJarvisAccess: false, isOwner: false }, makeTonePcm(200, 5000), 1000);
    expect(mixer.getSpeakerPreRoll("auth1", 200).readInt16LE(0)).toBe(10000);

    mixer.setCommandIsolatedSpeaker("auth1");
    mixer.pushSpeakerPcm("auth1", { speakerName: "Eyas", hasJarvisAccess: true, isOwner: true }, makeTonePcm(100, 12000), 1200);
    const frame = mixer.drainMixedFrame(1300);
    expect(frame.activeSpeakers).not.toContain("Eyas");
  });

  it("retains ~350ms padding around speech, strips >700ms dead air, and flushes valid WAV", () => {
    const trimmer = new SoftSilenceTrimmer({ minFlushSpeechMs: 1000, naturalPauseMs: 800, maxChunkSpeechMs: 5000, padMs: 350, deadAirMs: 700 });
    trimmer.push(Buffer.alloc(32000), 0); // 1s silence
    trimmer.push(makeTonePcm(1200, 6000), 1000); // 1.2s speech
    const res = trimmer.push(Buffer.alloc(32000), 2200); // 1s trailing silence -> natural pause flush
    expect(res?.flushWavPath).toBeTruthy();
    const stat = fs.statSync(res!.flushWavPath!);
    expect(stat.size).toBeGreaterThan(44 + 16000 * 2); // >1s audio + 44B WAV header
    fs.unlinkSync(res!.flushWavPath!);
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/audio/audio.test.ts`
Expected: FAIL with module-not-found.

- [ ] **Step 3: Implement `src/audio/mixer.ts` and `src/audio/silence-trimmer.ts`**

- Keep a 1-second circular PCM ring buffer per `userId` (`getSpeakerPreRoll`), track speaking spans (`startSec`–`endSec`), sum active non-isolated speaker samples with int16 saturation clamping (`[-32768, 32767]`), and format timelines as `[MM:SS-MM:SS] SpeakerName | ...`.
- In `SoftSilenceTrimmer`, compute frame RMS in 20 ms windows, keep a 350 ms pre-speech ring buffer so speech starts never clip, carry 350 ms post-speech tail, drop dead air >700 ms, flush on `naturalPauseMs` once `speechMs >= minFlushSpeechMs` or immediately at `maxChunkSpeechMs`, and write standard 44-byte RIFF/WAVE 16 kHz mono s16le headers in `os.tmpdir()`.

- [ ] **Step 4: Run tests and verify pass**

Run: `npx vitest run tests/audio/audio.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/audio/mixer.ts src/audio/silence-trimmer.ts tests/audio/audio.test.ts
git commit -m "feat: add per-speaker PCM mixer and soft silence trimmer"
```

---

### Task 4: Local Python `openWakeWord` (`hey_jarvis`) Sidecar & Node Bridge

**Files:**
- Create: `sidecar/requirements.txt`
- Create: `sidecar/wakeword_sidecar.py`
- Create: `src/audio/wakeword.ts`
- Test: `tests/audio/wakeword.test.ts`

**Interfaces:**
- Consumes: Python `.venv` (or system Python), `openwakeword`, `onnxruntime`, `numpy`.
- Produces:
  - `WakeWordDetector` class (`EventEmitter`) in `src/audio/wakeword.ts`:
    - `start(): Promise<{ available: boolean; reason?: string }>`
    - `feedSpeakerPcm(userId: string, pcm16kMono: Buffer): void` (only called for `Jarvis Access` speakers)
    - Emits `"trigger"` with `{ userId: string; score: number; timestampMs: number }`
    - `stop(): Promise<void>`

- [ ] **Step 1: Write failing tests for Node sidecar protocol and graceful degradation**

```ts
// tests/audio/wakeword.test.ts
import { describe, it, expect } from "vitest";
import { WakeWordDetector } from "../../src/audio/wakeword.js";

describe("WakeWordDetector", () => {
  it("emits trigger events parsed from sidecar NDJSON stdout", async () => {
    const det = new WakeWordDetector({
      command: process.execPath,
      args: ["-e", `process.stdin.once("data", () => { console.log(JSON.stringify({ event: "trigger", userId: "467419411557515275", score: 0.87 })); });`],
    });
    const status = await det.start();
    expect(status.available).toBe(true);
    const triggered = new Promise<{ userId: string; score: number }>((resolve) => det.once("trigger", resolve));
    det.feedSpeakerPcm("467419411557515275", Buffer.alloc(2560));
    const ev = await triggered;
    expect(ev.userId).toBe("467419411557515275");
    expect(ev.score).toBeGreaterThan(0.5);
    await det.stop();
  });

  it("degrades gracefully when sidecar binary is missing", async () => {
    const det = new WakeWordDetector({ command: "/nonexistent-python-bin", args: [] });
    const status = await det.start();
    expect(status.available).toBe(false);
    expect(() => det.feedSpeakerPcm("u1", Buffer.alloc(320))).not.toThrow();
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/audio/wakeword.test.ts`
Expected: FAIL with module-not-found for `src/audio/wakeword.js`.

- [ ] **Step 3: Implement `sidecar/requirements.txt`, `sidecar/wakeword_sidecar.py`, and `src/audio/wakeword.ts`**

- `sidecar/requirements.txt`: `openwakeword`, `onnxruntime`, `numpy`.
- `sidecar/wakeword_sidecar.py`: loads `hey_jarvis` model (per-`userId` prediction buffer so speakers never bleed state), reads NDJSON `{ "userId": "...", "pcmB64": "..." }` frames on `stdin` (80 ms / 1280-sample chunks), enforces a 3-second per-user trigger refractory period, and prints `{"event":"ready"}` on startup and `{"event":"trigger","userId":"...","score":0.85}` when score >= `0.5` (configurable via `WAKEWORD_THRESHOLD`).
- `src/audio/wakeword.ts`: spawns sidecar (defaulting to `sidecar/.venv/bin/python sidecar/wakeword_sidecar.py`), buffers line-delimited stdout, ignores malformed lines, and marks `available = false` cleanly on spawn error/exit without crashing the bot.

- [ ] **Step 4: Run tests and verify pass**

Run: `npx vitest run tests/audio/wakeword.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add sidecar/ src/audio/wakeword.ts tests/audio/wakeword.test.ts
git commit -m "feat: add local openWakeWord hey_jarvis sidecar and Node bridge"
```

---

### Task 5: Swappable STT Providers (`voxtype`, ElevenLabs Scribe, Groq, Gemini, `agy-direct`) & Router

**Files:**
- Create: `src/stt/types.ts`, `src/stt/voxtype.ts`, `src/stt/elevenlabs.ts`, `src/stt/groq.ts`, `src/stt/gemini.ts`, `src/stt/agy-direct.ts`, `src/stt/router.ts`
- Test: `tests/stt/stt.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `SttProviderName` from `src/config/env.ts`; `@elevenlabs/elevenlabs-js` (or native `fetch` multipart upload to `https://api.elevenlabs.io/v1/speech-to-text`); `/usr/bin/voxtype`.
- Produces:
  - `SttResult` (`{ text: string; provider: SttProviderName; latencyMs: number }`)
  - `SttProvider` (`{ name: SttProviderName; transcribeFile(wavPath: string, opts?: { timeline?: string; languageHint?: string }): Promise<SttResult>; openPcmStream?(opts?: { timeoutMs?: number }): StreamingSttSession }`)
  - `StreamingSttSession` (`{ writePcm(chunk: Buffer): void; end(): Promise<SttResult>; abort(): void }`)
  - `SttRouter` in `src/stt/router.ts`:
    - `openCommandStream(): StreamingSttSession` (uses `voxtype-parakeet`, 15 s timeout, falls back to `transcribePassive` if `voxtype` times out or exits non-zero — Review Focus #3)
    - `transcribePassive(wavPath: string, timeline: string): Promise<SttResult>` (tries `passiveSttProvider` then `passiveSttFallback` in order on `429`/5xx/network failure)

- [ ] **Step 1: Write failing tests covering streaming `voxtype` stdin, GPU contention timeout fallback (Review Focus #3), and passive fallback chain**

```ts
// tests/stt/stt.test.ts
import { describe, it, expect, vi } from "vitest";
import { VoxtypeProvider } from "../../src/stt/voxtype.js";
import { SttRouter } from "../../src/stt/router.js";
import type { SttProvider } from "../../src/stt/types.js";

describe("STT providers and router", () => {
  it("streams PCM to voxtype stdin and returns plain stdout", async () => {
    const provider = new VoxtypeProvider("voxtype-parakeet", "parakeet", {
      binary: process.execPath,
      extraArgs: ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("check waybill auth\\n"));`],
    });
    const stream = provider.openPcmStream!({ timeoutMs: 2000 });
    stream.writePcm(Buffer.alloc(3200));
    const res = await stream.end();
    expect(res.text).toBe("check waybill auth");
    expect(res.provider).toBe("voxtype-parakeet");
  });

  it("falls back to passive provider when command voxtype hangs past timeout or exits non-zero", async () => {
    const hangingCmd: SttProvider = new VoxtypeProvider("voxtype-parakeet", "parakeet", {
      binary: process.execPath,
      extraArgs: ["-e", "setTimeout(() => {}, 10000);"],
    });
    const fallbackPassive: SttProvider = {
      name: "elevenlabs",
      transcribeFile: vi.fn(async () => ({ text: "fallback transcript", provider: "elevenlabs", latencyMs: 120 })),
    };
    const router = new SttRouter({
      commandProvider: hangingCmd,
      passiveChain: [fallbackPassive],
      commandTimeoutMs: 150,
    });
    const session = router.openCommandStream();
    session.writePcm(Buffer.alloc(3200));
    const res = await session.end();
    expect(res.text).toBe("fallback transcript");
    expect(fallbackPassive.transcribeFile).toHaveBeenCalledTimes(1);
  });

  it("walks passive fallback chain on 429 rate-limit error", async () => {
    const primary: SttProvider = { name: "elevenlabs", transcribeFile: vi.fn(async () => { throw new Error("HTTP 429"); }) };
    const secondary: SttProvider = { name: "groq", transcribeFile: vi.fn(async () => ({ text: "مرحبا", provider: "groq", latencyMs: 90 })) };
    const router = new SttRouter({ commandProvider: primary, passiveChain: [primary, secondary] });
    const res = await router.transcribePassive("/tmp/fake.wav", "[00:00-00:05] Eyas");
    expect(res.provider).toBe("groq");
    expect(res.text).toBe("مرحبا");
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/stt/stt.test.ts`
Expected: FAIL with module-not-found.

- [ ] **Step 3: Implement all STT provider adapters and `SttRouter`**

- `src/stt/voxtype.ts`: supports `voxtype-parakeet` (`--engine parakeet --raw --plain -`) and `voxtype-cohere` (`--engine cohere --raw --plain -`). `openPcmStream` spawns immediately so `voxtype` loads the GPU model while PCM streams into `stdin`; accumulates a copy of PCM in memory so if `voxtype` times out (`commandTimeoutMs = 15000`) or exits non-zero, `SttRouter` writes a temp WAV, calls `transcribePassive`, and deletes the temp WAV immediately.
- `src/stt/elevenlabs.ts`: posts multipart `file` + `model_id: "scribe_v2"` (and `diarize: "false"` since Discord provides the speaker timeline) to `https://api.elevenlabs.io/v1/speech-to-text` with `xi-api-key` header (loaded strictly from `process.env.ELEVENLABS_API_KEY`; fetch ElevenLabs STT skill reference if available via `npx -y @elevenlabs/cli@latest onboard skills /tmp/elevenlabs-skills` during execution).
- `src/stt/groq.ts`: posts multipart `file` + `model: "whisper-large-v3-turbo"` to `https://api.groq.com/openai/v1/audio/transcriptions` with Bearer `GROQ_API_KEY`.
- `src/stt/gemini.ts`: calls `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent` with inline base64 audio + concise Arabic/English verbatim transcription prompt.
- `src/stt/agy-direct.ts`: returns sentinel payload `{ text: "__AGY_DIRECT_AUDIO__:" + wavPath }` so the `agy` bridge passes the path directly and tracks cumulative bytes for rollover well before 24 MiB.

- [ ] **Step 4: Run tests and verify pass**

Run: `npx vitest run tests/stt/stt.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/stt/ tests/stt/
git commit -m "feat: add dual-lane swappable STT providers and fallback router"
```

---

### Task 6: Persistent Pinned Headless `agy` Bridge & Cooldown Filter

**Files:**
- Create: `src/agy/cooldown.ts`
- Create: `src/agy/bridge.ts`
- Test: `tests/agy/bridge.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `ProjectProfile`, `SessionPolicy`, `writeSessionPolicy` from Task 1–2; `/usr/bin/agy`.
- Produces:
  - `MistakeCooldown` class in `src/agy/cooldown.ts`: `shouldAllow(topicKey: string, nowMs?: number): boolean` (3-minute default window, normalized lowercase slug).
  - `JarvisDecision` (`{ kind: "answer" | "mistake_flag" | "approval_needed" | "noop"; replyInChat: string | null; topicKey?: string | null; kbBullet?: string | null; pendingApproval?: { tool: string; target?: string; summary: string } | null }`)
  - `AgyBridge` class in `src/agy/bridge.ts`:
    - `startSession(project: ProjectProfile): Promise<void>` (loads or creates ONE pinned `conversationId` in `runtime/agy-session.json`; launches `agy -p --conversation <id> --input-format stream-json --output-format stream-json --model <model> --effort <effort> --settings <jarvis-settings.json>` in `runtime-workspace/`)
    - `sendTurn(payload: { type: "COMMAND" | "TRANSCRIPT_CHUNK" | "MEETING_END"; speakerId?: string; isOwner?: boolean; content: string }): Promise<JarvisDecision>`
    - `closeAndCompact(summaryPrompt: string): Promise<{ notePath?: string; checkOk: boolean }>` (flips policy `phase: "closing"`, sends `MEETING_END`, closes stdin, runs `agy conversations compact --yes --delete-backups <pinnedId>`)
    - `rolloverSession(rollingSummary: string): Promise<void>` (spawns fresh conversation, saves new pinned ID, runs `agy conversations clean --yes <oldId>`)

- [ ] **Step 1: Write failing tests covering NDJSON split-line parsing, pinned `conversationId` reuse, crash auto-respawn (Review Focus #4), and 3-minute cooldown (Review Focus #5)**

```ts
// tests/agy/bridge.test.ts
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MistakeCooldown } from "../../src/agy/cooldown.js";
import { AgyBridge, parseDecisionJson } from "../../src/agy/bridge.js";

describe("MistakeCooldown and AgyBridge", () => {
  it("suppresses repeated mistake flags on the same topic within 3 minutes", () => {
    const cd = new MistakeCooldown(180_000);
    expect(cd.shouldAllow("LDAP auth", 1_000)).toBe(true);
    expect(cd.shouldAllow("ldap-auth", 60_000)).toBe(false);
    expect(cd.shouldAllow("docuware-api", 60_000)).toBe(true);
    expect(cd.shouldAllow("ldap-auth", 182_000)).toBe(true);
  });

  it("parses strict JarvisDecision JSON and defaults malformed output safely to noop", () => {
    const ok = parseDecisionJson('{"kind":"mistake_flag","replyInChat":"WayBill excludes LDAP.","topicKey":"ldap","kbBullet":null}');
    expect(ok.kind).toBe("mistake_flag");
    expect(parseDecisionJson("not json at all").kind).toBe("noop");
  });

  it("handles split NDJSON chunks, persists pinned conversationId, and respawns after crash", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-agy-"));
    const sessionFile = path.join(tmp, "agy-session.json");
    const mockScript = `
      const rl = require("readline").createInterface({ input: process.stdin });
      rl.on("line", () => {
        const msg = JSON.stringify({ conversationId: "conv-pin-1", text: JSON.stringify({ kind: "answer", replyInChat: "Ready", kbBullet: null }) });
        process.stdout.write(msg.slice(0, 20));
        setTimeout(() => process.stdout.write(msg.slice(20) + "\\n"), 20);
      });
    `;
    const compactSpy = vi.fn(async () => {});
    const bridge = new AgyBridge({
      agyBinary: process.execPath,
      customArgs: ["-e", mockScript],
      sessionFile,
      policyFile: path.join(tmp, "policy.json"),
      cwd: tmp,
      onCompact: compactSpy,
    });
    await bridge.startSession({
      slug: "waybill",
      domain: "university",
      kbFiles: [],
      repoPath: tmp,
      allowedDiscordChannels: [],
    });
    const r = await bridge.sendTurn({ type: "COMMAND", speakerId: "u1", isOwner: true, content: "status?" });
    expect(r.replyInChat).toBe("Ready");
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf8")).conversationId).toBe("conv-pin-1");
    bridge.simulateCrashForTest();
    const r2 = await bridge.sendTurn({ type: "COMMAND", speakerId: "u1", isOwner: true, content: "still alive?" });
    expect(r2.replyInChat).toBe("Ready");
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf8")).conversationId).toBe("conv-pin-1");
    await bridge.closeAndCompact("finish");
    expect(compactSpy).toHaveBeenCalledWith("conv-pin-1");
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/agy/bridge.test.ts`
Expected: FAIL with module-not-found.

- [ ] **Step 3: Implement `src/agy/cooldown.ts` and `src/agy/bridge.ts`**

- Before finalizing `AgyBridge` spawn args, run a 1-shot smoke verification against real `/usr/bin/agy` (`echo '{"event":"user","text":"reply with just OK"}' | agy -p --input-format stream-json --output-format stream-json --model gemini-helium-low --effort low`) to confirm exact stdout NDJSON event field names (`conversationId`, assistant text field, turn-completion marker) and clean up that probe conversation via `agy conversations clean --yes <id>`.
- Implement line-buffered NDJSON framing that skips diagnostic/non-JSON lines, extracts `conversationId` on first run and saves it to `runtime/agy-session.json`, updates `runtime/session-policy.json` before every turn, auto-respawns on unexpected exit (reusing the pinned `conversationId`), compacts on `/leave` via `agy conversations compact --yes --delete-backups <id>`, and cleans old IDs via `agy conversations clean --yes <oldId>` on rollover (>60 turns or >18 MiB cumulative `agy-direct` audio).

- [ ] **Step 4: Run tests and verify pass**

Run: `npx vitest run tests/agy/bridge.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/agy/ tests/agy/
git commit -m "feat: add pinned persistent headless agy bridge and mistake cooldown"
```

---

### Task 7: Discord Authorization, Slash Commands & Registration Script

**Files:**
- Create: `src/discord/auth.ts`
- Create: `src/discord/commands.ts`
- Create: `src/discord/register-commands.ts`
- Test: `tests/discord/auth.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `ProjectsManifest` from Task 1; `discord.js` (`SlashCommandBuilder`, `REST`, `Routes`).
- Produces:
  - `hasJarvisAccess(userId: string, roleIds: readonly string[], cfg: Pick<AppConfig, "ownerUserId" | "jarvisAccessRoleId">): boolean`
  - `isOwner(userId: string, cfg: Pick<AppConfig, "ownerUserId">): boolean`
  - `detectArabicWakeCommand(text: string): string | null` (matches `"يا جارفس"` or `"hey jarvis"` fallback in passive transcript)
  - `buildSlashCommands(manifest: ProjectsManifest)` returning JSON specs for `/join [project]`, `/leave`, `/jarvis-status`, and `/jarvis-approve`.

- [ ] **Step 1: Write failing tests for `Jarvis Access` role gating, owner-only gating, Arabic wake detection, and project-allowlist slash choices**

```ts
// tests/discord/auth.test.ts
import { describe, it, expect } from "vitest";
import { hasJarvisAccess, isOwner, detectArabicWakeCommand } from "../../src/discord/auth.js";
import { buildSlashCommands } from "../../src/discord/commands.js";

const cfg = { ownerUserId: "467419411557515275", jarvisAccessRoleId: "1588258254738423839" };

describe("Discord auth and commands", () => {
  it("grants Jarvis Access to owner or role holder and denies guests", () => {
    expect(hasJarvisAccess("467419411557515275", [], cfg)).toBe(true);
    expect(hasJarvisAccess("1089621752218390678", ["1588258254738423839"], cfg)).toBe(true);
    expect(hasJarvisAccess("999", ["111"], cfg)).toBe(false);
    expect(isOwner("1089621752218390678", cfg)).toBe(false);
  });

  it("detects Arabic wake trigger in passive transcript", () => {
    expect(detectArabicWakeCommand("يا جارفس شو قررنا بخصوص DocuWare؟")).toContain("DocuWare");
    expect(detectArabicWakeCommand("خلينا نكمل شغلة التقرير")).toBeNull();
  });

  it("populates /join project choices strictly from manifest keys", () => {
    const cmds = buildSlashCommands({ projects: { waybill: { slug: "waybill", domain: "university", kbFiles: [], repoPath: "/tmp", allowedDiscordChannels: [] } } });
    const join = cmds.find((c) => c.name === "join");
    expect(join?.options?.[0]?.choices).toEqual([{ name: "waybill", value: "waybill" }]);
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/discord/auth.test.ts`
Expected: FAIL with module-not-found.

- [ ] **Step 3: Implement `src/discord/auth.ts`, `src/discord/commands.ts`, and `src/discord/register-commands.ts`**

Register guild-scoped commands (`Routes.applicationGuildCommands(cfg.discordClientId, cfg.discordGuildId)`) for instant propagation in the `Capstone` server.

- [ ] **Step 4: Run tests and verify pass**

Run: `npx vitest run tests/discord/auth.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/discord/auth.ts src/discord/commands.ts src/discord/register-commands.ts tests/discord/auth.test.ts
git commit -m "feat: add Jarvis Access auth helpers and Discord slash commands"
```

---

### Task 8: Live Voice Session Coordinator, `TtsOutput` Stub & Daemon Entrypoint

**Files:**
- Create: `src/tts/types.ts`
- Create: `src/discord/voice-session.ts`
- Create: `src/index.ts`
- Test: `tests/discord/voice-session.test.ts`

**Interfaces:**
- Consumes: Task 1 (`AppConfig`, `ProjectProfile`), Task 3 (`AudioMixer`, `SoftSilenceTrimmer`), Task 4 (`WakeWordDetector`), Task 5 (`SttRouter`), Task 6 (`AgyBridge`, `MistakeCooldown`), Task 7 (`hasJarvisAccess`, `isOwner`, `detectArabicWakeCommand`).
- Produces:
  - `TtsOutput` stub interface in `src/tts/types.ts` (`speak(text: string): Promise<void>`)
  - `VoiceSessionController` in `src/discord/voice-session.ts`:
    - `start(channel, project): Promise<void>`
    - `handleWakeTrigger(userId: string): Promise<void>`
    - `handlePassiveFlush(wavPath: string, timeline: string): Promise<void>`
    - `approvePendingAction(actorUserId: string): Promise<string>`
    - `stop(reason?: string): Promise<void>` (always removes temp audio, flushes private KB note, compacts pinned `agy` chat, destroys voice connection)
    - `getStatus(): { active: boolean; project?: string; uptimeSec: number; passiveChunks: number; commandsHandled: number; passiveProvider: string; commandProvider: string }`

- [ ] **Step 1: Write failing tests covering command isolation, Arabic passive wake trigger gated by `Jarvis Access`, cooldown suppression, and temp-file cleanup on sudden stop (Review Focus #1 & #5)**

```ts
// tests/discord/voice-session.test.ts
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VoiceSessionController } from "../../src/discord/voice-session.js";

describe("VoiceSessionController", () => {
  it("suppresses duplicate mistake flags via cooldown and deletes temp WAV after passive flush", async () => {
    const tmpWav = path.join(os.tmpdir(), `jarvis-test-${Date.now()}.wav`);
    fs.writeFileSync(tmpWav, Buffer.alloc(100));
    const postChat = vi.fn(async () => {});
    const stt = { transcribePassive: vi.fn(async () => ({ text: "let's use LDAP", provider: "elevenlabs", latencyMs: 50 })) };
    const agy = { sendTurn: vi.fn(async () => ({ kind: "mistake_flag", replyInChat: "WayBill excludes LDAP.", topicKey: "ldap", kbBullet: null })) };

    const ctrl = VoiceSessionController.createForTest({ postChat, stt, agy, cooldownMs: 180_000 });
    await ctrl.handlePassiveFlush(tmpWav, "[00:00-00:05] Mohammad");
    expect(fs.existsSync(tmpWav)).toBe(false);
    expect(postChat).toHaveBeenCalledTimes(1);

    const tmpWav2 = path.join(os.tmpdir(), `jarvis-test2-${Date.now()}.wav`);
    fs.writeFileSync(tmpWav2, Buffer.alloc(100));
    await ctrl.handlePassiveFlush(tmpWav2, "[00:05-00:10] Mohammad");
    expect(postChat).toHaveBeenCalledTimes(1); // suppressed by cooldown
  });

  it("ignores wake triggers from speakers lacking Jarvis Access", async () => {
    const openCommandStream = vi.fn();
    const ctrl = VoiceSessionController.createForTest({
      openCommandStream,
      speakerAccessLookup: () => false,
    });
    await ctrl.handleWakeTrigger("unauthorized-guest");
    expect(openCommandStream).not.toHaveBeenCalled();
  });

  it("cleans up temp files and compacts pinned agy session on sudden stop", async () => {
    const closeAndCompact = vi.fn(async () => ({ checkOk: true }));
    const ctrl = VoiceSessionController.createForTest({ closeAndCompact });
    await ctrl.stop("SIGINT");
    expect(closeAndCompact).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run tests/discord/voice-session.test.ts`
Expected: FAIL with module-not-found.

- [ ] **Step 3: Implement `src/tts/types.ts`, `src/discord/voice-session.ts`, and `src/index.ts`**

- Connect voice via `@discordjs/voice` (`joinVoiceChannel`, `daveEncryption: true` with `@snazzah/davey`), subscribe to `receiver.speaking.on("start" | "end")`, decode Opus 48 kHz stereo → downsample to 16 kHz mono s16le PCM (via lightweight integer decimator or persistent `ffmpeg` pipe), feed `AudioMixer`, feed authorized speakers to `WakeWordDetector`, and drive `SoftSilenceTrimmer`.
- On `"Hey Jarvis"` trigger: verify `hasJarvisAccess`, isolate speaker in `AudioMixer`, grab 500 ms pre-roll, stream live PCM to `sttRouter.openCommandStream()`, end on ~1.8 s speaker silence (30 s cap), send `COMMAND` turn to `AgyBridge`, post `replyInChat` to voice channel text chat, release isolation.
- On `approval_needed`: store pending action for 2 minutes; `/jarvis-approve` (owner-only) sets one-shot `approvedActionToken` in `session-policy.json` and re-prompts `agy` to execute only that approved action.
- In `src/index.ts`: wire `Client` with `Guilds`, `GuildVoiceStates`, `GuildMembers`; handle `/join`, `/leave`, `/jarvis-status`, `/jarvis-approve`; register `SIGINT`/`SIGTERM` handlers that await `controller.stop("shutdown")` before exiting.

- [ ] **Step 4: Run full unit test suite and TypeScript typecheck**

Run: `npm test && npx tsc --noEmit`
Expected: All tests PASS and 0 TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/tts/ src/discord/voice-session.ts src/index.ts tests/discord/voice-session.test.ts
git commit -m "feat: add Discord voice session controller and daemon entrypoint"
```

---

### Task 9: Local Setup Verification, ElevenLabs Check, Sidecar Venv & README

**Files:**
- Create: `README.md`

**Interfaces:**
- Consumes: All modules from Tasks 1–8; `/home/eyas/Projects/jarvis-listener/.env` (never printed).
- Produces: Verified build, passing test suite, registered slash commands in guild `1567153206453207121`, validated ElevenLabs key check, Python wake-word `.venv`, and concise operator `README.md`.

- [ ] **Step 1: Verify ElevenLabs onboarding check and Python wake-word `.venv`**

Run:
```bash
npx -y @elevenlabs/cli@latest onboard check --written --env-path /home/eyas/Projects/jarvis-listener/.env
python3 -m venv sidecar/.venv && sidecar/.venv/bin/pip install -r sidecar/requirements.txt
```
Expected: ElevenLabs key check succeeds (never printing the key) and `openwakeword` imports cleanly (`sidecar/.venv/bin/python -c "import openwakeword; print('ok')"`).

- [ ] **Step 2: Register Discord slash commands in `Capstone` guild**

Run: `npm run register-commands`
Expected: Logs successful registration of `/join`, `/leave`, `/jarvis-status`, `/jarvis-approve` in guild `1567153206453207121`.

- [ ] **Step 3: Write `README.md` documenting startup, `.env` keys, `projects.json`, slash commands, and privacy rules**

Include exact run command (`npm start`), how to switch `PASSIVE_STT_PROVIDER`, how to add a new project to `projects.json`, and how `Jarvis Access` role works in Discord.

- [ ] **Step 4: Run final verification (do NOT start the live bot or make paid ElevenLabs speech calls until the user asks to test)**

Run: `npm test && npx tsc --noEmit && git status --short`
Expected: All tests pass, 0 TS errors, `.env` and `runtime/` remain untracked/gitignored (`git status` clean except `README.md`).

- [ ] **Step 5: Commit**

```bash
git add README.md
git commit -m "docs: add Jarvis Listener setup and operations README"
```
