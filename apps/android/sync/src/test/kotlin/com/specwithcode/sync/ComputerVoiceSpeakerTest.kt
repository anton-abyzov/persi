package com.specwithcode.sync

import com.specwithcode.wire.ReplyVoiceSettings
import com.specwithcode.wire.ServerSettings
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Port of the iOS `ComputerVoiceSpeakerTests`, with an in-memory player and a virtual clock. */
class ComputerVoiceSpeakerTest {
    /** The system voice: reads at once. */
    private class Local : VoiceSpeaker {
        override var onFinish: (() -> Unit)? = null
        override var onStop: (() -> Unit)? = null
        val words = mutableListOf<String>()
        override fun speak(text: String) {
            words += text
            onFinish?.invoke()
        }
        override fun stop() {}
    }

    /** MediaPlayer as a test drives it: "valid" audio starts, anything else does not. */
    private class Player : AudioClipPlayer {
        val played = mutableListOf<ByteArray>()
        var end: ((Boolean) -> Unit)? = null
        var stops = 0
        override fun play(mp3: ByteArray, onEnd: (Boolean) -> Unit): Boolean {
            if (mp3.decodeToString() != "valid") return false
            played += mp3
            end = onEnd
            return true
        }
        override fun stop() {
            stops += 1
        }
    }

    private fun settings(provider: String, key: Boolean) = ServerSettings(voice = ReplyVoiceSettings(provider, hasKey = key))

    @Test fun selectsComputerOnlyWithKeyAndFullSession() = runTest {
        val methods = mutableListOf<String>()
        var provider = "elevenlabs"
        var key = true
        suspend fun audio(unlocked: Boolean) = ComputerVoice.audio(
            "hello",
            unlocked = { unlocked },
            settings = { methods += "server.getSettings"; settings(provider, key) },
            synthesize = { methods += "voice.synthesize"; "abc".encodeToByteArray() },
        )
        assertNull(audio(unlocked = false))
        assertTrue(methods.isEmpty())
        assertContentEquals("abc".encodeToByteArray(), audio(unlocked = true))
        provider = "local"
        assertNull(audio(unlocked = true))
        key = false
        provider = "elevenlabs"
        assertNull(audio(unlocked = true))
        assertEquals(1, methods.count { it == "voice.synthesize" })
    }

    @Test fun errorFallsBackOnce() = runTest {
        val local = Local()
        var finished = 0
        val speaker = ComputerVoiceSpeaker(this, Player(), { local }) { throw IllegalStateException("offline") }
        speaker.onFinish = { finished += 1 }
        speaker.speak("reply")
        runCurrent()
        assertEquals(listOf("reply"), local.words)
        assertEquals(1, finished)
    }

    @Test fun playableAudioFinishesOnceWithoutSpeakingLocally() = runTest {
        val local = Local()
        val player = Player()
        var stops = 0
        var finished = 0
        val speaker = ComputerVoiceSpeaker(this, player, { local }) { "valid".encodeToByteArray() }
        speaker.onStop = { stops += 1 }
        speaker.onFinish = { finished += 1 }
        speaker.speak("reply")
        runCurrent()
        assertEquals(1, player.played.size)
        player.end?.invoke(true)
        speaker.stop()
        assertEquals(1, finished)
        assertEquals(0, stops)
        assertTrue(local.words.isEmpty())
    }

    @Test fun invalidAudioFallsBackToTheSameReply() = runTest {
        val local = Local()
        val speaker = ComputerVoiceSpeaker(this, Player(), { local }) { "invalid".encodeToByteArray() }
        speaker.speak("reply")
        runCurrent()
        assertEquals(listOf("reply"), local.words)
    }

    @Test fun noComputerVoiceReadsInTheSystemVoice() = runTest {
        val local = Local()
        val speaker = ComputerVoiceSpeaker(this, Player(), { local }) { null }
        speaker.speak("reply")
        runCurrent()
        assertEquals(listOf("reply"), local.words)
    }

    @Test fun aPlaybackErrorFallsBackOnce() = runTest {
        val local = Local()
        val player = Player()
        var finished = 0
        val speaker = ComputerVoiceSpeaker(this, player, { local }) { "valid".encodeToByteArray() }
        speaker.onFinish = { finished += 1 }
        speaker.speak("reply")
        runCurrent()
        val end = player.end!!
        end(false)
        end(false)
        assertEquals(listOf("reply"), local.words)
        assertEquals(1, finished)
    }

    @Test fun stoppingAnUncooperativeFetchSuppressesItsLateResult() = runTest {
        val local = Local()
        val delayed = CompletableDeferred<ByteArray?>()
        var stops = 0
        var finishes = 0
        val speaker = ComputerVoiceSpeaker(this, Player(), { local }) { withContext(NonCancellable) { delayed.await() } }
        speaker.onStop = { stops += 1 }
        speaker.onFinish = { finishes += 1 }
        speaker.speak("interrupted")
        runCurrent()
        speaker.stop()
        delayed.complete("invalid".encodeToByteArray())
        runCurrent()
        advanceTimeBy(ComputerVoice.TIMEOUT_MS * 2)
        runCurrent()
        assertTrue(local.words.isEmpty())
        assertEquals(1, stops)
        assertEquals(0, finishes)
    }

    @Test fun lateResponseAfterTimeoutCannotSpeakAgain() = runTest {
        val local = Local()
        val delayed = CompletableDeferred<ByteArray?>()
        val player = Player()
        var finishes = 0
        val speaker = ComputerVoiceSpeaker(this, player, { local }) { withContext(NonCancellable) { delayed.await() } }
        speaker.onFinish = { finishes += 1 }
        speaker.speak("reply")
        advanceTimeBy(ComputerVoice.TIMEOUT_MS - 1)
        runCurrent()
        assertTrue(local.words.isEmpty(), "Not before six seconds")
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf("reply"), local.words)
        delayed.complete("valid".encodeToByteArray())
        runCurrent()
        assertEquals(listOf("reply"), local.words)
        assertTrue(player.played.isEmpty())
        assertEquals(1, finishes)
    }

    @Test fun theProviderRuleNeedsElevenLabsAndAKey() {
        assertTrue(ComputerVoice.uses(ReplyVoiceSettings("elevenlabs", hasKey = true)))
        assertTrue(!ComputerVoice.uses(ReplyVoiceSettings("elevenlabs", hasKey = false)))
        assertTrue(!ComputerVoice.uses(ReplyVoiceSettings("builtin", hasKey = true)))
        assertTrue(!ComputerVoice.uses(null))
    }
}
