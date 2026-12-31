package com.eyas.jarvis.discord

import club.minnced.discord.jdave.interop.JDaveSessionFactory
import net.dv8tion.jda.api.JDA
import net.dv8tion.jda.api.audio.dave.DaveProtocolCallbacks
import net.dv8tion.jda.api.audio.dave.DaveSession
import net.dv8tion.jda.api.audio.dave.DaveSessionFactory
import java.nio.ByteBuffer

/**
 * Wraps JDaveSessionFactory so every member currently in the target voice channel
 * is registered via addUser() before MLS Welcome validation runs.
 * Fixes libdave rejecting MLS Welcome with "unrecognized user ID" for pre-existing VC participants.
 */
class ChannelAwareDaveSessionFactory(
    private val jdaProvider: () -> JDA?,
    private val delegate: DaveSessionFactory = JDaveSessionFactory(),
) : DaveSessionFactory {
    override fun createDaveSession(
        callbacks: DaveProtocolCallbacks,
        userId: Long,
        channelId: Long,
    ): DaveSession {
        val inner = delegate.createDaveSession(callbacks, userId, channelId)
        val syncChannelMembers = {
            val jda = jdaProvider()
            val vc = jda?.getVoiceChannelById(channelId)
            val added = mutableListOf<Long>()
            vc?.members?.forEach { member ->
                val id = member.idLong
                if (id != userId) {
                    inner.addUser(id)
                    added.add(id)
                }
            }
            if (added.isNotEmpty()) {
                println("[Jarvis DAVE] synced VC members for channel $channelId: $added")
            }
            Unit
        }
        syncChannelMembers()
        return object : DaveSession by inner {
            override fun initialize() {
                syncChannelMembers()
                inner.initialize()
            }

            override fun onMLSWelcome(transitionId: Int, welcome: ByteBuffer) {
                syncChannelMembers()
                inner.onMLSWelcome(transitionId, welcome)
            }

            override fun onMLSProposals(proposals: ByteBuffer) {
                syncChannelMembers()
                inner.onMLSProposals(proposals)
            }

            override fun onMLSPrepareCommitTransition(transitionId: Int, commit: ByteBuffer) {
                syncChannelMembers()
                inner.onMLSPrepareCommitTransition(transitionId, commit)
            }
        }
    }
}
