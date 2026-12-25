package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import com.specwithcode.wire.WireJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.ListSerializer
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** A relay channel that answers at once, or holds `open` like a computer still connecting. The iOS tests' `FakeChannel`. */
class FakeLiveChannel : LiveRelayChannel {
    val sent = mutableListOf<LiveUplink>()
    val requests = mutableListOf<LiveSessionRequest>()
    var failure: Exception? = null
    var deliver: ((LiveDownlink) -> Unit)? = null
    var nextSeq = 0
    var cancels = 0
    var holdOpen = false
    var endOnOpen: LiveDownlink.Ended? = null
    private var waiting: CompletableDeferred<Unit>? = null

    fun releaseOpen() {
        holdOpen = false
        waiting?.complete(Unit)
        waiting = null
    }

    override suspend fun open(request: LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): LiveSessionInfo {
        requests += request
        if (holdOpen) CompletableDeferred<Unit>().also { waiting = it }.await()
        failure?.let { throw it }
        deliver = onMessage
        // The computer ends the session before the open has returned to the phone.
        endOnOpen?.let { onMessage(it) }
        return LiveSessionInfo(sessionId = "live-1", secondsLeft = 900, nextSeq = nextSeq)
    }

    override fun send(message: LiveUplink) { sent += message }
    override fun cancel() { cancels += 1 }
}

class FakeMicrophone : LiveMicrophone {
    var feed: ((ShortArray) -> Unit)? = null
    var fails = false
    var stops = 0
    override fun start(onSamples: (ShortArray) -> Unit) {
        if (fails) throw SecurityException("RECORD_AUDIO refused")
        feed = onSamples
    }

    override fun stop() { stops += 1 }
}

/** Plays until flushed or stopped, as the iOS `FakePlayback`. */
class FakePlayback : LivePlayback {
    val played = mutableListOf<ByteArray>()
    var flushes = 0
    var stops = 0
    override val isPlaying: Boolean get() = played.isNotEmpty() && flushes == 0 && stops == 0
    override fun play(pcm: ByteArray) { played += pcm }
    override fun flush() { flushes += 1 }
    override fun stop() { stops += 1 }
}

/** Plays until flushed, and again when more audio arrives (1886). The iOS `ReplyPlayback`. */
class ReplyPlayback : LivePlayback {
    val played = mutableListOf<ByteArray>()
    var flushes = 0
    var playing = false
    override val isPlaying: Boolean get() = playing
    override fun play(pcm: ByteArray) {
        played += pcm
        playing = true
    }

    override fun flush() {
        flushes += 1
        playing = false
    }

    override fun stop() { playing = false }
}

private class NetworkDown : Exception()

private fun LiveUplink.isAudio() = this is LiveUplink.Audio

/**
 * The relay transport and one live turn on the phone. Ports of the iOS `LiveWireTests`,
 * `RelayLiveTransportTests`, `LiveTurnTests` and `LiveInterruptTests`, with a fake channel,
 * microphone and speaker and a clock the test moves.
 */
class LiveTurnTest {
    private val request = LiveSessionRequest(turnId = "turn-0001", locale = "en-US")
    private val piece = ByteArray(960) { 1 }

    @Test fun messagesRoundTripAsJson() {
        val up = listOf(LiveUplink.Audio(3, byteArrayOf(1, 2, 3, 4)), LiveUplink.Interrupt, LiveUplink.Close)
        val down = listOf(LiveDownlink.Audio(byteArrayOf(9, 8)), LiveDownlink.SpeechStarted, LiveDownlink.Heard("what needs me"), LiveDownlink.Ended("spendLimit"), LiveDownlink.Ended(null))
        val upSerializer = ListSerializer(LiveUplink.serializer())
        val downSerializer = ListSerializer(LiveDownlink.serializer())
        assertEquals(up, WireJson.decodeFromString(upSerializer, WireJson.encodeToString(upSerializer, up)))
        assertEquals(down, WireJson.decodeFromString(downSerializer, WireJson.encodeToString(downSerializer, down)))
        assertEquals("""{"interrupted":{}}""", WireJson.encodeToString(LiveDownlink.serializer(), LiveDownlink.Interrupted))
        assertEquals(LiveDownlink.SpeechStarted, WireJson.decodeFromString(LiveDownlink.serializer(), """{"speechStarted":{}}"""))
    }

