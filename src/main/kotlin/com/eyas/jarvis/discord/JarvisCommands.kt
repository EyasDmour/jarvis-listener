package com.eyas.jarvis.discord

import com.a0.kobalt.bots.standard.KBot
import com.a0.kobalt.commands.CommandGroup
import com.a0.kobalt.commands.SlashCommand
import com.a0.kobalt.commands.SlashOption
import com.a0.kobalt.ui.buttons.KButton
import com.eyas.jarvis.config.AppConfig
import com.eyas.jarvis.config.ProjectsManifest
import com.eyas.jarvis.config.SttProvider
import com.eyas.jarvis.tts.VoicePreset
import net.dv8tion.jda.api.components.actionrow.ActionRow
import net.dv8tion.jda.api.components.buttons.ButtonStyle
import net.dv8tion.jda.api.entities.channel.concrete.VoiceChannel
import net.dv8tion.jda.api.events.interaction.command.SlashCommandInteractionEvent
import net.dv8tion.jda.api.events.interaction.component.ButtonInteractionEvent
import net.dv8tion.jda.api.interactions.commands.OptionType
import java.util.UUID

class JarvisCommands(
    private val bot: KBot,
    private val cfg: AppConfig,
    private val manifest: ProjectsManifest,
) : CommandGroup(bot) {
    @Volatile
    private var session: VoiceSessionController? = null

    private fun checkAccess(event: SlashCommandInteractionEvent): Boolean {
        val member = event.member ?: return false
        val roleIds = member.roles.map { it.id }
        if (event.user.id == cfg.ownerUserId || cfg.jarvisAccessRoleId in roleIds) return true
        event.reply("Jarvis Access is required.").setEphemeral(true).queue()
        return false
    }

    @SlashCommand(name = "join", description = "Invite Jarvis (Kobalt) to your voice channel")
    @SlashOption(name = "project", description = "Project slug (default: waybill)", required = false, type = OptionType.STRING)
    fun join(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        if (session?.getStatus()?.active == true) {
            event.reply("Jarvis is already in a session.").setEphemeral(true).queue()
            return
        }
        val vc = event.member?.voiceState?.channel as? VoiceChannel
        if (vc == null) {
            event.reply("Join a voice channel first.").setEphemeral(true).queue()
            return
        }
        val slug = event.getOption("project")?.asString ?: cfg.defaultProjectSlug
        val profile = manifest.projects[slug]
        if (profile == null) {
            event.reply("Unknown project `$slug`.").setEphemeral(true).queue()
            return
        }
        event.deferReply(true).queue { hook ->
            val ctrl = VoiceSessionController(cfg)
            session = ctrl
            try {
                ctrl.start(vc, profile)
                hook.editOriginal("Listening in **${vc.name}** for `$slug`.").queue()
            } catch (e: Exception) {
                ctrl.stop()
                session = null
                hook.editOriginal("Failed to start session: ${e.message}").queue()
            }
        }
    }

    @SlashCommand(name = "leave", description = "Leave the voice channel and stop Jarvis")
    fun leave(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val current = session
        if (current == null || !current.getStatus().active) {
            event.reply("Jarvis is idle.").setEphemeral(true).queue()
            return
        }
        session = null
        current.stop()
        event.reply("Left the voice channel.").setEphemeral(true).queue()
    }

    @SlashCommand(name = "jarvis-status", description = "Check the current Jarvis session")
    fun status(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val s = session?.getStatus()
        if (s == null || !s.active) {
            event.reply("Jarvis is idle.").setEphemeral(true).queue()
            return
        }
        val summary = listOf(
            s.project ?: "?",
            "${s.uptimeSec}s",
            "${s.passiveChunks} chunks",
            "${s.commandsHandled} cmds via ${s.commandProvider.wireName}",
            if (s.wakeWord) "Local wake ON" else "Wake OFF",
            if (s.seriousMode) "Serious Mode" else "Silly Mode",
            if (s.voiceEnabled) "Voice ON (${s.voicePreset.label})" else "Voice OFF",
        ).joinToString(" · ")
        event.reply(summary).setEphemeral(true).queue()
    }

    @SlashCommand(name = "jarvis-voice", description = "Toggle Gigi <-> Giga Chad or mute/unmute VC voice")
    @SlashOption(
        name = "preset",
        description = "Voice persona (omit both options to toggle Gigi <-> Giga Chad)",
        required = false,
        type = OptionType.STRING,
        choices = ["gigi", "gigachad"],
    )
    @SlashOption(name = "enabled", description = "Turn voice output on or off", required = false, type = OptionType.BOOLEAN)
    fun voice(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val current = session ?: return event.reply("Jarvis is idle.").setEphemeral(true).queue()
        val presetOpt = VoicePreset.fromKey(event.getOption("preset")?.asString)
        val enabledOpt = event.getOption("enabled")?.asBoolean
        val msg = when {
            presetOpt != null -> {
                val p = current.setVoicePreset(presetOpt)
                val on = current.setVoiceEnabled(enabledOpt ?: true)
                if (on) "Jarvis voice switched to **${p.label}**." else "Voice preset set to **${p.label}** (muted)."
            }
            enabledOpt != null -> {
                val on = current.setVoiceEnabled(enabledOpt)
                if (on) "Voice output enabled (**${current.getStatus().voicePreset.label}**)." else "Voice output muted."
            }
            else -> {
                val p = current.setVoicePreset(null)
                val on = current.setVoiceEnabled(true)
                if (on) "Jarvis voice toggled to **${p.label}**." else "Voice preset set to **${p.label}** (TTS unavailable)."
            }
        }
        event.reply(msg).setEphemeral(true).queue()
    }

    @SlashCommand(name = "jarvis-stt", description = "Switch Hey Jarvis STT between local Parakeet and ElevenLabs")
    @SlashOption(
        name = "mode",
        description = "STT backend (omit to toggle)",
        required = false,
        type = OptionType.STRING,
        choices = ["local", "elevenlabs"],
    )
    fun stt(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val current = session ?: return event.reply("Jarvis is idle.").setEphemeral(true).queue()
        val provider = current.setCommandSttMode(event.getOption("mode")?.asString)
        val msg = if (provider == SttProvider.ELEVENLABS) {
            "Hey Jarvis commands switched to **ElevenLabs Scribe v2** (Arabic + English + any language)."
        } else {
            "Hey Jarvis commands switched to **local Parakeet** (English, $0)."
        }
        event.reply(msg).setEphemeral(true).queue()
    }

    @SlashCommand(name = "jarvis-mode", description = "Toggle Serious Mode (work + transcription) vs Silly Mode")
    @SlashOption(
        name = "mode",
        description = "Mode (omit to toggle)",
        required = false,
        type = OptionType.STRING,
        choices = ["serious", "silly"],
    )
    fun mode(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val current = session ?: return event.reply("Jarvis is idle.").setEphemeral(true).queue()
        val raw = event.getOption("mode")?.asString
        val serious = current.setSeriousMode(when (raw) { "serious" -> true; "silly" -> false; else -> null })
        val msg = if (serious) {
            "Switched to **Serious Mode** — work focus and passive chunk transcription are ON."
        } else {
            "Switched to **Silly Mode** — relaxed personality ON, passive chunk transcription stopped."
        }
        event.reply(msg).setEphemeral(true).queue()
    }

    @SlashCommand(name = "jarvis-approve", description = "Approve a pending Discord action as owner")
    fun approve(event: SlashCommandInteractionEvent) {
        if (event.user.id != cfg.ownerUserId) {
            event.reply("Owner only.").setEphemeral(true).queue()
            return
        }
        val current = session ?: return event.reply("Jarvis is idle.").setEphemeral(true).queue()
        event.deferReply(true).queue { hook ->
            hook.editOriginal(current.approvePendingAction(event.user.id)).queue()
        }
    }

    /**
     * Kobalt KButton dogfood showcase: live interactive control panel for toggling Voice, Mode, STT, and Mute!
     */
    @SlashCommand(name = "jarvis-panel", description = "Open interactive Kobalt KButton controls for Jarvis")
    fun panel(event: SlashCommandInteractionEvent) {
        if (!checkAccess(event)) return
        val current = session ?: return event.reply("Jarvis is idle. Run `/join` first.").setEphemeral(true).queue()
        val owner = event.user.id
        val nonce = UUID.randomUUID().toString().take(8)
        val timeout = 10 * 60_000L

        val voiceBtn = object : KButton(
            id = "jarvis-voice-$nonce",
            label = "Toggle Voice (Gigi / Giga Chad)",
            ownerId = owner,
            timeoutMillis = timeout,
            style = ButtonStyle.PRIMARY,
        ) {
            override fun onClick(e: ButtonInteractionEvent) {
                val p = current.setVoicePreset(null)
                current.setVoiceEnabled(true)
                e.reply("Voice switched to **${p.label}**.").setEphemeral(true).queue()
            }
        }

        val modeBtn = object : KButton(
            id = "jarvis-mode-$nonce",
            label = "Toggle Serious / Silly",
            ownerId = owner,
            timeoutMillis = timeout,
            style = ButtonStyle.SECONDARY,
        ) {
            override fun onClick(e: ButtonInteractionEvent) {
                val serious = current.setSeriousMode(null)
                e.reply(if (serious) "Switched to **Serious Mode**." else "Switched to **Silly Mode** (passive STT OFF).")
                    .setEphemeral(true)
                    .queue()
            }
        }

        val sttBtn = object : KButton(
            id = "jarvis-stt-$nonce",
            label = "Toggle Local / ElevenLabs STT",
            ownerId = owner,
            timeoutMillis = timeout,
            style = ButtonStyle.SECONDARY,
        ) {
            override fun onClick(e: ButtonInteractionEvent) {
                val p = current.setCommandSttMode(null)
                e.reply("Command STT switched to **${p.wireName}**.").setEphemeral(true).queue()
            }
        }

        val muteBtn = object : KButton(
            id = "jarvis-mute-$nonce",
            label = "Mute / Unmute Voice",
            ownerId = owner,
            timeoutMillis = timeout,
            style = ButtonStyle.DANGER,
        ) {
            override fun onClick(e: ButtonInteractionEvent) {
                val on = current.setVoiceEnabled(null)
                e.reply(if (on) "Voice **ON**." else "Voice **MUTED**.").setEphemeral(true).queue()
            }
        }

        event.reply("**Jarvis Control Panel** (active for 10 min):")
            .addComponents(ActionRow.of(voiceBtn.toButton(), modeBtn.toButton(), sttBtn.toButton(), muteBtn.toButton()))
            .setEphemeral(true)
            .queue()
    }

    fun shutdown() {
        session?.stop()
        session = null
    }
}
