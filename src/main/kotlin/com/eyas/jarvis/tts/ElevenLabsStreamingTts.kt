package com.eyas.jarvis.tts

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import net.dv8tion.jda.api.audio.AudioSendHandler
import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.time.Duration
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

enum class VoicePreset(
    val key: String,
    val label: String,
    val voiceId: String,
    val stability: Double,
    val similarityBoost: Double,
    val monotone: Boolean,
) {
    GIGI(
        key = "gigi",
        label = "Gigi (cute & emotive)",
        voiceId = "n7Wi4g1bhpw4Bs8HK5ph",
        stability = 0.5,
        similarityBoost = 0.78,
        monotone = false,
    ),
    GIGACHAD(
        key = "gigachad",
        label = "Giga Chad (deep monotone)",
        voiceId = "dT6sKgPdhCdttFiM2eHs", // Russell — commanding low bass monotone
        stability = 1.0,
        similarityBoost = 0.88,
        monotone = true,
    ),
    ;

    companion object {
        fun fromKey(raw: String?): VoicePreset? =
            when (raw?.trim()?.lowercase()) {
                "gigi" -> GIGI
                "gigachad" -> GIGACHAD
                else -> null
            }
    }
}

private val CODE_BLOCK_RE = Regex("```[\\s\\S]*?```")
private val USER_MENTION_RE = Regex("<@!?(\\d+)>")
private val ROLE_MENTION_RE = Regex("<@&\\d+>")
private val CHAN_MENTION_RE = Regex("<#\\d+>")
private val MD_LINK_RE = Regex("\\[([^\\]]+)]\\((https?://[^)]+)\\)")
private val URL_RE = Regex("https?://\\S+")
private val MD_CHARS_RE = Regex("[*_`~>]")
private val MONOTONE_TAG_RE = Regex("\\s*\\[[^\\]]{1,32}]\\s*")
private val MULTI_SPACE_RE = Regex("\\s+")

fun cleanForElevenLabsTts(
    text: String,
    memberNames: Map<String, String> = emptyMap(),
    monotone: Boolean = false,
): String {
    var out = text
        .replace(CODE_BLOCK_RE, " ")
        .replace(USER_MENTION_RE) { m -> memberNames[m.groupValues[1]].orEmpty() }
        .replace(ROLE_MENTION_RE, "team")
        .replace(CHAN_MENTION_RE, "channel")
        .replace(MD_LINK_RE, "$1")
        .replace(URL_RE, " ")
        .replace(MD_CHARS_RE, "")
    if (monotone) {
        out = out.replace(MONOTONE_TAG_RE, " ").replace(Regex("!+"), ".")
    }
    return out.replace(MULTI_SPACE_RE, " ").trim().take(800)
}

/**
 * Upsamples 24 kHz 16-bit signed LITTLE-ENDIAN mono PCM (from ElevenLabs pcm_24000)
 * into 48 kHz 16-bit signed BIG-ENDIAN stereo PCM (required by JDA AudioSendHandler).
 */
class Pcm24kMonoLeTo48kStereoBe {
    private var leftover: ByteArray = ByteArray(0)
    private var prevSample: Int? = null

    fun process(chunk: ByteArray): ByteArray {
        val data = if (leftover.isNotEmpty()) leftover + chunk else chunk
        val usable = data.size - (data.size % 2)
        leftover = if (usable < data.size) data.copyOfRange(usable, data.size) else ByteArray(0)
        val count = usable / 2
        if (count == 0) return ByteArray(0)

        val inBuf = ByteBuffer.wrap(data, 0, usable).order(ByteOrder.LITTLE_ENDIAN)
        val frames = ArrayList<Int>(count * 2)
        for (i in 0 until count) {
            val sample = inBuf.getShort(i * 2).toInt()
            val prev = prevSample
            if (prev != null) {
                val mid = ((prev + sample) / 2.0).roundToInt()
                frames.add(prev)
                frames.add(mid)
            }
            prevSample = sample
        }
        return encodeStereoBe(frames)
    }

    fun flush(): ByteArray {
        val prev = prevSample ?: return ByteArray(0)
        prevSample = null
        leftover = ByteArray(0)
        return encodeStereoBe(listOf(prev, prev))
    }

    private fun encodeStereoBe(samples: List<Int>): ByteArray {
        if (samples.isEmpty()) return ByteArray(0)
        val out = ByteArray(samples.size * 4)
        val outBuf = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
        for (i in samples.indices) {
            val s = samples[i].coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
            outBuf.putShort(i * 4, s)
            outBuf.putShort(i * 4 + 2, s)
        }
        return out
    }
}

@Serializable
private data class VoiceSettingsBody(
    val stability: Double,
    val similarity_boost: Double,
)

@Serializable
private data class TtsRequestBody(
    val text: String,
    val model_id: String,
    val voice_settings: VoiceSettingsBody,
)

data class TtsSpeakResult(
    val spoken: Boolean,
    val ttfbMs: Long,
)

/**
 * Direct-streaming ElevenLabs TTS wired directly into JDA's AudioSendHandler (20 ms 48 kHz stereo BE PCM frames).
 */
