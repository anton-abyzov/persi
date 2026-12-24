package com.specwithcode.sync

import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import org.junit.Test
import kotlin.math.abs
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** A steady tone at [dbfs], 20 ms at 24 kHz. The iOS tests' `frame(dbfs:)`. */
fun frame(dbfs: Float): ShortArray {
    val amplitude = Short.MAX_VALUE * 10.0.pow(dbfs / 20.0) * sqrt(2.0)
    return ShortArray(480) { (amplitude * sin(it * 0.2)).roundToLong().coerceIn(Short.MIN_VALUE.toLong(), Short.MAX_VALUE.toLong()).toInt().toShort() }
}

/**
 * The audio rules of a live turn, with the iOS vectors: framing (`LiveWireTests`), the barge-in
 * detector and flush (`BargeInDetectorTests`, `WindowedBargeInTests`, `BargeInFlushTests`), the
 * route order and the end causes (`LiveEndCauseTests`).
 */
class LiveAudioTest {
    private class FakeOutput : LiveAudioOutput {
        override var isPlaying = true
        var flushes = 0
        override fun flush() {
            flushes += 1
            isPlaying = false
        }
    }

    private class FakeTransport : LiveVoiceTransport {
        override var onEvent: ((LiveEvent) -> Unit)? = null
        var interrupts = 0
        override suspend fun start(request: LiveSessionRequest) = LiveSessionInfo("s", 1_200)
        override fun send(audio: ByteArray) {}
        override fun interruptOutput() { interrupts += 1 }
        override fun stop() {}
    }

    @Test fun framesAre20msAt24kHz() {
        val framer = PcmFramer()
        assertEquals(480, PcmFramer.SAMPLES_PER_FRAME)
        assertTrue(framer.push(ShortArray(300) { 1 }).isEmpty())
        val frames = framer.push(ShortArray(700) { 2 })
        assertEquals(2, frames.size)
        assertTrue(frames.all { it.size == 480 })
        assertTrue(frames[0].take(300).all { it == 1.toShort() })
        assertTrue(frames[0].drop(300).all { it == 2.toShort() })
        framer.reset()
        assertTrue(framer.push(ShortArray(479) { 3 }).isEmpty())
    }

    @Test fun pcmIsLittleEndian16Bit() {
        val samples = shortArrayOf(0, 1, -1, Short.MAX_VALUE, Short.MIN_VALUE, 0x1234)
        val data = PcmFramer.bytes(samples)
        assertEquals(12, data.size)
        assertContentEquals(byteArrayOf(0x34, 0x12), data.copyOfRange(10, 12))
        assertContentEquals(samples, PcmFramer.samples(data))
        assertContentEquals(shortArrayOf(0, Short.MAX_VALUE, (-Short.MAX_VALUE).toShort(), Short.MAX_VALUE), PcmFramer.int16(floatArrayOf(0f, 1f, -1f, 2f)))
        assertEquals(1, PcmFramer.samples(byteArrayOf(1, 0, 7)).size, "a trailing half sample is ignored")
    }

    @Test fun levelsAreInDecibels() {
        assertEquals(-160f, BargeInDetector.level(ShortArray(0)))
        assertEquals(-160f, BargeInDetector.level(ShortArray(10)))
        assertTrue(abs(BargeInDetector.level(frame(-20f)) + 20) < 1)
    }

    @Test fun echoUnderTheThresholdNeverFires() {
        val detector = BargeInDetector()
        repeat(200) { assertFalse(detector.feed(frame(-50f), 20)) }
    }

    @Test fun speechFiresOnceAfterTheOnset() {
        val detector = BargeInDetector(onsetMs = 120)
        val fired = List(20) { detector.feed(frame(-20f), 20) }
        assertEquals(5, fired.indexOf(true))
        assertEquals(1, fired.count { it })
    }

    @Test fun aClickDoesNotFire() {
        val detector = BargeInDetector(onsetMs = 120)
        assertFalse(detector.feed(frame(-10f), 20))
        assertFalse(detector.feed(frame(-60f), 20))
        assertFalse(detector.feed(frame(-10f), 20))
    }

    @Test fun aDipBetweenSyllablesStillCounts() {
        val detector = BargeInDetector()
        val fired = listOf(-20f, -20f, -20f, -60f, -20f, -20f, -20f).map { detector.feed(frame(it), 20) }
        assertEquals(6, fired.indexOf(true), "120 ms of speech inside 200 ms")
    }

