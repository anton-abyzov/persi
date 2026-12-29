package com.specwithcode.sync

import com.specwithcode.wire.VoiceStatus
import com.specwithcode.wire.VoiceTranscribeRequest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * "Transcribe with ElevenLabs" on a built-in turn (1886): which words go to Persi, and that the
 * audio is sent at most once. Port of the iOS `ScribeTranscriptionTests`.
 */
class ScribeTranscriptionTest {
    @Test fun theSwitchIsOffByDefaultAndKept() {
        val store = MemoryPhonePreferences()
        val settings = VoiceSettings(store)
        assertFalse(settings.transcribeWithElevenLabs)
        assertFalse(settings.scribeReady)
        settings.transcribeWithElevenLabs = true
        assertTrue(VoiceSettings(store).transcribeWithElevenLabs)
        // On, but the computer has not said it can.
        assertFalse(settings.scribeReady)
        settings.apply(VoiceStatus(liveKeySaved = false, liveAvailable = false, lockedPhoneVoice = false, transcribeAvailable = true))
        assertTrue(settings.scribeReady)
        // An older computer leaves the flag out: no Scribe.
        settings.apply(VoiceStatus(liveKeySaved = false, liveAvailable = false, lockedPhoneVoice = false))
        assertFalse(settings.scribeReady)
    }

    @Test fun scribeWinsOnlyWithWordsInTime() {
        assertEquals("Ship the build.", ScribeChoice.words("ship the bill", "Ship the build."))
        assertEquals("ship the bill", ScribeChoice.words("ship the bill", null))
        assertEquals("ship the bill", ScribeChoice.words("ship the bill", "  \n"))
    }

    @Test fun onlyHeardWordsOfASendableLengthAreSent() {
        val second = 32_000
        assertTrue(ScribeChoice.sends(enabled = true, available = true, heardText = "hi", audioBytes = second))
        assertFalse(ScribeChoice.sends(enabled = false, available = true, heardText = "hi", audioBytes = second))
        assertFalse(ScribeChoice.sends(enabled = true, available = false, heardText = "hi", audioBytes = second))
        assertFalse(ScribeChoice.sends(enabled = true, available = true, heardText = " ", audioBytes = second))
        assertFalse(ScribeChoice.sends(enabled = true, available = true, heardText = "hi", audioBytes = 100))
        assertFalse(ScribeChoice.sends(enabled = true, available = true, heardText = "hi", audioBytes = VoiceTranscribeRequest.MAX_BYTES + 2))
    }

    @Test fun theDeadlineKeepsTheHeardWordsAndCancelsTheSend() = runTest {
        assertNull(ScribeChoice.race(this, send = { delay(600_000); "too late" }, deadline = {}))
        assertEquals("in time", ScribeChoice.race(this, send = { "in time" }, deadline = { delay(600_000) }))
        assertNull(ScribeChoice.race(this, send = { throw IllegalStateException("refused") }, deadline = { delay(600_000) }))
    }

    /** A send that ignores cancellation still loses to the deadline, and a turn cancelled while it waits gives Persi nothing. */
    @Test fun aStuckSendNeverHoldsTheTurn() = runTest {
        val gate = CompletableDeferred<Unit>()
        assertNull(ScribeChoice.race(this, send = { withContext(NonCancellable) { gate.await() }; "late" }, deadline = {}))

        val heard = FakeListener().apply { phrases += listOf("ship the bill", "ship the bill") }
        val recorder = UtteranceRecorder()
        heard.during = { recorder.append(FloatArray(16_000) { 0.1f }, 16_000.0) }
        var sends = 0
        var deadline = CompletableDeferred<Unit>()
        val listener = ScribeVoiceListener(heard, recorder, this, capture = { true }, ready = { true }, deadline = { deadline.await() }) {
            sends += 1
            withContext(NonCancellable) { gate.await() }
            "late"
        }
        // The deadline comes first: the heard words.
        val first = async { listener.listen("en-US", emptyList()) }
        runCurrent()
        deadline.complete(Unit)
        assertEquals("ship the bill", first.await())
        // Cancelled while Scribe is out: nothing goes to Persi.
        deadline = CompletableDeferred()
        val second = async { listener.listen("en-US", emptyList()) }
        runCurrent()
        assertEquals(2, sends)
        listener.cancel()
        assertEquals("", second.await())
        assertEquals(2, sends)
        gate.complete(Unit)
    }

