package com.eyas.jarvis.stt

import com.eyas.jarvis.audio.writeTempWav16kMono
import com.eyas.jarvis.config.AppConfig
import com.eyas.jarvis.config.SttProvider
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.ByteArrayOutputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.UUID
import java.util.concurrent.TimeUnit

data class SttResult(
    val text: String,
    val provider: SttProvider,
    val latencyMs: Long,
)

interface StreamingSttSession {
    fun writePcm(pcm16kLe: ByteArray)
    fun end(): SttResult
    fun abort()
}

@Serializable
private data class ElevenLabsSttResponse(
    val text: String = "",
)

class ElevenLabsSttClient(
    private val apiKey: String,
    private val http: HttpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build(),
) {
    private val json = Json { ignoreUnknownKeys = true }

    fun transcribeWav(wavPath: Path): SttResult {
        val t0 = System.currentTimeMillis()
        val boundary = "----JarvisBoundary${UUID.randomUUID().toString().replace("-", "")}"
        val wavBytes = Files.readAllBytes(wavPath)
        val body = ByteArrayOutputStream().apply {
            write("--$boundary\r\nContent-Disposition: form-data; name=\"model_id\"\r\n\r\nscribe_v2\r\n".toByteArray())
            write(
                "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
                    .toByteArray(),
            )
            write(wavBytes)
            write("\r\n--$boundary--\r\n".toByteArray())
        }.toByteArray()

        val req = HttpRequest.newBuilder(URI.create("https://api.elevenlabs.io/v1/speech-to-text"))
            .timeout(Duration.ofSeconds(30))
            .header("xi-api-key", apiKey)
            .header("Content-Type", "multipart/form-data; boundary=$boundary")
            .POST(HttpRequest.BodyPublishers.ofByteArray(body))
            .build()

        val res = http.send(req, HttpResponse.BodyHandlers.ofString())
        val latency = System.currentTimeMillis() - t0
        if (res.statusCode() !in 200..299) {
            return SttResult("", SttProvider.ELEVENLABS, latency)
        }
        val parsed = runCatching { json.decodeFromString(ElevenLabsSttResponse.serializer(), res.body()) }.getOrNull()
        return SttResult(parsed?.text?.trim().orEmpty(), SttProvider.ELEVENLABS, latency)
    }

    fun openBufferedSession(): StreamingSttSession {
        val buf = ByteArrayOutputStream()
        var aborted = false
        return object : StreamingSttSession {
            @Synchronized
            override fun writePcm(pcm16kLe: ByteArray) {
                if (!aborted) buf.write(pcm16kLe)
            }

            @Synchronized
            override fun end(): SttResult {
                if (aborted || buf.size() == 0) return SttResult("", SttProvider.ELEVENLABS, 0)
                val wav = writeTempWav16kMono(buf.toByteArray())
                return try {
                    transcribeWav(wav)
                } finally {
                    Files.deleteIfExists(wav)
                }
            }

            @Synchronized
            override fun abort() {
                aborted = true
                buf.reset()
            }
        }
    }
}

class VoxtypeStreamingSession(
    private val voxtypeBin: String = "voxtype",
) : StreamingSttSession {
    private val startedAt = System.currentTimeMillis()
    private val process: Process? = runCatching {
        ProcessBuilder(voxtypeBin, "transcribe", "--stdin", "--format", "s16le", "--rate", "16000")
            .redirectErrorStream(false)
            .start()
    }.getOrNull()
    private var aborted = false

    @Synchronized
    override fun writePcm(pcm16kLe: ByteArray) {
        if (aborted) return
        val p = process ?: return
        runCatching {
            p.outputStream.write(pcm16kLe)
            p.outputStream.flush()
        }
    }

    @Synchronized
    override fun end(): SttResult {
        val p = process ?: return SttResult("", SttProvider.VOXTYPE_PARAKEET, System.currentTimeMillis() - startedAt)
        if (aborted) return SttResult("", SttProvider.VOXTYPE_PARAKEET, 0)
        runCatching { p.outputStream.close() }
        val finished = p.waitFor(15, TimeUnit.SECONDS)
        if (!finished) {
            p.destroyForcibly()
            return SttResult("", SttProvider.VOXTYPE_PARAKEET, System.currentTimeMillis() - startedAt)
        }
        val text = p.inputStream.bufferedReader(Charsets.UTF_8).readText().trim()
        return SttResult(text, SttProvider.VOXTYPE_PARAKEET, System.currentTimeMillis() - startedAt)
    }

    @Synchronized
    override fun abort() {
        aborted = true
        process?.destroyForcibly()
    }
}

class SttRouter(cfg: AppConfig) {
    @Volatile
    private var commandProvider: SttProvider = cfg.commandSttProvider
    private val elevenLabs: ElevenLabsSttClient? = cfg.elevenLabsApiKey?.let { ElevenLabsSttClient(it) }

    fun getCommandProvider(): SttProvider = commandProvider

    fun setCommandProvider(provider: SttProvider): SttProvider {
        commandProvider = provider
        return commandProvider
    }

    fun openCommandStream(): StreamingSttSession =
        when (commandProvider) {
            SttProvider.ELEVENLABS -> elevenLabs?.openBufferedSession() ?: VoxtypeStreamingSession()
            SttProvider.VOXTYPE_PARAKEET -> VoxtypeStreamingSession()
        }

    fun transcribePassive(wavPath: Path): SttResult =
        elevenLabs?.transcribeWav(wavPath) ?: SttResult("", SttProvider.ELEVENLABS, 0)
}