    @Test fun itFiresAgainAfterAQuietWindow() {
        val detector = BargeInDetector()
        var fired = 0
        repeat(10) { if (detector.feed(frame(-20f), 20)) fired += 1 }
        repeat(10) { if (detector.feed(frame(-60f), 20)) fired += 1 }
        repeat(10) { if (detector.feed(frame(-20f), 20)) fired += 1 }
        assertEquals(2, fired)
    }

    @Test fun speakingOverTheAnswerStopsItWithin300ms() {
        val output = FakeOutput()
        val transport = FakeTransport()
        var clock = 0L
        val flush = BargeInFlush(output, transport, now = { clock })
        repeat(10) {
            flush.microphone(frame(-55f), 20)
            clock += 20
        }
        for (i in 0 until 20) {
            if (!output.isPlaying) break
            flush.microphone(frame(-18f), 20)
            clock += 20
        }
        assertEquals(1, output.flushes)
        assertEquals(1, transport.interrupts)
        val onset = assertNotNull(flush.lastOnset)
        val stopped = assertNotNull(flush.lastFlush)
        assertTrue(stopped - onset <= 300)
    }

    @Test fun nothingIsFlushedWhenNothingPlays() {
        val output = FakeOutput().apply { isPlaying = false }
        val transport = FakeTransport()
        val flush = BargeInFlush(output, transport, now = { 0 })
        repeat(20) { flush.microphone(frame(-18f), 20) }
        assertEquals(0, output.flushes)
        assertEquals(0, transport.interrupts)
    }

    @Test fun theServiceHearingSpeechAlsoStopsTheAnswer() {
        val output = FakeOutput()
        val transport = FakeTransport()
        BargeInFlush(output, transport, now = { 0 }).serviceHeardSpeech()
        assertEquals(1, output.flushes)
        assertEquals(1, transport.interrupts)
    }

    @Test fun theQuietGateKeepsTheOnsetAndAHangover() {
        val gate = QuietFrames()
        val sent = mutableListOf<ShortArray>()
        val quiet = ShortArray(480)
        val voice = ShortArray(480) { 500 }
        repeat(3_000) { gate.forward(quiet) { f -> sent += f } }
        assertEquals(75, sent.size, "open for 1.5 s after the microphone starts")
        gate.forward(voice) { f -> sent += f }
        assertEquals(91, sent.size, "300 ms of preroll, then the loud frame")
        assertContentEquals(voice, sent.last())
    }

    @Test fun aLiveTurnPrefersBluetoothThenAHeadsetThenTheLoudspeaker() {
        assertEquals(LiveRoute.BluetoothHeadset, LiveRoute.pick(listOf(LiveRoute.Earpiece, LiveRoute.Speaker, LiveRoute.WiredHeadset, LiveRoute.BluetoothHeadset)))
        assertEquals(LiveRoute.WiredHeadset, LiveRoute.pick(listOf(LiveRoute.Earpiece, LiveRoute.Speaker, LiveRoute.WiredHeadset)))
        assertEquals(LiveRoute.UsbHeadset, LiveRoute.pick(listOf(LiveRoute.Speaker, LiveRoute.UsbHeadset)))
        assertEquals(LiveRoute.Speaker, LiveRoute.pick(listOf(LiveRoute.Earpiece, LiveRoute.Speaker)), "the loudspeaker, not the earpiece")
        assertEquals(LiveRoute.Earpiece, LiveRoute.pick(listOf(LiveRoute.Earpiece)))
        assertEquals(null, LiveRoute.pick(emptyList()))
    }

    @Test fun eachLastMessageHasACause() {
        assertEquals(LiveEndCause.MacClosed, LiveEndCause.ended(null))
        assertEquals(LiveEndCause.MacClosed, LiveEndCause.ended(LiveUnavailable.ended("idle")))
        assertEquals(LiveEndCause.TimeLimit, LiveEndCause.ended(LiveUnavailable.SessionLimit))
        assertEquals(LiveEndCause.Budget, LiveEndCause.ended(LiveUnavailable.SpendLimit))
        assertEquals(LiveEndCause.PhonePaused, LiveEndCause.ended(LiveUnavailable.PhoneSuspended))
        for (locked in listOf(LiveUnavailable.NeedsUnlock, LiveUnavailable.LockedDisabled, LiveUnavailable.LockedOff)) {
            assertEquals(LiveEndCause.PhoneLocked, LiveEndCause.ended(locked))
        }
        assertEquals(LiveEndCause.PhoneSilent, LiveEndCause.ended(LiveUnavailable.PhoneUnreachable))
        assertEquals(LiveEndCause.MacEnded, LiveEndCause.ended(LiveUnavailable.Unreachable))
        assertEquals(LiveEndCause.Unsupported, LiveEndCause.ended(LiveUnavailable.Unsupported))
    }
}