    /** An `ended` while the session opens closes the early microphone and fails the start; nothing runs on. */
    @Test fun anEndWhileOpeningClosesTheMicrophoneAndFailsTheStart() = runTest {
        val channel = FakeLiveChannel().apply { endOnOpen = LiveDownlink.Ended("spendLimit") }
        val microphone = FakeMicrophone()
        val playback = FakePlayback()
        val turn = LiveTurn(RelayLiveTransport(channel), microphone, playback, now = { 0L })
        turn.captureEarly = true
        var ends = 0
        turn.onEnd = { ends += 1 }
        val failure = assertFailsWith<LiveUnavailableException> { turn.start(request) }
        assertEquals(LiveUnavailable.SpendLimit, failure.reason)
        assertFalse(turn.isRunning)
        assertEquals(1, microphone.stops, "the microphone opened at the tap stays open")
        assertEquals(0, ends, "the failed start is the only report")
        // Nothing said afterwards reaches the closed session.
        microphone.feed?.invoke(ShortArray(PcmFramer.SAMPLES_PER_FRAME * 2) { 3_000 })
        assertTrue(channel.sent.none { it.isAudio() })
    }

    // RelayLiveTransport

    @Test fun audioIsNumberedAndTheSessionClosesOnce() = runTest {
        val channel = FakeLiveChannel()
        val transport = RelayLiveTransport(channel)
        assertEquals("live-1", transport.start(request).sessionId)
        transport.send(byteArrayOf(1, 0))
        transport.send(ByteArray(0))
        transport.send(byteArrayOf(2, 0))
        transport.interruptOutput()
        transport.stop()
        transport.stop()
        transport.send(byteArrayOf(3, 0))
        assertEquals(listOf(LiveUplink.Audio(0, byteArrayOf(1, 0)), LiveUplink.Audio(1, byteArrayOf(2, 0)), LiveUplink.Interrupt, LiveUplink.Close), channel.sent)
    }

    @Test fun aResumedSessionStartsAtTheNextSeqTheComputerExpects() = runTest {
        val channel = FakeLiveChannel().apply { nextSeq = 12 }
        val transport = RelayLiveTransport(channel)
        transport.start(request)
        transport.send(byteArrayOf(1, 0))
        assertEquals(listOf<LiveUplink>(LiveUplink.Audio(12, byteArrayOf(1, 0))), channel.sent)
    }

    @Test fun nothingIsSentBeforeTheSessionOpens() {
        val channel = FakeLiveChannel()
        val transport = RelayLiveTransport(channel)
        transport.send(byteArrayOf(1, 0))
        transport.interruptOutput()
        transport.stop()
        assertTrue(channel.sent.isEmpty())
    }

    @Test fun aRefusalKeepsItsReasonAndOtherErrorsAreUnreachable() = runTest {
        val channel = FakeLiveChannel()
        val transport = RelayLiveTransport(channel)
        channel.failure = LiveUnavailableException(LiveUnavailable.SpendLimit)
        assertEquals(LiveUnavailable.SpendLimit, assertFailsWith<LiveUnavailableException> { transport.start(request) }.reason)
        channel.failure = NetworkDown()
        assertEquals(LiveUnavailable.Unreachable, assertFailsWith<LiveUnavailableException> { transport.start(request) }.reason)
    }

