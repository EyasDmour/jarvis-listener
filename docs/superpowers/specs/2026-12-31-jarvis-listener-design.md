# Jarvis Listener — Local Discord Voice Copilot Design

- **Date:** 2026-12-31
- **Owner:** Eyas Dmour
- **Location:** `/home/eyas/Projects/jarvis-listener/`
- **Status:** Approved (with single-pinned `agy` conversation reuse)

---

## 1. Intent & Why

During live Discord work calls (especially WayBill Capstone 2 sessions conducted in Jordanian Arabic mixed with English technical terminology), teams make verbal decisions, occasionally drift from locked architectural/scope constraints, and ask quick factual questions that break flow when someone has to dig through docs.

**Jarvis Listener** is a local-first Discord voice copilot that runs on Eyas's Linux workstation, listens to a single voice channel on explicit invite, transcribes Arabic + English speech cheaply and accurately, proactively catches high-confidence mistakes against locked Knowledge Base decisions, answers `"Hey Jarvis"` requests in text without talking over anyone, and saves structured end-of-call session notes into Eyas's personal Knowledge Base (`/home/eyas/Projects/kb/`).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Join and leave a Discord voice channel **only on explicit slash commands** (`/join`, `/leave`), restricted to Eyas and members holding the **`Jarvis Access`** Discord role (`1588258254738423839`).
- Gate spoken `"Hey Jarvis"` / `"يا جارفس"` commands dynamically by the **`Jarvis Access`** Discord role (verified per speaker's Discord user ID) — allowing Eyas to grant/revoke voice-command access to teammates or guests right inside Discord without editing config or restarting the bot.
- Mix all active speakers in the voice channel into **one single soft-trimmed audio stream** (~350 ms natural speech padding, no abrupt cuts) paired with a **free Discord speaker timeline** (`start–end: SpeakerName`) derived from Discord's speaking-state events — avoiding 3× redundant transcription calls while preserving speaker attribution.
- Run a **two-lane swappable STT pipeline**:
  - **Fast `"Hey Jarvis"` command lane (English-only):** Local offline wake-word detection (`openWakeWord` `hey_jarvis` model) verifies the active speaker holds **`Jarvis Access`**, then pipes that speaker's raw 16 kHz mono PCM directly into local **`voxtype transcribe --engine parakeet --raw --plain -`** (`parakeet-ultra-Q8_0.gguf` on RTX 3050 GPU — $0 cost, parallel model load while speaking, ~sub-second turnaround on end-of-speech silence). Arabic requests intentionally use `"يا جارفس"` through the passive Arabic-capable lane.
  - **Passive Arabic + English meeting lane:** Soft-trimmed mixed chunks (~60–120 s, flushed at natural pauses) sent to a swappable `PASSIVE_STT_PROVIDER` — defaulting to **ElevenLabs Scribe** (using Eyas's existing Creator plan credits for top-tier Levantine Arabic + English code-switching), with drop-in adapters for **Groq Whisper v3** (free 2 hrs/day), **Gemini Flash-Lite** (`gemini-3.5-flash-lite`), **local `voxtype` Cohere** (`cohere-transcribe-2.0-Q8_0.gguf`), and **`agy-direct`** (zero external API keys).
- Feed plain-text timestamped transcripts and `"Hey Jarvis"` commands into a **persistent headless `agy` session** (`agy -p --input-format stream-json --output-format stream-json`) guarded by **two-layer Antigravity guardrails** (session-only `--settings` declarative `Deny` rules + a workspace `.agents/hooks.json` `PreToolUse` allowlist/policy hook) so `agy` can autonomously execute safe read/project/allowlisted-Discord/KB-inbox actions while hard-blocking everything outside the allowlist.
- Reply **in text only** inside the voice channel's built-in text chat (zero voice/TTS interruption in v1).
- Proactively flag **only high-confidence mistakes**: clear contradictions against locked KB decisions (e.g., `decisions/waybill-locked-scope.md`) and obvious factual slips, guarded by a per-topic cooldown.
- On `/leave`, distill the call into a structured Markdown session note saved **privately** inside `/home/eyas/Projects/kb/inbox/` following `/home/eyas/Projects/kb/templates/session-note.md` (posting a team recap to Discord only if explicitly asked by Eyas).

### Non-Goals (v1)
- No voice TTS talk-back (architecture leaves a clean `TtsOutput` extension seam for local cheap TTS or ElevenLabs TTS later).
- No Arabic transcription inside the `"Hey Jarvis"` Parakeet fast lane (English-only by design; Arabic uses `"يا جارفس"` in the passive lane).
- No capturing non-Discord audio (Teams, system loopback, desktop mic).
- No cloud hosting / always-on 24×7 VPS deployment (runs locally on Eyas's workstation when he starts it).
- No vector database, embeddings server, or heavy RAG pipeline.
- No processing of confidential third-party / NDA client operational data (e.g., real JHRC documents or scans).

### Anti-Goals (Failure Modes to Prevent)
- **Being a nagging backseat bot:** Never interrupt brainstorming with stylistic nitpicks, speculative warnings, or repeated flags on the same topic.
- **Choppy transcription:** Never hard-cut speech on tight energy thresholds that slice Arabic/English syllables or swallow wake-word starts.
- **Unrestricted workstation execution or privacy leaks:** Never allow live voice prompts to read unrelated personal KB notes (runbooks, other projects, `inbox/`), read `.env`/secrets, modify repo source code, run arbitrary shell commands, or invoke destructive Discord/MCP tools.
- **Quota burnout:** Never stream raw audio files into `agy` by default or fire `agy` every few seconds of idle chatter.
- **Credential or audio leaks:** Never commit `.env` or persist raw call audio after a session ends.

---

## 3. Environment & Constraints

- **Host Machine:** Arch Linux / Omarchy (Lenovo Legion 5, NVIDIA RTX 3050 Mobile GPU), Node `v26.15.1`, Python `3.14.10`, `ffmpeg` installed.
- **Local STT (`voxtype`):** Installed at `/usr/bin/voxtype` with `parakeet-ultra-Q8_0.gguf` (active default; European languages / English) and `cohere-transcribe-2.0-Q8_0.gguf` downloaded; supports streaming raw 16 kHz mono s16le PCM over `stdin` (`voxtype transcribe --raw --plain -`).
- **Discord Voice E2EE (DAVE):** Discord enforces DAVE end-to-end encryption on voice channels; the voice listener uses Node.js `discord.js` + `@discordjs/voice` + `@snazzah/davey`.
- **Separate Discord Bot (`Jarvis`):** Dedicated voice bot invited to `Capstone` server (role `1588257028613345333`, granted access to `Meeting Room` `1567153207967223941`; `Chill` is public) so its Gateway session never clashes with `@pasympa/discord-mcp`'s `Capstone;` bot.
- **Voice Access Role:** Custom Discord role **`Jarvis Access`** (`1588258254738423839`), assigned to Eyas, Mohammad, and Aws; Eyas can assign/remove it on any server member anytime.
- **Existing Personal KB:** `/home/eyas/Projects/kb/` with `00-index.md`, `projects/waybill.md`, `decisions/waybill-locked-scope.md`, `inbox/`, `templates/session-note.md`, and `scripts/kb.sh`.
- **Secrets:** Stored strictly in `/home/eyas/Projects/jarvis-listener/.env` (gitignored). ElevenLabs API key already provisioned via `elevenlabs onboard init` drawing from Eyas's active Creator credit pool.

---

## 4. Approaches Considered

| Approach | Summary | Trade-Offs | Verdict |
|---|---|---|---|
| **A. Local Voice Capture + Swappable Dual-Lane STT → Guardrailed Persistent Headless `agy`** | Node voice bot mixes 1 soft-trimmed stream + speaker timeline + local `openWakeWord`. English `"Hey Jarvis"` streams authorized speaker PCM into local `voxtype` (`parakeet`). Passive Arabic+English chunks use swappable STT (ElevenLabs Scribe default; Groq / Gemini / `voxtype-cohere` / `agy-direct` fallbacks). Plain-text transcripts stream into persistent `agy` (`stream-json`) running inside an isolated runtime workspace with declarative `Deny` rules + `.agents/hooks.json` `PreToolUse` allowlist guardrails. | Needs `DISCORD_VOICE_TOKEN` + one STT key (covered by ElevenLabs Creator credits / Groq free tier), **but** saves 95%+ of Antigravity quota, avoids the 24 MiB audio media limit, keeps English `"Hey Jarvis"` <2–4 s and $0 STT, gives full `agy` + MCP + repo/KB power **safely enforced by hooks/policy**, and stays provider-agnostic. | **Selected** |
| **B. Pure Headless `agy` Audio-Direct** | Local voice bot saves `.ogg` chunks and passes file paths directly to `agy` (`read_file` on audio) for both transcription and reasoning. | Zero external STT keys, **but** burns Antigravity 5-hr/weekly quota on `gemini-helium`, hits the 24 MiB conversation media budget mid-call, and runs noticeably slower (~8–15 s). | Rejected as primary (kept as optional `agy-direct` fallback adapter) |
| **C. Standalone Daemon (API-Only, No `agy`)** | Single daemon handles voice, STT, Gemini/LLM reasoning, Markdown KB I/O, and Discord replies directly without `agy`. | Lowest latency (~2–3 s) and zero Antigravity quota spend, **but** loses `agy`'s full coding-agent capabilities, repo inspection, skills, and MCP ecosystem. | Rejected |

---

## 5. System Architecture & Behavior (Decided)

```text
Discord Voice Channel (per-user Opus + speaking start/end events + member roles)
        │
        ▼
[1. Voice Capture, Role Gate & Single-Stream Mixer]  (Node.js: discord.js + @discordjs/voice + @snazzah/davey)
   • Decodes per-user Opus -> 16 kHz mono s16le PCM (keeps per-user ring buffers + 1 mixed timeline)
   • Records exact {startSec, endSec, userId, speakerName, hasJarvisAccess, isOwner} spans
   • Soft silence gate (~350 ms pre/post padding, skips dead air)
        │
        ├──── (Per-authorized-speaker 16 kHz PCM) ──────► [2a. Local Wake-Word Sidecar]
        │                                                    (Python: openWakeWord `hey_jarvis`)
        │                                                             │ trigger (<50 ms) + role verified
        │                                                             ▼
        │                                                 [2b. Fast Command Lane (English-only)]
        │                                                    • Grabs ~500 ms pre-roll from that speaker's PCM
        │                                                    • Pipes live PCM -> `voxtype transcribe --engine parakeet --raw --plain -`
        │                                                    • Closes on ~1.8 s silence (30 s cap)
        │                                                    • Emits COMMAND event {userId, speaker, isOwner, text}
        │
        └──── (Soft-trimmed 60–120 s mixed audio + timeline) ► [2c. Passive Arabic+English Lane]
                                                                 • Swappable `SttProvider`:
                                                                   elevenlabs (default) | groq | gemini | voxtype-cohere | agy-direct
                                                                 • Deletes temp audio immediately after STT
                                                                 • Detects Arabic `"يا جارفس"` (only if active speaker has Jarvis Access)
                                                                 • Emits TRANSCRIPT_CHUNK event {timeline, text}
                                                                          │
                                                                          ▼
                                                              [3. Guardrailed Persistent Headless `agy` Bridge]
                                                                 • `agy -p --input-format stream-json --output-format stream-json`
                                                                 • CWD: `/home/eyas/Projects/jarvis-listener/runtime-workspace/`
                                                                 • Guardrail Layer 1: `--settings` declarative `Deny` rules
                                                                 • Guardrail Layer 2: `.agents/hooks.json` `PreToolUse` allowlist script
                                                                   reading `runtime/session-policy.json` (active project, turn speaker, phase)
                                                                 • Returns structured JSON:
                                                                     - `reply_in_chat` -> posted by Voice Bot to voice channel text chat
                                                                     - `kind`: `answer` | `mistake_flag` | `approval_needed` | `noop`
                                                                     - `kb_note_bullet`: buffered for end-of-call session note
                                                                          │
                                                                          ▼ (on `/leave`)
                                                              [4. Private End-of-Call KB Capture]
                                                                 • Policy phase flips to `closing` (unlocks single write to `kb/inbox/YYYY-MM-DD-*.md`
                                                                   and `kb.sh check`)
                                                                 • Writes session note matching `/home/eyas/Projects/kb/templates/session-note.md`
                                                                 • Never posts recap to Discord unless explicitly asked by Eyas
```

### Key Behavioral & Guardrail Rules

1. **Access Control & Project Allowlist (`projects.json`):**
   - Slash commands: `/join [project]` (choices populated strictly from `projects.json`, defaulting to `waybill`), `/leave`, `/jarvis-status`, and `/jarvis-approve` (owner-only, for approving any gated action Jarvis flagged as `approval_needed`).
   - `/join` and `/leave` require `OWNER_USER_ID` (Eyas) or the **`Jarvis Access`** role (`1588258254738423839`). Only one active voice session at a time.
   - `projects.json` explicitly maps each project slug to its exact allowed context (builder call: prevents arbitrary slug probing into personal KB notes):
     - Example `waybill`: `kbFiles: ["/home/eyas/Projects/kb/projects/waybill.md", "/home/eyas/Projects/kb/decisions/waybill-locked-scope.md"]`, `repoPath: "/home/eyas/Projects/WayBill"`, `allowedDiscordChannels: ["1587105679368396860", "1587105672758034522", "1587105676734369893"]` (`#dev`, `#decisions-tasks`, `#report`).
   - Spoken `"Hey Jarvis"` (English fast lane) and `"يا جارفس"` (passive Arabic fallback) are **only accepted from speakers who currently hold the `Jarvis Access` role** (or `OWNER_USER_ID`), checked dynamically against Discord guild member roles. Side-effecting actions (cross-channel Discord posts/pins, `/jarvis-approve`) are additionally restricted to `OWNER_USER_ID` (Eyas).
   - Non-role participants in `Chill` or `Meeting Room` are still transcribed in the passive lane for meeting continuity, but cannot invoke Jarvis commands.

2. **Two-Layer `agy` Guardrails (Option B + Structural Allowlist Enforcement):**
   Headless `agy` runs from a dedicated runtime workspace (`/home/eyas/Projects/jarvis-listener/runtime-workspace/`) with **session-only `--settings`** (never altering Eyas's global interactive CLI settings) plus a workspace **`.agents/hooks.json` `PreToolUse` policy script** that reads a live `runtime/session-policy.json` updated by Node before each turn (`activeProject`, `turnSpeakerId`, `isOwnerTurn`, `phase: "live" | "closing"`, `approvedActionToken`):
   - **Layer 1 — Engine-level declarative `Deny` rules (`--settings`):** Hard-denies destructive/unrelated surfaces upfront (`unityMCP`, paid `elevenlabs` generation tools, Discord moderation/delete/role/DM/channel-edit tools, and unrestricted shell commands).
   - **Layer 2 — `PreToolUse` Allowlist Hook (`.agents/hooks.json`):** Evaluates every tool call before execution and returns `{"decision": "allow"}` **only** when it matches the active allowlist, and `{"decision": "deny", "reason": "..."}` otherwise:
     - **`read_file`:** Allowed ONLY for files listed in the active project's `projects.json` `kbFiles` allowlist and read-only source files inside `repoPath` (explicitly DENIES `.env`, `.env.*`, unrelated `/home/eyas/Projects/kb/` paths like `runbooks/` or `inbox/`, and anything outside the project).
     - **`write_file` / `edit_file`:** Hard-DENIED during `phase: "live"` (overrides `~/.agents/AGENTS.md` write-back instructions during live voice so teammates or voice slips can never mutate existing KB notes or repo code). During `phase: "closing"` (`/leave`), allowed **strictly** for creating one new Markdown file matching `/home/eyas/Projects/kb/inbox/YYYY-MM-DD-*.md`.
     - **`run_command`:** Hard-DENIED during `phase: "live"`. During `phase: "closing"`, allowed **strictly** for `/home/eyas/Projects/kb/scripts/kb.sh check`.
     - **`discord` MCP (`call_mcp_tool`):**
       - Read-only tools (`discord_read_messages`, `discord_search_messages`, `discord_search_guild_messages`, `discord_fetch_pinned_messages`, `discord_list_channels`, `discord_list_channel_threads`): auto-allowed during `"Hey Jarvis"` turns.
       - Write tools (`discord_send_message`, `discord_pin_message`, `discord_create_thread`): allowed ONLY targeting `allowedDiscordChannels` (or their threads) AND ONLY when `isOwnerTurn === true` (or explicitly approved by Eyas via `/jarvis-approve`).
       - All other Discord tools (`ban`, `kick`, `delete_*`, `edit_role`, `dm`, `set_*_permission`, etc.): hard-DENIED unconditionally.
     - **Blocked-Action Escalation:** If a requested voice action is denied by the hook, `agy` returns `kind: "approval_needed"` explaining what it wanted to do; Eyas can approve that single pending action via `/jarvis-approve` in Discord (issuing a one-shot `approvedActionToken` in `session-policy.json`) or ignore it.

3. **Audio Mixing, Soft Silence Trimming & Dual-Lane Routing:**
   - Per-user decoded 16 kHz mono s16le PCM streams are kept individually for wake-word attribution (so overlapping speech never confuses which speaker said `"Hey Jarvis"`) AND mixed into one continuous soft-trimmed passive stream (~350 ms leading/trailing padding, skipping extended dead air >700 ms).
   - **Fast Command Lane (English-only):** When `openWakeWord` (`hey_jarvis`) triggers on an authorized speaker's stream, it grabs ~500 ms pre-roll from that speaker's buffer, immediately spawns `voxtype transcribe --engine parakeet --raw --plain -`, streams live PCM into `stdin` while they speak, closes `stdin` after ~1.8 s of silence (30 s safety cap), and sends the English command immediately to `agy`. Active command audio is isolated from the passive lane so Jarvis never double-answers.
   - **Passive Arabic + English Lane:** Buffers soft-trimmed mixed audio + Discord speaking timeline (`[00:00-00:14] Eyas | [00:14-00:29] Mohammad`), flushes at natural silence breaks (>=2.5 s pause once >=45 s speech buffered, or 120 s hard max), transcribes via `PASSIVE_STT_PROVIDER` (default: `elevenlabs` Scribe), immediately deletes the temp audio file, checks for Arabic `"يا جارفس"` from an authorized speaker, and sends the plain-text chunk to `agy`.

4. **Proactive Mistake Flagging & Anti-Spam:**
   - On `TRANSCRIPT_CHUNK`, `agy` defaults to `kind: "noop"`.
   - Emits `kind: "mistake_flag"` **only** on clear contradictions against loaded `status: locked` KB constraints or unambiguous factual slips, capped at max **1 proactive flag per passive chunk** and a **3-minute per-topic cooldown**.
   - Live replies stay concise (1–4 lines) and post in the **voice channel's built-in text chat**.

5. **Swappable STT Provider Interface (`SttProvider`) & Resilience:**
   - Uniform adapter interface: `transcribe(input, { timeline, languageHint }) -> { text, provider, latencyMs }`.
   - Ships with: `voxtype-parakeet` (Command Lane default), `elevenlabs` (Passive Lane default, direct REST `POST /v1/speech-to-text` with `scribe_v2`), `groq` (`whisper-large-v3-turbo`), `gemini` (`gemini-3.5-flash-lite`), `voxtype-cohere` (`cohere-transcribe-2.0-Q8_0.gguf`), and `agy-direct` (audio-path fallback with media-budget session rollover).
   - Automatic fallback chain (`elevenlabs -> groq -> voxtype-cohere`) on `429`/network failure, plus GPU contention timeout fallback if desktop `voxtype` push-to-talk is used simultaneously with `"Hey Jarvis"`.
   - **Single Reusable Conversation (No `/resume` Flood):** Jarvis persists **one** pinned `conversationId` in `runtime/agy-session.json` and passes `--conversation <id>` on every `/join` so only a single Jarvis session ever appears in `/resume`. On `/leave` (after saving the private KB note), the bridge runs `agy conversations compact --yes --delete-backups <id>` to keep it slim. If a hard rollover is ever needed (e.g., `agy-direct` approaching the 24 MiB media cap or corrupted session state), it immediately deletes the replaced session via `agy conversations clean --yes <oldId>` so `/resume` stays clean.
   - Persistent `agy` auto-restarts cleanly with a rolling summary if the child process exits unexpectedly or exceeds the configurable turn threshold (default 60 turns).

---

## 6. Configuration (`.env` + `projects.json`)

```env
DISCORD_VOICE_TOKEN=
DISCORD_CLIENT_ID=
DISCORD_GUILD_ID=1567153206453207121
OWNER_USER_ID=467419411557515275
JARVIS_ACCESS_ROLE_ID=1588258254738423839

COMMAND_STT_PROVIDER=voxtype-parakeet
PASSIVE_STT_PROVIDER=elevenlabs
PASSIVE_STT_FALLBACK=groq,voxtype-cohere

ELEVENLABS_API_KEY=
GROQ_API_KEY=
GEMINI_API_KEY=

AGY_MODEL=gemini-helium-low
AGY_EFFORT=low
KB_PATH=/home/eyas/Projects/kb
PROJECTS_CONFIG=./projects.json
DEFAULT_PROJECT_SLUG=waybill
```

---

## 7. What's Left to the Builder

- Exact TypeScript project layout, `package.json` dependencies, and automated tests (unit tests for PCM mixer/soft silence trimmer, role/owner gating, `PreToolUse` hook policy evaluator, cooldown filter, provider adapters, and `agy` NDJSON bridge with mocked streams).
- Python sidecar setup (`.venv` with `openwakeword` + `onnxruntime`) accepting per-speaker 16 kHz PCM frames over lightweight stdio IPC (with graceful fallback to transcript-only wake detection if unavailable).
- Exact verification of `agy -p --input-format stream-json --output-format stream-json`, `--settings` permission rule keys, and `.agents/hooks.json` `PreToolUse` payload field names against the installed `/usr/bin/agy` binary.
- Slash-command registration script (`register-commands.ts`) and clean `SIGINT`/`SIGTERM` shutdown (flushing partial session notes and disconnecting voice cleanly).
- Optional `TtsOutput` interface stub for future local TTS (Piper / Kokoro) or ElevenLabs TTS without implementing playback in v1.
