package com.eyas.jarvis.config

import io.github.cdimascio.dotenv.dotenv
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.nio.file.Files
import java.nio.file.Path

enum class SttProvider(val wireName: String) {
    VOXTYPE_PARAKEET("voxtype-parakeet"),
    ELEVENLABS("elevenlabs"),
    ;

    companion object {
        fun parse(raw: String?): SttProvider =
            when (raw?.trim()?.lowercase()) {
                "elevenlabs" -> ELEVENLABS
                else -> VOXTYPE_PARAKEET
            }
    }
}

@Serializable
data class ProjectProfile(
    val slug: String = "",
    val domain: String = "university",
    val repoPath: String,
    val kbFiles: List<String> = emptyList(),
    val allowedDiscordChannels: List<String> = emptyList(),
)

@Serializable
data class ProjectsManifest(
    val projects: Map<String, ProjectProfile>,
)

data class AppConfig(
    val discordVoiceToken: String,
    val discordClientId: String,
    val discordGuildId: String,
    val ownerUserId: String,
    val jarvisAccessRoleId: String,
    val commandSttProvider: SttProvider,
    val commandPrerollMs: Int,
    val commandInitialSilenceMs: Long,
    val commandSilenceMs: Long,
    val ttsEnabled: Boolean,
    val elevenLabsApiKey: String?,
    val elevenLabsVoiceId: String,
    val elevenLabsTtsModel: String,
    val agyModel: String,
    val agyEffort: String,
    val agyMaxTurns: Int,
    val kbPath: String,
    val projectsConfig: String,
    val defaultProjectSlug: String,
) {
    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        fun load(envOverride: Map<String, String> = emptyMap()): AppConfig {
            val dot = dotenv {
                ignoreIfMissing = true
                ignoreIfMalformed = true
            }
            fun get(key: String, default: String? = null): String? =
                envOverride[key] ?: System.getenv(key) ?: dot[key] ?: default

            val token = get("DISCORD_VOICE_TOKEN")?.trim().orEmpty()
            require(token.isNotEmpty()) { "Missing required env var: DISCORD_VOICE_TOKEN" }
            val clientId = get("DISCORD_CLIENT_ID")?.trim().orEmpty()
            require(clientId.matches(Regex("^\\d+$"))) { "Invalid DISCORD_CLIENT_ID" }

            val ttsRaw = get("TTS_ENABLED", "true")!!.trim()
            val ttsEnabled = !ttsRaw.matches(Regex("^(false|0|off|no)$", RegexOption.IGNORE_CASE))

            return AppConfig(
                discordVoiceToken = token,
                discordClientId = clientId,
                discordGuildId = get("DISCORD_GUILD_ID", "1567153206453207121")!!.trim(),
                ownerUserId = get("OWNER_USER_ID", "467419411557515275")!!.trim(),
                jarvisAccessRoleId = get("JARVIS_ACCESS_ROLE_ID", "1588258254738423839")!!.trim(),
                commandSttProvider = SttProvider.parse(get("COMMAND_STT_PROVIDER", "voxtype-parakeet")),
                commandPrerollMs = get("COMMAND_PREROLL_MS", "40")!!.toInt().coerceIn(0, 500),
                commandInitialSilenceMs = get("COMMAND_INITIAL_SILENCE_MS", "2200")!!.toLong().coerceIn(300, 10_000),
                commandSilenceMs = get("COMMAND_SILENCE_MS", "1300")!!.toLong().coerceIn(200, 5_000),
                ttsEnabled = ttsEnabled,
                elevenLabsApiKey = get("ELEVENLABS_API_KEY")?.trim()?.takeIf { it.isNotEmpty() },
                elevenLabsVoiceId = get("ELEVENLABS_VOICE_ID", "n7Wi4g1bhpw4Bs8HK5ph")!!.trim(),
                elevenLabsTtsModel = get("ELEVENLABS_TTS_MODEL", "eleven_v3")!!.trim(),
                agyModel = get("AGY_MODEL", "gemini-helium-low")!!.trim(),
                agyEffort = get("AGY_EFFORT", "low")!!.trim(),
                agyMaxTurns = get("AGY_MAX_TURNS", "60")!!.toInt().coerceAtLeast(1),
                kbPath = get("KB_PATH", "/home/eyas/Projects/kb")!!.trim(),
                projectsConfig = get("PROJECTS_CONFIG", "./projects.json")!!.trim(),
                defaultProjectSlug = get("DEFAULT_PROJECT_SLUG", "waybill")!!.trim(),
            )
        }

        fun loadProjects(path: String): ProjectsManifest {
            val raw = Files.readString(Path.of(path))
            val decoded = json.decodeFromString(ProjectsManifest.serializer(), raw)
            return ProjectsManifest(
                decoded.projects.mapValues { (key, profile) ->
                    if (profile.slug.isBlank()) profile.copy(slug = key) else profile
                },
            )
        }
    }
}