    @Test fun theRecorderKeeps16kHzPcmOnlyWhileCapturing() {
        val recorder = UtteranceRecorder()
        val input = FloatArray(48_000) { 0.5f }
        recorder.begin(capturing = false)
        recorder.append(input, 48_000.0)
        assertTrue(recorder.take().isEmpty())
        recorder.begin(capturing = true)
        recorder.append(input, 48_000.0)
        val pcm = recorder.take()
        // One second at 48 kHz is one second at 16 kHz, two bytes a sample.
        assertEquals(32_000, pcm.size)
        val first = ((pcm[1].toInt() shl 8) or (pcm[0].toInt() and 0xFF)).toShort()
        assertEquals((0.5f * Short.MAX_VALUE).toInt().toShort(), first)
        assertTrue(recorder.take().isEmpty())
    }

    @Test fun theRecorderStopsAtSixtySeconds() {
        val recorder = UtteranceRecorder()
        recorder.begin(capturing = true)
        repeat(61) { recorder.append(ShortArray(16_000) { 1_000 }, 16_000.0) }
        assertEquals(VoiceTranscribeRequest.MAX_BYTES, recorder.take().size)
    }

    @Test fun listenerSendsOnceAndUsesScribeWords() = runTest {
        val heard = FakeListener().apply { phrases += "ship the bill" }
        val recorder = UtteranceRecorder()
        heard.during = { recorder.append(FloatArray(16_000) { 0.1f }, 16_000.0) }
        val sent = mutableListOf<VoiceTranscribeRequest>()
        val listener = ScribeVoiceListener(heard, recorder, this, capture = { true }, ready = { true }, deadline = { delay(600_000) }) { request ->
            sent += request
            "Ship the build."
        }
        assertEquals("Ship the build.", listener.listen("en-US", emptyList()))
        assertEquals(1, sent.size)
        assertEquals(32_000, sent.first().pcm.size)
        assertEquals("en", sent.first().language)
    }

    @Test fun listenerKeepsTheHeardWordsWhenNotReadyOrSilent() = runTest {
        val heard = FakeListener().apply { phrases += listOf("ship the bill", "") }
        val recorder = UtteranceRecorder()
        heard.during = { recorder.append(FloatArray(16_000) { 0.1f }, 16_000.0) }
        var sends = 0
        val notReady = ScribeVoiceListener(heard, recorder, this, capture = { true }, ready = { false }) { sends += 1; "x" }
        assertEquals("ship the bill", notReady.listen("en-US", emptyList()))
        val ready = ScribeVoiceListener(heard, recorder, this, capture = { true }, ready = { true }) { sends += 1; "x" }
        assertEquals("", ready.listen("en-US", emptyList()))
        assertEquals(0, sends)
    }

    @Test fun aStuckSendTimesOutAtTwoSeconds() = runTest {
        val heard = FakeListener().apply { phrases += "ship the bill" }
        val recorder = UtteranceRecorder()
        heard.during = { recorder.append(FloatArray(16_000) { 0.1f }, 16_000.0) }
        val listener = ScribeVoiceListener(heard, recorder, this, capture = { true }, ready = { true }) { awaitCancellation() }
        val start = testScheduler.currentTime
        assertEquals("ship the bill", listener.listen("en-US", emptyList()))
        assertEquals(ScribeChoice.WAIT_MS, testScheduler.currentTime - start)
    }

    @Test fun onlyTheLanguageGoesToTheComputer() {
        assertEquals("ru", ScribeChoice.language("ru-RU"))
        assertEquals("en", ScribeChoice.language("en-US-u-ca-gregory"))
        assertNull(ScribeChoice.language(""))
    }
}
