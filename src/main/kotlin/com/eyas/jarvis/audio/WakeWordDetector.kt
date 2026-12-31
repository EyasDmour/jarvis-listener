package com.eyas.jarvis.audio

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.nio.file.Files
import java.nio.file.Path
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

@Serializable
private data class WakeFrame(
    val userId: String,
    val pcm16kBase64: String,
)

@Serializable
private data class WakeEvent(
    val event: String? = null,
    val userId: String? = null,
    val score: Double? = null,
)

class WakeWordDetector(
    private val pythonBin: String = "sidecar/.venv/bin/python",
    private val scriptPath: String = "sidecar/wakeword_sidecar.py",
) {
    private val json = Json { ignoreUnknownKeys = true }
    private var process: Process? = null
    private var writer: BufferedWriter? = null
    private val readyFlag = AtomicBoolean(false)
    private var onTrigger: ((String, Double) -> Unit)? = null

    val available: Boolean get() = readyFlag.get()

    fun setOnTrigger(listener: (userId: String, score: Double) -> Unit) {
        onTrigger = listener
    }

    fun start(): Boolean {
        val py = Path.of(pythonBin)
        val script = Path.of(scriptPath)
        if (!Files.isExecutable(py) || !Files.isRegularFile(script)) {
            return false
        }
        return try {
            val proc = ProcessBuilder(py.toAbsolutePath().toString(), script.toAbsolutePath().toString())
                .redirectErrorStream(false)
                .start()
            process = proc
            writer = BufferedWriter(OutputStreamWriter(proc.outputStream, Charsets.UTF_8))
            val reader = BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8))

            // Drain stderr quietly
            thread(isDaemon = true, name = "jarvis-wake-stderr") {
                proc.errorStream.bufferedReader().useLines { lines -> lines.forEach { /* ignore */ } }
            }

            // Read JSON lines on daemon thread
            thread(isDaemon = true, name = "jarvis-wake-stdout") {
                try {
                    reader.useLines { lines ->
                        for (line in lines) {
                            val ev = runCatching { json.decodeFromString(WakeEvent.serializer(), line) }.getOrNull() ?: continue
                            when (ev.event) {
                                "ready" -> readyFlag.set(true)
                                "wake" -> {
                                    val uid = ev.userId ?: continue
                                    val score = ev.score ?: 0.0
                                    onTrigger?.invoke(uid, score)
                                }
                            }
                        }
                    }
                } finally {
                    readyFlag.set(false)
                }
            }

            // Wait up to 8s for sidecar "ready"
            val deadline = System.currentTimeMillis() + 8_000
            while (!readyFlag.get() && proc.isAlive && System.currentTimeMillis() < deadline) {
                Thread.sleep(50)
            }
            readyFlag.get()
        } catch (_: Exception) {
            readyFlag.set(false)
            false
        }
    }

    @Synchronized
    fun feedSpeakerPcm(userId: String, pcm16kLe: ByteArray) {
        if (!readyFlag.get()) return
        val w = writer ?: return
        try {
            val payload = json.encodeToString(
                WakeFrame.serializer(),
                WakeFrame(userId, Base64.getEncoder().encodeToString(pcm16kLe)),
            )
            w.write(payload)
            w.newLine()
            w.flush()
        } catch (_: Exception) {
            readyFlag.set(false)
        }
    }

    @Synchronized
    fun stop() {
        readyFlag.set(false)
        runCatching { writer?.close() }
        writer = null
        process?.destroyForcibly()
        process = null
    }
}
