package com.eyas.jarvis.audio

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt
import kotlin.math.sqrt

const val BYTES_PER_MS_16K_MONO = 32 // 16000 Hz * 2 bytes / 1000 ms

data class SpeakerInfo(
    val userId: String,
    val displayName: String,
    val hasJarvisAccess: Boolean,
    val isOwner: Boolean,
)

data class SpeakerSpan(
    val userId: String,
    val displayName: String,
    val hasJarvisAccess: Boolean,
    val isOwner: Boolean,
    var startSec: Double,
    var endSec: Double,
)

/**
 * Converts JDA's 48 kHz 16-bit signed BIG-ENDIAN stereo PCM (3840 bytes per 20 ms)
 * into 16 kHz 16-bit signed LITTLE-ENDIAN mono PCM (640 bytes per 20 ms).
 */
fun downsample48kStereoBeTo16kMonoLe(pcm48kBe: ByteArray): ByteArray {
    val outSamples = pcm48kBe.size / 12 // 3 stereo frames (12 bytes) -> 1 mono sample (2 bytes)
    val out = ByteArray(outSamples * 2)
    val inBuf = ByteBuffer.wrap(pcm48kBe).order(ByteOrder.BIG_ENDIAN)
    val outBuf = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
    for (i in 0 until outSamples) {
        var sum = 0
        val base = i * 12
        for (j in 0 until 6) {
            sum += inBuf.getShort(base + j * 2).toInt()
        }
        val avg = (sum / 6.0).roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
        outBuf.putShort(i * 2, avg.toShort())
    }
    return out
}

/**
 * Computes RMS amplitude of 16-bit signed LITTLE-ENDIAN mono PCM.
 */
fun frameRmsLe(pcm16kLe: ByteArray): Double {
    val samples = pcm16kLe.size / 2
    if (samples == 0) return 0.0
    val buf = ByteBuffer.wrap(pcm16kLe).order(ByteOrder.LITTLE_ENDIAN)
    var sumSq = 0.0
    for (i in 0 until samples) {
        val s = buf.getShort(i * 2).toDouble()
        sumSq += s * s
    }
    return sqrt(sumSq / samples)
}

/**
 * Writes 16 kHz mono 16-bit signed little-endian PCM to a temp WAV file.
 */
fun writeTempWav16kMono(pcm16kLe: ByteArray): Path {
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray(Charsets.US_ASCII))
        putInt(36 + pcm16kLe.size)
        put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
        putInt(16) // PCM fmt chunk size
        putShort(1) // PCM format
        putShort(1) // mono
        putInt(16_000) // sample rate
        putInt(32_000) // byte rate
        putShort(2) // block align
        putShort(16) // bits per sample
        put("data".toByteArray(Charsets.US_ASCII))
        putInt(pcm16kLe.size)
    }.array()
    val tmpDir = Path.of(System.getProperty("java.io.tmpdir"))
    val outFile = tmpDir.resolve("jarvis-${UUID.randomUUID()}.wav")
    Files.write(outFile, header + pcm16kLe)
    return outFile
}

class SpeakerPreRollBuffer(private val maxBytes: Int = 500 * BYTES_PER_MS_16K_MONO) {
    private val buffers = ConcurrentHashMap<String, ByteArray>()

    fun push(userId: String, pcm16kLe: ByteArray) {
        buffers.compute(userId) { _, existing ->
            val combined = if (existing == null) pcm16kLe else existing + pcm16kLe
            if (combined.size > maxBytes) {
                combined.copyOfRange(combined.size - maxBytes, combined.size)
            } else {
                combined
            }
        }
    }

    fun getPreRoll(userId: String, ms: Int): ByteArray {
        if (ms <= 0) return ByteArray(0)
        val data = buffers[userId] ?: return ByteArray(0)
        val want = (ms * BYTES_PER_MS_16K_MONO).coerceAtMost(data.size)
        return data.copyOfRange(data.size - want, data.size)
    }

    fun clear() = buffers.clear()
}

data class PassiveChunkFlush(
    val wavPath: Path,
    val speechMs: Long,
    val spans: List<SpeakerSpan>,
)

class SoftSilenceTrimmer(
    private val rmsThreshold: Double = 300.0,
    private val minFlushSpeechMs: Long = 45_000L,
    private val naturalPauseMs: Long = 2_500L,
    private val maxChunkSpeechMs: Long = 120_000L,
) {
    private val pcmOut = ByteArrayOutputStream()
    private val spans = mutableListOf<SpeakerSpan>()
    private var speechMs = 0L
    private var totalMs = 0L
    private var pauseMs = 0L

    @Synchronized
    fun push(pcm16kLe: ByteArray, speaker: SpeakerInfo): PassiveChunkFlush? {
        val ms = (pcm16kLe.size / BYTES_PER_MS_16K_MONO).toLong()
        if (ms <= 0) return null
        val active = frameRmsLe(pcm16kLe) >= rmsThreshold
        if (active) {
            val startSec = totalMs / 1000.0
            val endSec = (totalMs + ms) / 1000.0
            val last = spans.lastOrNull()
            if (last != null && last.userId == speaker.userId && startSec - last.endSec <= 0.6) {
                last.endSec = endSec
            } else {
                spans.add(SpeakerSpan(speaker.userId, speaker.displayName, speaker.hasJarvisAccess, speaker.isOwner, startSec, endSec))
            }
            pcmOut.write(pcm16kLe)
            speechMs += ms
            totalMs += ms
            pauseMs = 0L
        } else if (speechMs > 0) {
            pauseMs += ms
            if (pauseMs <= 700L) {
                pcmOut.write(pcm16kLe)
                totalMs += ms
            }
        }
        return if (totalMs >= maxChunkSpeechMs || (speechMs >= minFlushSpeechMs && pauseMs >= naturalPauseMs)) {
            forceFlush()
        } else {
            null
        }
    }

    @Synchronized
    fun forceFlush(): PassiveChunkFlush? {
        if (speechMs <= 0L || pcmOut.size() == 0) {
            reset()
            return null
        }
        val flush = PassiveChunkFlush(
            wavPath = writeTempWav16kMono(pcmOut.toByteArray()),
            speechMs = speechMs,
            spans = spans.toList(),
        )
        reset()
        return flush
    }

    @Synchronized
    fun reset() {
        pcmOut.reset()
        spans.clear()
        speechMs = 0L
        totalMs = 0L
        pauseMs = 0L
    }
}

fun formatTimeline(spans: List<SpeakerSpan>): String =
    spans.joinToString("\n") { s ->
        val start = "%02d:%02d".format((s.startSec / 60).toInt(), (s.startSec % 60).toInt())
        val end = "%02d:%02d".format((s.endSec / 60).toInt(), (s.endSec % 60).toInt())
        "[$start-$end] ${s.displayName}"
    }
