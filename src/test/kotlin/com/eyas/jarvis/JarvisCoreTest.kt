package com.eyas.jarvis

import com.eyas.jarvis.agy.MistakeCooldown
import com.eyas.jarvis.agy.parseDecisionJson
import com.eyas.jarvis.audio.downsample48kStereoBeTo16kMonoLe
import com.eyas.jarvis.audio.frameRmsLe
import com.eyas.jarvis.discord.stripEmotionTags
import com.eyas.jarvis.tts.Pcm24kMonoLeTo48kStereoBe
import com.eyas.jarvis.tts.VoicePreset
import com.eyas.jarvis.tts.cleanForElevenLabsTts
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class JarvisCoreTest {
    @Test
    fun `downsamples 48kHz stereo big-endian PCM from JDA to 16kHz mono little-endian`() {
        val pcm48kBe = ByteArray(3840) // 20 ms at 48 kHz stereo
        val inBuf = ByteBuffer.wrap(pcm48kBe).order(ByteOrder.BIG_ENDIAN)
        for (i in 0 until pcm48kBe.size step 4) {
            inBuf.putShort(i, 12000) // L = 12000, R = 0 -> avg = 6000
        }
        val mono16kLe = downsample48kStereoBeTo16kMonoLe(pcm48kBe)
        assertEquals(640, mono16kLe.size)
        val outBuf = ByteBuffer.wrap(mono16kLe).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(6000.toShort(), outBuf.getShort(0))
        assertEquals(6000.toShort(), outBuf.getShort(638))
        assertTrue(frameRmsLe(mono16kLe) > 5900.0)
    }

    @Test
    fun `upsamples 24kHz mono LE PCM from ElevenLabs to 48kHz stereo BE PCM for JDA`() {
        val mono = ByteArray(8)
        ByteBuffer.wrap(mono).order(ByteOrder.LITTLE_ENDIAN).apply {
            putShort(0, 0)
            putShort(2, 1000)
            putShort(4, 2000)
            putShort(6, 3000)
        }
        val up = Pcm24kMonoLeTo48kStereoBe()
        // Feed odd byte splits to verify remainder handling
        val out = up.process(mono.copyOfRange(0, 3)) +
            up.process(mono.copyOfRange(3, 5)) +
            up.process(mono.copyOfRange(5, 8)) +
            up.flush()
        assertEquals(32, out.size) // 4 samples -> 8 stereo frames -> 32 bytes
        val buf = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
        assertEquals(0.toShort(), buf.getShort(0))
        assertEquals(0.toShort(), buf.getShort(2))
        assertEquals(500.toShort(), buf.getShort(4)) // interpolated midpoint L
        assertEquals(500.toShort(), buf.getShort(6)) // interpolated midpoint R
    }

    @Test
    fun `cleans ElevenLabs TTS for Gigi emotive vs Giga Chad monotone`() {
        val names = mapOf("1089621752218390678" to "Mohammad")
        assertEquals(
            "[giggles] Okay Mohammad, check WayBill!",
            cleanForElevenLabsTts("[giggles] Okay <@1089621752218390678>, check **WayBill**!", names, monotone = false),
        )
        assertEquals(
            "Okay Mohammad, check WayBill.",
            cleanForElevenLabsTts("[giggles] Okay <@1089621752218390678>, check **WayBill**!!", names, monotone = true),
        )
        assertEquals("Okay fine, I found it!", stripEmotionTags("[sighs] Okay fine, [giggles] I found it!"))
        assertEquals(VoicePreset.GIGACHAD, VoicePreset.fromKey("gigachad"))
        assertEquals(1.0, VoicePreset.GIGACHAD.stability)
    }

    @Test
    fun `parses JarvisDecision including modeChange and enforces cooldown`() {
        val d = parseDecisionJson("""{"kind":"answer","replyInChat":"Going silly!","modeChange":"silly"}""")
        assertEquals("answer", d.kind)
        assertEquals("silly", d.modeChange)
        assertEquals("noop", parseDecisionJson("not json").kind)

        val cd = MistakeCooldown(180_000L)
        assertTrue(cd.shouldAllow("LDAP auth", 1_000L))
        assertFalse(cd.shouldAllow("ldap-auth", 60_000L))
        assertTrue(cd.shouldAllow("ldap-auth", 182_000L))
    }
}