    @Test fun downlinkBecomesEvents() = runTest {
        val channel = FakeLiveChannel()
        val transport = RelayLiveTransport(channel)
        val events = mutableListOf<LiveEvent>()
        val voices = mutableListOf<String>()
        transport.onEvent = { events += it }
        transport.onVoice = { voices += it }
        transport.start(request)
        channel.deliver?.invoke(LiveDownlink.Audio(byteArrayOf(5, 0)))
        channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        channel.deliver?.invoke(LiveDownlink.Heard("hi"))
        channel.deliver?.invoke(LiveDownlink.Voice("gpt:cedar"))
        channel.deliver?.invoke(LiveDownlink.Ended("nonsense"))
        assertEquals(listOf(LiveEvent.OutputAudio(byteArrayOf(5, 0)), LiveEvent.InputSpeechStarted, LiveEvent.Heard("hi"), LiveEvent.Ended(LiveUnavailable.Unreachable)), events)
        assertEquals(listOf("gpt:cedar"), voices)
        transport.stop()
        assertTrue(channel.sent.isEmpty(), "a session the computer ended is not closed again")
    }

    // LiveTurn

    private class Parts(val channel: FakeLiveChannel, val mic: FakeMicrophone, val turn: LiveTurn)

    private fun parts(playback: LivePlayback, clock: () -> Long = { 0 }): Parts {
        val channel = FakeLiveChannel()
        val mic = FakeMicrophone()
        return Parts(channel, mic, LiveTurn(RelayLiveTransport(channel), mic, playback, clock))
    }

    @Test fun aQuietMinuteKeepsTheOnsetAndHangoverAndDropsSamplesBeforeAGap() = runTest {
        val (channel, mic, turn) = parts(FakePlayback()).let { Triple(it.channel, it.mic, it.turn) }
        turn.start(request)
        val quiet = ShortArray(480)
        val voice = ShortArray(480) { 500 }
        repeat(3_000) { mic.feed?.invoke(quiet) }
        assertEquals(75, channel.sent.size)
        mic.feed?.invoke(voice)
        assertEquals(91, channel.sent.size)
        assertEquals(LiveUplink.Audio(90, PcmFramer.bytes(voice)), channel.sent.last())
        repeat(100) { mic.feed?.invoke(quiet) }
        assertEquals(166, channel.sent.size)
        turn.pauseForLink()
        turn.resumeAfterLink()
        mic.feed?.invoke(voice)
        assertEquals(167, channel.sent.size)
        assertEquals(LiveUplink.Audio(166, PcmFramer.bytes(voice)), channel.sent.last())
        turn.stop()
    }

    @Test fun microphoneFramesReachTheComputerAndTheAnswerPlays() = runTest {
        val playback = FakePlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.mic.feed?.invoke(ShortArray(1_000))
        assertEquals(2, p.channel.sent.count { it.isAudio() }, "1000 samples are two whole 20 ms frames")
        p.channel.deliver?.invoke(LiveDownlink.Audio(byteArrayOf(1, 0, 2, 0)))
        assertEquals(listOf(byteArrayOf(1, 0, 2, 0).toList()), playback.played.map { it.toList() })
    }

