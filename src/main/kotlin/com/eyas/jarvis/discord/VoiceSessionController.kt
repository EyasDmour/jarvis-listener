package com.eyas.jarvis.discord

import com.eyas.jarvis.agy.AgyBridge
import com.eyas.jarvis.agy.DiscordContext
import com.eyas.jarvis.agy.DiscordMemberInfo
import com.eyas.jarvis.agy.JarvisDecision
import com.eyas.jarvis.agy.MistakeCooldown
import com.eyas.jarvis.agy.PendingApproval
import com.eyas.jarvis.audio.SoftSilenceTrimmer
import com.eyas.jarvis.audio.SpeakerInfo
import com.eyas.jarvis.audio.SpeakerPreRollBuffer
import com.eyas.jarvis.audio.WakeWordDetector
import com.eyas.jarvis.audio.downsample48kStereoBeTo16kMonoLe
import com.eyas.jarvis.audio.formatTimeline
import com.eyas.jarvis.audio.frameRmsLe
import com.eyas.jarvis.config.AppConfig
import com.eyas.jarvis.config.ProjectProfile
import com.eyas.jarvis.config.SttProvider
import com.eyas.jarvis.stt.StreamingSttSession
import com.eyas.jarvis.stt.SttRouter
import com.eyas.jarvis.tts.ElevenLabsStreamingTts
import com.eyas.jarvis.tts.VoicePreset
import net.dv8tion.jda.api.audio.AudioReceiveHandler
import net.dv8tion.jda.api.audio.UserAudio
import net.dv8tion.jda.api.entities.channel.concrete.VoiceChannel
import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

private val EMOTION_TAG_RE = Regex(
    "\\s*\\[(?:sighs?|breathes?|giggles?|laughs?|chuckles?|excited|bored|whispers?|gasps?|pauses?|sarcastic|amused|playful|teasing|yawns?|groans?|snickers?|clears throat)]\\s*",
    RegexOption.IGNORE_CASE,
)

fun stripEmotionTags(text: String): String =
    text
        .replace(EMOTION_TAG_RE, " ")
        .replace(Regex("\\s+([,.;!?])"), "$1")
        .replace(Regex("\\s{2,}"), " ")
        .trim()

data class SessionStatus(
    val active: Boolean,
    val project: String?,
    val uptimeSec: Long,
    val passiveChunks: Int,
    val commandsHandled: Int,
    val commandProvider: SttProvider,
    val wakeWord: Boolean,
    val voiceEnabled: Boolean,
    val voicePreset: VoicePreset,
    val seriousMode: Boolean,
)

private data class ActiveCapture(
    val userId: String,
    val stream: StreamingSttSession,
    val triggeredAtMs: Long,
    val wakeScore: Double?,
    @Volatile var hasSpeech: Boolean = false,
    @Volatile var silenceTask: ScheduledFuture<*>? = null,
    @Volatile var capTask: ScheduledFuture<*>? = null,
)

