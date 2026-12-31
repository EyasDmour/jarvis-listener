package com.eyas.jarvis

import com.a0.kobalt.bots.standard.KBot
import com.eyas.jarvis.config.AppConfig
import com.eyas.jarvis.discord.ChannelAwareDaveSessionFactory
import com.eyas.jarvis.discord.JarvisCommands
import net.dv8tion.jda.api.entities.Activity
import net.dv8tion.jda.api.entities.Message
import net.dv8tion.jda.api.requests.GatewayIntent

fun main() {
    Message.suppressContentIntentWarning()
    val cfg = AppConfig.load()
    val manifest = AppConfig.loadProjects(cfg.projectsConfig)
    require(manifest.projects.containsKey(cfg.defaultProjectSlug)) {
        "Default project '${cfg.defaultProjectSlug}' not found in ${cfg.projectsConfig}"
    }

    var commands: JarvisCommands? = null
    lateinit var bot: KBot
    val daveFactory = ChannelAwareDaveSessionFactory(
        jdaProvider = { runCatching { bot.management }.getOrNull() },
    )
    bot = KBot(
        token = cfg.discordVoiceToken,
        intents = arrayOf(
            GatewayIntent.GUILD_MEMBERS,
            GatewayIntent.GUILD_VOICE_STATES,
        ),
        prefix = "!",
        botTimeZone = "Asia/Amman",
        loggerName = "JarvisKobalt",
        daveSessionFactory = daveFactory,
        onReady = { kbot ->
            kbot.management.presence.setPresence(Activity.listening("Hey Jarvis (Kobalt)"), false)
            kbot.logger.info { "Jarvis (Kobalt) ready as ${kbot.management.selfUser.name}. Waiting for /join." }
        },
        onShutdown = {
            commands?.shutdown()
        },
    )

    bot.ownerID = cfg.ownerUserId
    commands = JarvisCommands(bot, cfg, manifest)
    bot.registerCommands(commands)
    bot.startBot()
}
