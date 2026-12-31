# Jarvis Listener

Jarvis joins one Discord voice channel on request. It transcribes Arabic and English, responds in the channel's text chat, and saves a private Markdown note when the call ends.

## Run a meeting

From `/home/eyas/Projects/jarvis-listener`, run `npm start`. Wait for the ready message. Jarvis stays idle until invited. Tell everyone about transcription and get their agreement before joining.

| Command | What happens |
| --- | --- |
| `/join [project]` | Join your current voice channel with the selected project. The default is `waybill`. |
| `/jarvis-status` | Show the current project, uptime, STT providers, wake detector status and counters. |
| `/jarvis-approve` | The owner can approve one pending Discord action within two minutes. Check the exact channel and arguments first. |
| `/leave` | Disconnect, finish pending transcription, save the private note and request conversation compaction. |

The owner and members with **Jarvis Access** can invite, query and dismiss Jarvis. Assign or remove the role in Discord to change access during a call. Only the owner can approve actions or directly request allowlisted cross-channel writes. A guest's voice still contributes to the meeting transcript.

Say **Hey Jarvis** followed by an English request. The local wake detector sends only that speaker's audio to Parakeet. Arabic requests beginning with **يا جارفس** use the next passive chunk. If the sidecar is unavailable, English wake detection also uses transcripts. Ambiguous or overlapping speech stays in the transcript without authorizing a request. Passive replies are limited to high-confidence mistakes with a three-minute cooldown per topic.

Use `/leave` before stopping the process where possible. Ctrl+C, SIGTERM and voice disconnects also finalize the session. Allow pending work to finish.

## Local setup

Use Node 26, a signed-in `/usr/bin/agy`, and `/usr/bin/voxtype` with the Parakeet and Cohere models installed. Enable **Server Members Intent** for the dedicated bot in the Discord Developer Portal. Give it access to view and connect to the voice channel and send messages in its chat.

Use Python 3.11 for the isolated sidecar. The Linux dependency `tflite-runtime` needs a matching wheel. The model download is a one-time setup step.

```sh
npm ci
python3.11 -m venv sidecar/.venv
sidecar/.venv/bin/pip install -r sidecar/requirements.txt
sidecar/.venv/bin/python -c 'from openwakeword.utils import download_models; download_models(["hey_jarvis"])'
sidecar/.venv/bin/python sidecar/wakeword_sidecar.py </dev/null
```

The last command should emit a ready event. On a fresh installation, provision a private, mode-600 `.env` using the names in [the example](.env.example). Preserve existing credentials.

| Settings | Purpose |
| --- | --- |
| `DISCORD_VOICE_TOKEN`, `DISCORD_CLIENT_ID` | Required credentials for the dedicated Jarvis bot. |
| `DISCORD_GUILD_ID`, `OWNER_USER_ID`, `JARVIS_ACCESS_ROLE_ID` | Default to Capstone, Eyas and role `1588258254738423839`. |
| `COMMAND_STT_PROVIDER`, `WAKEWORD_THRESHOLD` | Default to `voxtype-parakeet` and `0.5`. Commands end after about 1.8 seconds of silence or 30 seconds total. |
| `PASSIVE_STT_PROVIDER`, `PASSIVE_STT_FALLBACK` | Default to ElevenLabs Scribe v2, then `groq,voxtype-cohere`. Fallback entries are comma-separated. |
| `ELEVENLABS_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` | Configure only the cloud providers you use. |
| `AGY_MODEL`, `AGY_EFFORT`, `AGY_MAX_TURNS` | Default to `gemini-helium-low`, `low` and 60 turns per conversation. |
| `KB_PATH`, `PROJECTS_CONFIG`, `DEFAULT_PROJECT_SLUG` | Default to `/home/eyas/Projects/kb`, `./projects.json` and `waybill`. |

To change transcription, set `PASSIVE_STT_PROVIDER` to `elevenlabs`, `groq`, `gemini`, `voxtype-cohere` or `agy-direct` and restart. To keep speech recognition local, use `PASSIVE_STT_PROVIDER=voxtype-cohere` and an empty `PASSIVE_STT_FALLBACK=`. Transcripts still go to Antigravity. A failed or timed-out fast command uses the passive chain, so cloud STT may also receive command audio.

To add a project, copy the `waybill` entry under `projects` in [projects.json](projects.json). Use a lowercase slug with letters, digits or hyphens. Set `domain`, an absolute `repoPath`, exact absolute `kbFiles` and quoted channel IDs in `allowedDiscordChannels`. Only threads whose allowed parent is verified in Discord's cache at join are added. Run `npm run register-commands` after changing project choices, then restart. Registration replaces this bot's guild command set.

## Privacy and storage

- Never use Jarvis for confidential client data, NDA material or real JHRC documents. Cloud transcription can consume credits. The passive lane sends one mixed stream in chunks, usually at a pause after 45 seconds of speech or at the 120-second cap.
- Temporary WAVs are private and removed after processing. The optional `agy-direct` provider sends audio to Antigravity and counts it toward an 18 MiB rollover threshold. Provider-side conversation history can retain submitted content. A forced kill or power failure can interrupt cleanup.
- The workspace [hook](runtime-workspace/.agents/pre-tool-guard.mjs) enforces the per-turn policy. Session [settings](runtime-workspace/jarvis-settings.json) independently deny shell commands and blocked MCP actions. Keep both files intact. [Antigravity hook execution failures can fail open](https://antigravity.google/docs/hooks/). Recheck hook enforcement after CLI upgrades.
- The host creates a new dated note with exclusive write access in `KB_PATH/inbox/` and runs only `KB_PATH/scripts/kb.sh check` at closing. The closing recap never goes to Discord. Check local warnings if the note or KB check fails.
- `runtime/agy-session.json` holds the pinned conversation ID and counters. Project changes and turn or media limits replace that conversation. On this host, `agy` 1.6.7 skips compaction of conversations modified in the last ten minutes. Jarvis retries on the next join and separately requests backup deletion. Keep `runtime/`, credentials, virtual environments and audio out of Git.

## Verification

`npm test` uses mocked services and synthetic audio. `npx tsc --noEmit` checks types. Neither starts the bot. Verify the ElevenLabs setup without transcribing speech with `npx -y @elevenlabs/cli@latest onboard check --written --env-path /home/eyas/Projects/jarvis-listener/.env`.