    @Test fun speakingOverTheAnswerDropsItAndInterruptsTheService() = runTest {
        val playback = FakePlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(byteArrayOf(1, 0)))
        assertTrue(playback.isPlaying)
        repeat(10) { p.mic.feed?.invoke(frame(-20f)) }
        assertEquals(1, playback.flushes)
        assertTrue(LiveUplink.Interrupt in p.channel.sent)
    }

    @Test fun theServiceHearingSpeechAlsoDropsTheAnswer() = runTest {
        val playback = FakePlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(byteArrayOf(1, 0)))
        p.channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        assertEquals(1, playback.flushes)
        assertTrue(LiveUplink.Interrupt in p.channel.sent)
    }

    @Test fun theComputerEndingTheSessionEndsTheTurnWithItsReason() = runTest {
        val playback = FakePlayback()
        val p = parts(playback)
        val ended = mutableListOf<LiveUnavailable?>()
        p.turn.onEnd = { ended += it }
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Heard("what needs me"))
        p.channel.deliver?.invoke(LiveDownlink.Ended("sessionLimit"))
        assertEquals(listOf<LiveUnavailable?>(LiveUnavailable.SessionLimit), ended)
        assertEquals(listOf("what needs me"), p.turn.heard)
        assertTrue(p.mic.stops == 1 && playback.stops == 1)
        assertFalse(p.turn.isRunning)
        p.turn.stop()
        assertEquals(1, ended.size)
        assertFalse(LiveUplink.Close in p.channel.sent)
    }

    @Test fun stoppingClosesTheSession() = runTest {
        val p = parts(FakePlayback())
        p.turn.start(request)
        p.turn.stop()
        assertEquals(LiveUplink.Close, p.channel.sent.last())
        p.mic.feed?.invoke(ShortArray(960))
        assertEquals(LiveUplink.Close, p.channel.sent.last(), "audio after the end is not sent")
    }

    @Test fun noMicrophoneClosesTheSessionAndFallsBack() = runTest {
        val p = parts(FakePlayback())
        p.mic.fails = true
        assertEquals(LiveUnavailable.Unsupported, assertFailsWith<LiveUnavailableException> { p.turn.start(request) }.reason)
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), p.channel.sent)
        assertFalse(p.turn.isRunning)
        assertTrue(p.turn.microphoneError is SecurityException, "the refused microphone is kept as the detail")
    }

    @Test fun aRefusedSessionNeverOpensTheMicrophone() = runTest {
        val p = parts(FakePlayback())
        p.channel.failure = LiveUnavailableException(LiveUnavailable.NotSetUp)
        assertEquals(LiveUnavailable.NotSetUp, assertFailsWith<LiveUnavailableException> { p.turn.start(request) }.reason)
        assertNull(p.mic.feed)
    }

    // Interrupts (1886)

    private class Clock(var now: Long = 0)

    @Test fun aTapStopsTheReplyAndKeepsListening() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertTrue(p.turn.isSpeaking)
        p.turn.interrupt()
        assertTrue(!p.turn.isSpeaking && playback.flushes == 1)
        assertTrue(LiveUplink.Interrupt in p.channel.sent)
        assertEquals(0L, p.turn.lastInterruptDelayMs)
        assertTrue(p.turn.isRunning && p.mic.stops == 0, "the conversation goes on")
    }

    @Test fun audioOnItsWayAfterAFlushIsNotPlayedUntilTheComputerConfirms() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        p.turn.interrupt()
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(1, playback.played.size, "the old reply stays silent")
        p.channel.deliver?.invoke(LiveDownlink.Interrupted)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertTrue(playback.played.size == 2 && p.turn.isSpeaking, "the next reply plays")
    }

    @Test fun aComputerThatNeverConfirmsOnlyHoldsForAMoment() = runTest {
        val playback = ReplyPlayback()
        val clock = Clock()
        val p = parts(playback) { clock.now }
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        p.turn.interrupt()
        clock.now += 1_100
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(1, playback.played.size)
        clock.now += 200
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(2, playback.played.size)
    }

    @Test fun speakingOverTheReplyTwiceStopsItTwice() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        val loud = frame(-18f)
        repeat(8) { p.mic.feed?.invoke(loud) }
        assertEquals(1, playback.flushes)
        // The computer confirmed, a new reply began, and the person speaks over it too.
        p.channel.deliver?.invoke(LiveDownlink.Interrupted)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        repeat(8) { p.mic.feed?.invoke(loud) }
        assertEquals(2, playback.flushes)
        assertEquals(2, p.channel.sent.count { it == LiveUplink.Interrupt })
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(2, playback.played.size, "held after the second stop too, on the same clock tick")
    }

    @Test fun wordsHeardJustAfterAReplyEndedAreANormalTurn() = runTest {
        val playback = ReplyPlayback()
        val clock = Clock()
        val p = parts(playback) { clock.now }
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        playback.playing = false
        clock.now += 300
        p.channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        assertFalse(LiveUplink.Interrupt in p.channel.sent, "nothing was playing: no interrupt goes up")
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(2, playback.played.size, "the answer to them plays from its first piece")
    }

    @Test fun theComputerHearingWhatThePhoneAlreadyStoppedSendsNoSecondInterrupt() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        repeat(8) { p.mic.feed?.invoke(frame(-18f)) }
        // Late audio starts the player again inside the hold on some routes.
        playback.playing = true
        p.channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        assertEquals(1, p.channel.sent.count { it == LiveUplink.Interrupt })
        assertEquals(1, playback.flushes)
    }

    @Test fun theComputerHearingSpeechOverAPlayingReplyStopsItOnce() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        val local = mutableListOf<Boolean>()
        p.turn.onInterrupt = { local += it }
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        p.channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        assertTrue(playback.flushes == 1 && p.channel.sent.count { it == LiveUplink.Interrupt } == 1)
        assertEquals(listOf(false), local)
        assertNull(p.turn.lastInterruptDelayMs)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(1, playback.played.size, "held until the computer confirms")
        p.channel.deliver?.invoke(LiveDownlink.Interrupted)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(2, playback.played.size)
    }

    @Test fun theComputerHearingSpeechWithNothingPlayedChangesNothing() = runTest {
        val playback = ReplyPlayback()
        val p = parts(playback)
        p.turn.start(request)
        p.channel.deliver?.invoke(LiveDownlink.SpeechStarted)
        assertTrue(LiveUplink.Interrupt !in p.channel.sent && playback.flushes == 0)
        p.channel.deliver?.invoke(LiveDownlink.Audio(piece))
        assertEquals(1, playback.played.size)
    }

    @Test fun wordsSaidWhileTheSessionOpensAreSentOnceItIsOpen() = runTest {
        val p = parts(ReplyPlayback())
        p.turn.captureEarly = true
        p.channel.holdOpen = true
        val start = async { p.turn.start(request) }
        runCurrent()
        assertTrue(p.mic.feed != null, "the microphone opens before the session does")
        repeat(3) { p.mic.feed?.invoke(frame(-18f)) }
        assertTrue(p.channel.sent.isEmpty())
        p.channel.releaseOpen()
        start.await()
        assertEquals(listOf(0, 1, 2), p.channel.sent.mapNotNull { (it as? LiveUplink.Audio)?.seq }, "in order, from the first frame")
    }

    @Test fun aStopWhileTheSessionOpensClosesTheMicrophoneAtOnceAndSendsNothingSaid() = runTest {
        val p = parts(ReplyPlayback())
        p.turn.captureEarly = true
        p.channel.holdOpen = true
        val start = async { runCatching { p.turn.start(request) } }
        runCurrent()
        repeat(3) { p.mic.feed?.invoke(frame(-18f)) }
        p.turn.stop()
        assertEquals(1, p.mic.stops, "before the session answers, so the audio can be given back")
        p.channel.releaseOpen()
        assertTrue(start.await().exceptionOrNull() is LiveTurn.Abandoned)
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), p.channel.sent, "nothing said before the stop is sent")
        assertTrue(p.mic.stops == 1 && !p.turn.isRunning)
    }

    @Test fun aSessionThatFailsToOpenClosesTheEarlyMicrophone() = runTest {
        val p = parts(ReplyPlayback())
        p.turn.captureEarly = true
        p.channel.failure = LiveUnavailableException(LiveUnavailable.Unreachable)
        assertFailsWith<LiveUnavailableException> { p.turn.start(request) }
        assertTrue(p.mic.stops == 1 && !p.turn.isRunning)
    }

    @Test fun earlyAudioIsCappedAtThreeSeconds() = runTest {
        val p = parts(ReplyPlayback())
        p.turn.captureEarly = true
        p.channel.holdOpen = true
        val start = async { p.turn.start(request) }
        runCurrent()
        repeat(200) { p.mic.feed?.invoke(frame(-18f)) }
        p.channel.releaseOpen()
        start.await()
        val seqs = p.channel.sent.mapNotNull { (it as? LiveUplink.Audio)?.seq }
        assertEquals(RelayLiveTransport.EARLY_MAX, seqs.size, "the newest 3 s are kept")
        assertEquals((0 until RelayLiveTransport.EARLY_MAX).toList(), seqs)
    }
}