class ElevenLabsStreamingTts(
    private val apiKey: String?,
    private val modelId: String = "eleven_v3",
    initialPreset: VoicePreset = VoicePreset.GIGI,
    private val http: HttpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build(),
) : AudioSendHandler {
    private val json = Json { encodeDefaults = true }
    private val frameQueue = ConcurrentLinkedQueue<ByteArray>()
    private val speakingFlag = AtomicBoolean(false)
    private val cancelledFlag = AtomicBoolean(false)
    private val frameAccumulator = ByteArrayOutputStream()

    @Volatile
    private var preset: VoicePreset = initialPreset

    val available: Boolean get() = !apiKey.isNullOrBlank()
    val speaking: Boolean get() = speakingFlag.get() || frameQueue.isNotEmpty()

    fun getVoicePreset(): VoicePreset = preset

    fun setVoicePreset(next: VoicePreset): VoicePreset {
        preset = next
        return preset
    }

    fun toggleVoicePreset(): VoicePreset =
        setVoicePreset(if (preset == VoicePreset.GIGI) VoicePreset.GIGACHAD else VoicePreset.GIGI)

    fun stopSpeaking() {
        cancelledFlag.set(true)
        frameQueue.clear()
        synchronized(frameAccumulator) { frameAccumulator.reset() }
        speakingFlag.set(false)
    }

    fun speak(text: String, memberNames: Map<String, String> = emptyMap()): TtsSpeakResult {
        val key = apiKey ?: return TtsSpeakResult(false, 0)
        val p = preset
        val cleaned = cleanForElevenLabsTts(text, memberNames, p.monotone)
        if (cleaned.isEmpty()) return TtsSpeakResult(false, 0)

        stopSpeaking()
        cancelledFlag.set(false)
        speakingFlag.set(true)
        val t0 = System.currentTimeMillis()
        try {
            val qs = if (modelId == "eleven_v3") "output_format=pcm_24000" else "output_format=pcm_24000&optimize_streaming_latency=3"
            val url = "https://api.elevenlabs.io/v1/text-to-speech/${p.voiceId}/stream?$qs"
            val payload = json.encodeToString(
                TtsRequestBody.serializer(),
                TtsRequestBody(cleaned, modelId, VoiceSettingsBody(p.stability, p.similarityBoost)),
            )
            val req = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(30))
                .header("xi-api-key", key)
                .header("Content-Type", "application/json")
                .header("Accept", "audio/pcm")
                .POST(HttpRequest.BodyPublishers.ofString(payload))
                .build()

            val res = http.send(req, HttpResponse.BodyHandlers.ofInputStream())
            val ttfb = System.currentTimeMillis() - t0
            if (res.statusCode() !in 200..299) {
                val err = res.body().bufferedReader().readText().take(240)
                System.err.println("[Jarvis TTS] ElevenLabs HTTP ${res.statusCode()}: $err")
                speakingFlag.set(false)
                return TtsSpeakResult(false, ttfb)
            }

            val upsampler = Pcm24kMonoLeTo48kStereoBe()
            val buf = ByteArray(4096)
            res.body().use { input ->
                while (!cancelledFlag.get()) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) {
                        enqueueStereoPcm(upsampler.process(buf.copyOf(n)))
                    }
                }
            }
            if (!cancelledFlag.get()) {
                enqueueStereoPcm(upsampler.flush(), padFinalFrame = true)
                // Wait until JDA drains the queued 20 ms frames
                while (!cancelledFlag.get() && frameQueue.isNotEmpty()) {
                    Thread.sleep(20)
                }
            }
            return TtsSpeakResult(!cancelledFlag.get(), ttfb)
        } catch (e: Exception) {
            System.err.println("[Jarvis TTS] Stream error: ${e.message}")
            return TtsSpeakResult(false, System.currentTimeMillis() - t0)
        } finally {
            speakingFlag.set(false)
        }
    }

    private fun enqueueStereoPcm(pcm48kBe: ByteArray, padFinalFrame: Boolean = false) {
        if (pcm48kBe.isEmpty() && !padFinalFrame) return
        synchronized(frameAccumulator) {
            if (pcm48kBe.isNotEmpty()) frameAccumulator.write(pcm48kBe)
            var bytes = frameAccumulator.toByteArray()
            var offset = 0
            while (bytes.size - offset >= FRAME_BYTES_20MS) {
                frameQueue.add(bytes.copyOfRange(offset, offset + FRAME_BYTES_20MS))
                offset += FRAME_BYTES_20MS
            }
            frameAccumulator.reset()
            val rem = bytes.size - offset
            if (rem > 0) {
                if (padFinalFrame) {
                    val padded = ByteArray(FRAME_BYTES_20MS)
                    System.arraycopy(bytes, offset, padded, 0, rem)
                    frameQueue.add(padded)
                } else {
                    frameAccumulator.write(bytes, offset, rem)
                }
            }
        }
    }

    override fun canProvide(): Boolean = frameQueue.isNotEmpty()

    override fun provide20MsAudio(): ByteBuffer? {
        val frame = frameQueue.poll() ?: return null
        return ByteBuffer.wrap(frame)
    }

    override fun isOpus(): Boolean = false

    companion object {
        const val FRAME_BYTES_20MS = 3840 // 48000 Hz * 2 ch * 2 bytes * 20 ms / 1000
    }
}
