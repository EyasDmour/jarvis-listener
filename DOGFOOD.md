# Kobalt Dogfooding Log (`Mstr0A/Kobalt` `0.0.38-hotfix`)

This project (`/home/eyas/Projects/jarvis-kobalt`) is a Kotlin + Kobalt port of `jarvis-listener` built specifically to dogfood **Kobalt** in a real voice + slash-command + interactive-button bot.

## What Felt Great
- **`KBot` + `daveSessionFactory`:** Wiring `JDaveSessionFactory()` directly into `KBot(...)` worked cleanly without fighting `JDABuilder`!
- **`@SlashCommand` + `@SlashOption`:** Defining `/join`, `/leave`, `/jarvis-status`, `/jarvis-voice`, `/jarvis-stt`, `/jarvis-mode`, `/jarvis-approve`, and `/jarvis-panel` in one `CommandGroup` is much cleaner than manually building JSON payloads.
- **`KButton` (`com.a0.kobalt.ui.buttons.KButton`):** Built-in `ownerId` validation + coroutine timeout + auto-unregister made building `/jarvis-panel` (live interactive toggle buttons) trivial.
- **Direct JDA escape hatch (`bot.management`):** Dropping down to JDA 6.8.0's `AudioManager` / `AudioReceiveHandler` / `AudioSendHandler` was seamless.

## Upstream Bugs & Friction Found While Porting
1. **`KButton.kt` (`disabled = true` silently ignored):** `KButton` uses `.apply { withDisabled(disabled) }` on JDA's immutable `Button`, discarding the returned disabled button. Fix: `.let { if (disabled) it.asDisabled() else it }`.
2. **Stale imports in `src/example/example.kt`:** The example imports `com.a0.kobalt.shared.commands.*` and `autoCompleteOptions = [...]`, whereas `0.0.38-hotfix` actually ships `com.a0.kobalt.commands.*` and `choices = [...]`.
3. **Global `syncSlashCommands()` only:** `KBot.syncSlashCommands()` registers slash commands globally (`management.updateCommands()`), which can take up to an hour to propagate vs. instant guild-scoped registration (`guild.updateCommands()`). Supporting an optional `devGuildId` in `KBot` would make dev iteration instant.
4. **Global singleton `CommandDispatcher` (`internal object`):** Works for a single live bot, but prevents isolating multiple `KBot` instances in unit tests.
5. **No `choices` display-name/value pair in `@SlashOption`:** `choices = ["gigi", "gigachad"]` uses the same string for both label and value (fine for short keys, nice-to-have for friendly labels).