class VoiceSessionController(
    private val cfg: AppConfig,
) : AudioReceiveHandler {
    private val preRoll = SpeakerPreRollBuffer()
    private val trimmer = SoftSilenceTrimmer()
    private val wake = WakeWordDetector()
    private val router = SttRouter(cfg)
    private val tts = ElevenLabsStreamingTts(
        apiKey = cfg.elevenLabsApiKey,
        modelId = cfg.elevenLabsTtsModel,
        initialPreset = if (cfg.elevenLabsVoiceId == VoicePreset.GIGACHAD.voiceId) VoicePreset.GIGACHAD else VoicePreset.GIGI,
    )
    private val bridge = AgyBridge(
        model = cfg.agyModel,
        effort = cfg.agyEffort,
        kbPath = cfg.kbPath,
        maxTurns = cfg.agyMaxTurns,
    )
    private val cooldown = MistakeCooldown()
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "jarvis-worker").apply { isDaemon = true } }
    private val scheduler = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "jarvis-timer").apply { isDaemon = true } }

    @Volatile private var channel: VoiceChannel? = null
    @Volatile private var project: ProjectProfile? = null
    @Volatile private var startedAtMs: Long = 0L
    @Volatile private var voiceEnabled: Boolean = cfg.ttsEnabled
    @Volatile private var seriousMode: Boolean = true
    @Volatile private var capture: ActiveCapture? = null
    @Volatile private var pendingApproval: Pair<PendingApproval, Long>? = null

    private val closing = AtomicBoolean(false)
    private val passiveChunks = AtomicInteger(0)
    private val commandsHandled = AtomicInteger(0)

    fun hasAccess(userId: String, roleIds: Collection<String>): Boolean =
        userId == cfg.ownerUserId || cfg.jarvisAccessRoleId in roleIds

    fun isOwner(userId: String): Boolean = userId == cfg.ownerUserId

    fun getStatus(): SessionStatus =
        SessionStatus(
            active = startedAtMs > 0L && !closing.get(),
            project = project?.slug,
            uptimeSec = if (startedAtMs > 0L) (System.currentTimeMillis() - startedAtMs) / 1000L else 0L,
            passiveChunks = passiveChunks.get(),
            commandsHandled = commandsHandled.get(),
            commandProvider = router.getCommandProvider(),
            wakeWord = wake.available,
            voiceEnabled = voiceEnabled && tts.available,
            voicePreset = tts.getVoicePreset(),
            seriousMode = seriousMode,
        )

    fun setVoiceEnabled(enabled: Boolean? = null): Boolean {
        val next = enabled ?: !voiceEnabled
        voiceEnabled = next
        if (!next) tts.stopSpeaking()
        return voiceEnabled && tts.available
    }

    fun setVoicePreset(preset: VoicePreset? = null): VoicePreset =
        if (preset != null) tts.setVoicePreset(preset) else tts.toggleVoicePreset()

    fun setCommandSttMode(mode: String? = null): SttProvider {
        val target = when (mode?.lowercase()) {
            "local" -> SttProvider.VOXTYPE_PARAKEET
            "elevenlabs" -> SttProvider.ELEVENLABS
            else -> if (router.getCommandProvider() == SttProvider.ELEVENLABS) SttProvider.VOXTYPE_PARAKEET else SttProvider.ELEVENLABS
        }
        return router.setCommandProvider(target)
    }

    fun setSeriousMode(serious: Boolean? = null): Boolean {
        val next = serious ?: !seriousMode
        if (next == seriousMode) return next
        seriousMode = next
        if (!next) {
            trimmer.reset()
            println("[Jarvis MODE] switched to SILLY mode (passive chunk transcription stopped)")
        } else {
            println("[Jarvis MODE] switched to SERIOUS mode (passive chunk transcription active)")
        }
        return seriousMode
    }

    fun start(voiceChannel: VoiceChannel, baseProject: ProjectProfile) {
        require(startedAtMs == 0L) { "Session already started" }
        startedAtMs = System.currentTimeMillis()
        channel = voiceChannel
        val allowed = (baseProject.allowedDiscordChannels + voiceChannel.id).distinct()
        val scopedProject = baseProject.copy(allowedDiscordChannels = allowed)
        project = scopedProject

        wake.setOnTrigger { userId, score -> onWakeTrigger(userId, score) }
        val wakeReady = wake.start()
        println("[Jarvis] openWakeWord ready=$wakeReady")

        bridge.startSession(scopedProject)

        // Ensure all guild members are cached before opening voice so ChannelAwareDaveSessionFactory
        // sees every pre-existing participant in the voice channel for libdave MLS Welcome verification.
        runCatching { voiceChannel.guild.loadMembers().get() }

        val audioManager = voiceChannel.guild.audioManager
        audioManager.sendingHandler = tts
        audioManager.receivingHandler = this
        audioManager.isSelfDeafened = false
        audioManager.isSelfMuted = false
        audioManager.openAudioConnection(voiceChannel)

        postChat("Jarvis (Kobalt) is listening in **${voiceChannel.name}** for `${scopedProject.slug}`. Use `/jarvis-panel` for live buttons or `/leave` to stop.")
    }

    override fun canReceiveUser(): Boolean = !closing.get()

    override fun handleUserAudio(userAudio: UserAudio) {
        if (closing.get()) return
        val user = userAudio.user
        if (user.isBot) return
        val ch = channel ?: return
        val member = ch.guild.getMember(user)
        val roleIds = member?.roles?.map { it.id }.orEmpty()
        val allowed = hasAccess(user.id, roleIds)
        val speaker = SpeakerInfo(
            userId = user.id,
            displayName = member?.effectiveName ?: user.effectiveName,
            hasJarvisAccess = allowed,
            isOwner = isOwner(user.id),
        )

        val pcm16kLe = downsample48kStereoBeTo16kMonoLe(userAudio.getAudioData(1.0))
        preRoll.push(user.id, pcm16kLe)

        val active = capture
        if (active != null && active.userId == user.id) {
            if (!allowed) {
                finishCapture(cancel = true)
                return
            }
            active.stream.writePcm(pcm16kLe)
            if (frameRmsLe(pcm16kLe) > 400.0) {
                active.hasSpeech = true
                resetSilenceTimer(active, cfg.commandSilenceMs)
            }
            return
        }

        if (allowed) {
            wake.feedSpeakerPcm(user.id, pcm16kLe)
        }

        if (seriousMode) {
            val flush = trimmer.push(pcm16kLe, speaker)
            if (flush != null) {
                worker.submit { handlePassiveFlush(flush.wavPath, formatTimeline(flush.spans)) }
            }
        }
    }

    private fun onWakeTrigger(userId: String, score: Double) {
        if (closing.get() || capture != null) return
        val ch = channel ?: return
        val member = ch.guild.getMemberById(userId)
        val roleIds = member?.roles?.map { it.id }.orEmpty()
        if (!hasAccess(userId, roleIds)) return

        val stream = router.openCommandStream()
        val pre = preRoll.getPreRoll(userId, cfg.commandPrerollMs)
        if (pre.isNotEmpty()) stream.writePcm(pre)

        val active = ActiveCapture(
            userId = userId,
            stream = stream,
            triggeredAtMs = System.currentTimeMillis(),
            wakeScore = score,
        )
        capture = active
        resetSilenceTimer(active, cfg.commandInitialSilenceMs)
        active.capTask = scheduler.schedule({ finishCapture(false) }, 30, TimeUnit.SECONDS)
    }

    private fun resetSilenceTimer(active: ActiveCapture, delayMs: Long) {
        active.silenceTask?.cancel(false)
        active.silenceTask = scheduler.schedule({ finishCapture(false) }, delayMs, TimeUnit.MILLISECONDS)
    }

    @Synchronized
    private fun finishCapture(cancel: Boolean) {
        val active = capture ?: return
        capture = null
        active.silenceTask?.cancel(false)
        active.capTask?.cancel(false)
        if (cancel) {
            active.stream.abort()
            return
        }
        val endedAt = System.currentTimeMillis()
        worker.submit {
            val sttRes = active.stream.end()
            val text = sttRes.text.trim()
            if (text.isEmpty()) return@submit
            commandsHandled.incrementAndGet()
            val tAgy = System.currentTimeMillis()
            val decision = bridge.sendTurn(
                type = "COMMAND",
                content = text,
                speakerId = active.userId,
                isOwner = isOwner(active.userId),
                isSpeakingNow = tts.speaking,
                voicePreset = tts.getVoicePreset().key,
                seriousMode = seriousMode,
                discordContext = buildDiscordContext(),
            )
            val agyMs = System.currentTimeMillis() - tAgy
            applyDecision(decision, isCommand = true)
            println(
                "[Jarvis CMD] stt=${sttRes.latencyMs}ms (${sttRes.provider.wireName}) agy=${agyMs}ms " +
                    "total=${System.currentTimeMillis() - endedAt}ms | \"$text\" -> ${decision.kind}",
            )
        }
    }

    private fun handlePassiveFlush(wavPath: java.nio.file.Path, timeline: String) {
        try {
            if (!seriousMode || closing.get()) return
            val res = router.transcribePassive(wavPath)
            passiveChunks.incrementAndGet()
            if (res.text.isBlank()) return
            val decision = bridge.sendTurn(
                type = "TRANSCRIPT_CHUNK",
                content = "{\"timeline\":${escapeJson(timeline)},\"text\":${escapeJson(res.text)}}",
                isSpeakingNow = tts.speaking,
                voicePreset = tts.getVoicePreset().key,
                seriousMode = seriousMode,
                discordContext = buildDiscordContext(),
            )
            applyDecision(decision, isCommand = false)
        } finally {
            Files.deleteIfExists(wavPath)
        }
    }

    private fun applyDecision(d: JarvisDecision, isCommand: Boolean) {
        if (d.interruptAudio == true) tts.stopSpeaking()
        when (d.modeChange) {
            "silly" -> setSeriousMode(false)
            "serious" -> setSeriousMode(true)
        }
        when (d.kind) {
            "approval_needed" -> {
                val approval = d.pendingApproval ?: return
                pendingApproval = approval to (System.currentTimeMillis() + 120_000L)
                postChat("Owner approval needed within 2 minutes for `${approval.tool}`: ${approval.summary}\nUse `/jarvis-approve`.")
                speakIfEnabled("Owner approval needed. Use slash jarvis approve.")
            }
            "answer", "mistake_flag" -> {
                val chat = d.replyInChat?.takeIf { it.isNotBlank() } ?: return
                if (!isCommand && !cooldown.shouldAllow(d.topicKey ?: chat)) return
                postChat(chat)
                speakIfEnabled(d.spokenReply?.takeIf { it.isNotBlank() } ?: chat)
            }
        }
    }

    fun approvePendingAction(actorUserId: String): String {
        if (!isOwner(actorUserId)) return "Owner only."
        val entry = pendingApproval ?: return "No pending action to approve."
        pendingApproval = null
        val (approval, expiresAt) = entry
        if (System.currentTimeMillis() > expiresAt) return "Pending action expired."
        val res = bridge.sendTurn(
            type = "COMMAND",
            content = "Execute only the exact approved action once.",
            speakerId = actorUserId,
            isOwner = false,
            voicePreset = tts.getVoicePreset().key,
            seriousMode = seriousMode,
            discordContext = buildDiscordContext(),
            approvedActionToken = approval,
        )
        return res.replyInChat ?: "Execution was not confirmed."
    }

    private fun speakIfEnabled(text: String) {
        if (!voiceEnabled || !tts.available || closing.get()) return
        val names = channel?.guild?.members?.associate { it.id to it.effectiveName }.orEmpty()
        tts.speak(text, names)
    }

    private fun postChat(text: String) {
        if (closing.get()) return
        val clean = stripEmotionTags(text).lines().take(4).joinToString("\n").take(2000)
        if (clean.isEmpty()) return
        channel?.sendMessage(clean)?.setSuppressEmbeds(true)?.queue()
    }

    private fun buildDiscordContext(): DiscordContext? {
        val ch = channel ?: return null
        val members = ch.guild.members
            .filter { !it.user.isBot }
            .map { DiscordMemberInfo(it.id, it.effectiveName, it.user.name) }
        return DiscordContext(ch.guild.id, ch.id, ch.name, members)
    }

    private fun escapeJson(s: String): String =
        "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""

    fun stop() {
        if (!closing.compareAndSet(false, true)) return
        finishCapture(cancel = true)
        tts.stopSpeaking()
        wake.stop()
        channel?.guild?.audioManager?.let { am ->
            am.sendingHandler = null
            am.receivingHandler = null
            am.closeAudioConnection()
        }
        trimmer.reset()
        preRoll.clear()
        bridge.close()
        scheduler.shutdownNow()
        worker.shutdownNow()
        startedAtMs = 0L
    }
}
