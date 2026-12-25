package com.specwithcode.sync

import com.specwithcode.transport.TransportException
import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSendInput
import com.specwithcode.wire.LiveSessionRef
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import com.specwithcode.wire.RpcCause
import com.specwithcode.wire.ServerError
import com.specwithcode.wire.VoiceLockedPhone
import com.specwithcode.wire.VoiceMethod
import com.specwithcode.wire.VoiceSurface
import com.specwithcode.wire.WireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.int
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** The voice calls as the machine answers them, scripted per test. The iOS tests' `FakeVoiceRpc`. */
class FakeVoiceRpc : VoiceRpc {
    class Stream(val payload: JsonElement) {
        val values = Channel<JsonElement>(Channel.UNLIMITED)
        var stopped = false

        fun push(message: LiveDownlink) {
            values.trySend(WireJson.encodeToJsonElement(LiveDownlink.serializer(), message))
        }

        fun finish(error: Throwable? = null) {
            values.close(error)
        }
    }

    val calls = mutableListOf<Pair<String, JsonElement>>()
    val streams = mutableListOf<Stream>()
    var answer: (String, JsonElement) -> JsonElement = { _, _ -> JsonObject(emptyMap()) }
    var rejectStream = false

    /** While set, `voice.liveSend` waits for [release]. */
    var holdSends = false
    private val held = mutableListOf<CompletableDeferred<Unit>>()

    /** While set, every call waits here for a socket, before its `proceed` check and the wire. */
    var socket: CompletableDeferred<Unit>? = null

    /** Calls their `proceed` check withdrew before the wire. */
    val withdrawn = mutableListOf<Pair<String, JsonElement>>()

    override suspend fun call(method: String, payload: JsonElement, proceed: () -> Boolean): JsonElement {
        socket?.await()
        if (!proceed()) {
            withdrawn += method to payload
            throw VoiceRpc.Withdrawn()
        }
        calls += method to payload
        if (method == VoiceMethod.LIVE_SEND && holdSends) CompletableDeferred<Unit>().also { held += it }.await()
        return answer(method, payload)
    }

    override fun stream(method: String, payload: JsonElement): Flow<JsonElement> = flow {
        if (rejectStream) throw CancellationException("the voice login was released")
        val stream = Stream(payload)
        streams += stream
        try {
            for (value in stream.values) emit(value)
        } finally {
            stream.stopped = true
        }
    }

    fun release() {
        val waiting = held.toList()
        held.clear()
        waiting.forEach { it.complete(Unit) }
    }

    val sends: List<List<LiveUplink>>
        get() = calls.filter { it.first == VoiceMethod.LIVE_SEND }.map { WireJson.decodeFromJsonElement(LiveSendInput.serializer(), it.second).messages }

    companion object {
        /** A machine that opens `live-1` and confirms every seq it was sent. */
        fun scripted(): FakeVoiceRpc = FakeVoiceRpc().apply {
            answer = { method, payload ->
                when (method) {
                    VoiceMethod.LIVE_START -> WireJson.parseToJsonElement("""{"sessionId":"live-1","secondsLeft":1200,"nextSeq":0}""")
                    VoiceMethod.LIVE_SEND -> {
                        val input = WireJson.decodeFromJsonElement(LiveSendInput.serializer(), payload)
                        val last = input.messages.mapNotNull { (it as? LiveUplink.Audio)?.seq }.maxOrNull() ?: -1
                        JsonObject(mapOf("nextSeq" to JsonPrimitive(last + 1)))
                    }
                    else -> JsonObject(emptyMap())
                }
            }
        }
    }
}

/**
 * `voice.liveStart`, `voice.liveStream` and `voice.liveSend` as the phone uses them. Port of the
 * iOS `RpcLiveRelayChannelTests`: retries go at once, the flush timer only fires where a test
 * asks for it, and the clock is the test's virtual time.
 */
class RpcLiveRelayChannelTest {
    private fun TestScope.channel(rpc: FakeVoiceRpc, graceMs: Long = 20_000): RpcLiveRelayChannel =
        RpcLiveRelayChannel(
            rpc,
            backgroundScope,
            RpcLiveRelayChannel.Timing(graceMs = graceMs, flushAfterMs = 3_600_000),
            now = { testScheduler.currentTime },
            sleep = RpcLiveRelayChannel.yieldUnderAnHour,
        )

    private fun frame(seq: Int): LiveUplink = LiveUplink.Audio(seq, ByteArray(960) { (seq % 256).toByte() })

    private fun serverError(json: String) = ServerError.from(listOf(RpcCause.Fail(WireJson.parseToJsonElement(json))))

    private fun request(turnId: String) = LiveSessionRequest(turnId = turnId)

    @Test fun aReleasedLoginNeverRetriesACancelledSend() = runTest { releasedLogin(closing = false) }

    @Test fun aReleasedLoginNeverRetriesACancelledClose() = runTest { releasedLogin(closing = true) }

    private suspend fun TestScope.releasedLogin(closing: Boolean) {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        var attempts = 0
        rpc.answer = { method, payload ->
            if (method == VoiceMethod.LIVE_SEND) {
                attempts += 1
                if (attempts == 1) throw CancellationException("the voice login was released")
            }
            normal(method, payload)
        }
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-release")) { heard += it }
        runCurrent()
        val stream = rpc.streams.first()
        if (closing) channel.send(LiveUplink.Close) else (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        assertEquals(1, attempts)
        assertTrue(stream.stopped, "the stream is let go")
        assertEquals(if (closing) emptyList() else listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
        channel.cancel()
    }

    @Test fun losingALoginEndsAQuietTurnWithoutWaitingForAudio() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("quiet-release")) { heard += it }
        runCurrent()
        rpc.rejectStream = true
        rpc.streams.first().finish(TransportException.Closed())
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
        assertTrue(rpc.sends.isEmpty())
    }

    @Test fun aCancelledStreamDuringHangUpDoesNotAnnounceAFailure() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("quiet-close")) { heard += it }
        runCurrent()
        rpc.holdSends = true
        channel.send(LiveUplink.Close)
        runCurrent()
        rpc.streams.first().finish(CancellationException("released"))
        runCurrent()
        rpc.release()
        runCurrent()
        assertTrue(heard.isEmpty())
        assertEquals(listOf(listOf<LiveUplink>(LiveUplink.Close)), rpc.sends)
    }

    @Test fun itStartsThenListensOnTheSameSession() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        val info = channel.open(LiveSessionRequest(turnId = "turn-7f3a2c10", locale = "en-US", surface = VoiceSurface.Phone)) { heard += it }
        assertEquals("live-1", info.sessionId)
        assertEquals(VoiceMethod.LIVE_START, rpc.calls.first().first)
        assertEquals("turn-7f3a2c10", WireJson.decodeFromJsonElement(LiveSessionRequest.serializer(), rpc.calls.first().second).turnId)
        assertEquals("phone", rpc.calls.first().second.jsonObject["surface"]?.jsonPrimitive?.content)
        runCurrent()
        assertEquals("live-1", WireJson.decodeFromJsonElement(LiveSessionRef.serializer(), rpc.streams.first().payload).sessionId)
        rpc.streams[0].push(LiveDownlink.SpeechStarted)
        rpc.streams[0].push(LiveDownlink.Audio(byteArrayOf(1, 2)))
        rpc.streams[0].push(LiveDownlink.Ended("spendLimit"))
        runCurrent()
        assertEquals(listOf(LiveDownlink.SpeechStarted, LiveDownlink.Audio(byteArrayOf(1, 2)), LiveDownlink.Ended("spendLimit")), heard)
        channel.send(frame(0))
        runCurrent()
        assertTrue(rpc.sends.isEmpty(), "nothing goes up after the session ended")
    }

    /** 1742: a start its caller gave up is not sent again, so it cannot end a newer start's session. */
    @Test fun aCancelledStartStopsRetrying() = runTest {
        val rpc = FakeVoiceRpc()
        rpc.answer = { _, _ -> throw TransportException.Closed() }
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, now = { testScheduler.currentTime })
        val start = backgroundScope.async { channel.open(request("turn-7f3a2c10")) {} }
        advanceTimeBy(1_000)
        start.cancel()
        runCurrent()
        val sent = rpc.calls.size
        advanceTimeBy(5_000)
        assertEquals(sent, rpc.calls.size)
        assertTrue(sent >= 3, "it was retrying every 250 ms before the cancel")
    }

    @Test fun aStartThatNeverReachesTheMachineGivesUpAfterTheGraceWindow() = runTest {
        val rpc = FakeVoiceRpc()
        rpc.answer = { _, _ -> throw TransportException.TimedOut() }
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, now = { testScheduler.currentTime })
        val start = backgroundScope.async { runCatching { channel.open(request("turn-graceful")) {} } }
        advanceTimeBy(25_000)
        assertTrue(start.await().exceptionOrNull() is TransportException.TimedOut)
        assertEquals(81, rpc.calls.size, "every 250 ms for 20 s, then once more at the deadline")
    }

    @Test fun audioGoesUpInBatchesOfFiveWithOneCallInFlight() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        rpc.holdSends = true
        val channel = channel(rpc)
        channel.open(request("turn-batch01")) {}
        (0 until 4).forEach { channel.send(frame(it)) }
        runCurrent()
        assertTrue(rpc.sends.isEmpty(), "four frames wait for the fifth")
        channel.send(frame(4))
        runCurrent()
        assertEquals(1, rpc.sends.size)
        (5 until 12).forEach { channel.send(frame(it)) }
        runCurrent()
        assertEquals(1, rpc.sends.size, "one voice.liveSend in flight")
        rpc.holdSends = false
        rpc.release()
        runCurrent()
        assertEquals(listOf(5, 7), rpc.sends.map { it.size }, "the backlog goes in one call after a stall")
        assertEquals((0 until 12).map { frame(it) }, rpc.sends.flatten())
    }

    @Test fun aShortBatchGoesUpAfterTheFlushDelay() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, now = { testScheduler.currentTime })
        channel.open(request("turn-flush01")) {}
        channel.send(frame(0))
        runCurrent()
        assertTrue(rpc.sends.isEmpty())
        advanceTimeBy(101)
        runCurrent()
        assertEquals(listOf(listOf(frame(0))), rpc.sends)
    }

    @Test fun anInterruptGoesUpAtOnceAheadOfQueuedAudio() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-barge01")) {}
        channel.send(frame(0))
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        assertEquals(listOf(LiveUplink.Interrupt, frame(0)), rpc.sends.single())
    }

    @Test fun anInterruptDoesNotWaitForASendInFlight() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-barge02")) {}
        rpc.holdSends = true
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        assertEquals(1, rpc.sends.size)
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        assertEquals(2, rpc.sends.size)
        assertEquals(listOf<LiveUplink>(LiveUplink.Interrupt), rpc.sends[1], "on its own call, with the audio still in flight")
        rpc.holdSends = false
        rpc.release()
        runCurrent()
    }

    @Test fun aLateInterruptIsNotTriedAgain() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, RpcLiveRelayChannel.Timing(flushAfterMs = 3_600_000), now = { testScheduler.currentTime })
        channel.open(request("turn-barge03")) {}
        rpc.holdSends = true
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        // The interrupt's own call fails after more than a second: it is about a reply long gone.
        rpc.answer = { method, payload ->
            val input = if (method == VoiceMethod.LIVE_SEND) WireJson.decodeFromJsonElement(LiveSendInput.serializer(), payload) else null
            if (input?.messages == listOf(LiveUplink.Interrupt)) throw TransportException.TimedOut()
            normal(method, payload)
        }
        channel.send(LiveUplink.Interrupt)
        advanceTimeBy(1_500)
        rpc.holdSends = false
        rpc.release()
        runCurrent()
        // The answer is read at the call; the timed-out interrupt came back after 1.5 s.
        assertEquals(2, rpc.sends.size, "the audio batch and one interrupt; no retry")
    }

    @Test fun aFailedSendGoesAgainFromTheSameSeq() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        var failures = 1
        rpc.answer = { method, payload ->
            if (method == VoiceMethod.LIVE_SEND && failures > 0) {
                failures -= 1
                throw TransportException.Closed()
            }
            normal(method, payload)
        }
        val channel = channel(rpc)
        channel.open(request("turn-retry01")) {}
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        assertEquals(2, rpc.sends.size)
        assertEquals(rpc.sends[0], rpc.sends[1], "the same batch again; the machine drops seqs it has")
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        assertEquals(listOf<LiveUplink>(LiveUplink.Interrupt), rpc.sends[2], "confirmed frames are not sent a third time")
    }

    @Test fun sendsFailingPastTheGraceWindowEndTheTurn() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        rpc.answer = { method, payload -> if (method == VoiceMethod.LIVE_SEND) throw TransportException.Closed() else normal(method, payload) }
        val channel = channel(rpc, graceMs = 0)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-down001")) { heard += it }
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
    }

    @Test fun aDroppedStreamIsFollowedAgainOnTheSameSession() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-drop001")) { heard += it }
        runCurrent()
        assertEquals(1, rpc.streams.size)
        rpc.streams[0].finish(TransportException.Closed())
        runCurrent()
        assertEquals(2, rpc.streams.size)
        assertEquals("live-1", WireJson.decodeFromJsonElement(LiveSessionRef.serializer(), rpc.streams[1].payload).sessionId)
        rpc.streams[1].push(LiveDownlink.Heard("Is the release green?"))
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Heard("Is the release green?")), heard)
    }

    @Test fun aStreamGonePastTheGraceWindowEndsTheTurn() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc, graceMs = 0)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-grace01")) { heard += it }
        runCurrent()
        rpc.streams[0].finish(TransportException.Closed())
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
    }

    @Test fun aStreamThatStaysDownEndsTheTurnAfterTwentySeconds() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, now = { testScheduler.currentTime })
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-grace02")) { heard += it }
        runCurrent()
        rpc.streams[0].finish(TransportException.Closed())
        // Each resubscription fails at once while the computer is gone.
        var drops = 0
        while (heard.isEmpty() && testScheduler.currentTime < 30_000) {
            advanceTimeBy(250)
            runCurrent()
            rpc.streams.filter { !it.stopped }.forEach { it.finish(TransportException.Unreachable("Offline")); drops += 1 }
        }
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
        assertTrue(testScheduler.currentTime in 20_000..21_000, "ended at the grace window, not before")
        assertTrue(drops > 10)
    }

    @Test fun aRefusedStartFallsBackWithItsReason() = runTest {
        val rpc = FakeVoiceRpc()
        val error = serverError("""{"_tag":"VoiceConverseError","reason":"monthly-cap","message":"This month's GPT-Live limit is used up.","fallback":"builtin"}""")
        rpc.answer = { _, _ -> throw error }
        val channel = channel(rpc)
        assertEquals(LiveUnavailable.SpendLimit, assertFailsWith<LiveUnavailableException> { channel.open(request("turn-cap0001")) {} }.reason)
        assertTrue(rpc.streams.isEmpty())
    }

    @Test fun aLostSessionOnSendEndsTheTurn() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        val error = serverError("""{"_tag":"VoiceConverseError","reason":"not-found","message":"No such session."}""")
        rpc.answer = { method, payload -> if (method == VoiceMethod.LIVE_SEND) throw error else normal(method, payload) }
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-gone001")) { heard += it }
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue)), heard)
    }

    @Test fun closeIsTheLastThingSent() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-close01")) {}
        channel.send(frame(0))
        channel.send(LiveUplink.Close)
        runCurrent()
        // Audio still waiting at the hang-up is dropped: the close goes up alone.
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), rpc.sends.single())
        channel.send(frame(1))
        runCurrent()
        assertEquals(1, rpc.sends.size)
    }

    /**
     * The socket drops while five frames are on their way up: the batch waits for a socket. Stop
     * comes, then the socket. Only the close reaches the wire, never the batch, before or after.
     */
    @Test fun aBatchWaitingForASocketAtStopNeverReachesTheWire() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-socket1")) {}
        runCurrent()
        val socket = CompletableDeferred<Unit>()
        rpc.socket = socket
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        assertTrue(rpc.sends.isEmpty(), "the batch is waiting for a socket")
        channel.send(LiveUplink.Close)
        runCurrent()
        socket.complete(Unit)
        runCurrent()
        assertEquals(listOf(listOf<LiveUplink>(LiveUplink.Close)), rpc.sends, "audio went on the wire after Stop")
    }

    /** A batch scheduled at Stop but not yet running is not sent when it runs. */
    @Test fun aBatchScheduledAtStopIsNeverSent() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-sched01")) {}
        runCurrent()
        (0 until 5).forEach { channel.send(frame(it)) }
        channel.send(LiveUplink.Close)
        runCurrent()
        assertEquals(listOf(listOf<LiveUplink>(LiveUplink.Close)), rpc.sends, "audio went on the wire after Stop")
    }

    /** An interrupt still waiting for a socket at Stop is withdrawn, not sent after the close. */
    @Test fun anInterruptWaitingForASocketAtStopNeverReachesTheWire() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        channel.open(request("turn-socket2")) {}
        runCurrent()
        rpc.holdSends = true
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        val socket = CompletableDeferred<Unit>()
        rpc.socket = socket
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        channel.send(LiveUplink.Close)
        runCurrent()
        rpc.holdSends = false
        socket.complete(Unit)
        rpc.release()
        runCurrent()
        assertEquals(listOf(5), rpc.sends.dropLast(1).map { it.size }, "only the batch sent before Stop: ${rpc.sends}")
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), rpc.sends.last())
    }

    /** Stop with one to four frames waiting for the 100 ms flush: none of them goes up, only the close. */
    @Test fun aHangUpDropsTheAudioWaitingForTheFlush() = runTest {
        for (waiting in 1..4) {
            val rpc = FakeVoiceRpc.scripted()
            val transport = RelayLiveTransport(channel(rpc))
            transport.start(request("turn-drop0$waiting"))
            repeat(waiting) { transport.send(ByteArray(960) { 7 }) }
            transport.stop()
            runCurrent()
            assertEquals(listOf(listOf<LiveUplink>(LiveUplink.Close)), rpc.sends, "$waiting frames waiting")
        }
    }

    /** A batch failing when Stop comes is not tried again through the grace window: the close goes up alone. */
    @Test fun aHangUpStopsRetryingTheBatchInFlight() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val normal = rpc.answer
        rpc.answer = { method, payload ->
            val input = if (method == VoiceMethod.LIVE_SEND) WireJson.decodeFromJsonElement(LiveSendInput.serializer(), payload) else null
            if (input != null && input.messages.any { it is LiveUplink.Audio }) throw TransportException.Closed()
            normal(method, payload)
        }
        val channel = RpcLiveRelayChannel(rpc, backgroundScope, RpcLiveRelayChannel.Timing(flushAfterMs = 3_600_000), now = { testScheduler.currentTime })
        channel.open(request("turn-retry02")) {}
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        assertEquals(1, rpc.sends.size, "the batch went once and failed")
        channel.send(LiveUplink.Close)
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(1, rpc.sends.count { batch -> batch.any { it is LiveUplink.Audio } }, "the audio was tried again after Stop: ${rpc.sends}")
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), rpc.sends.last())
    }

    @Test fun theOldestAudioIsDroppedWhileTheLineIsDown() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        rpc.holdSends = true
        val channel = channel(rpc)
        channel.open(request("turn-queue01")) {}
        (0 until 5).forEach { channel.send(frame(it)) }
        runCurrent()
        channel.send(LiveUplink.Interrupt)
        runCurrent()
        // The line is stuck: 300 more frames wait, and only the newest 250 are kept.
        (5 until 305).forEach { channel.send(frame(it)) }
        rpc.holdSends = false
        rpc.release()
        runCurrent()
        val later = rpc.sends.drop(2).flatten().mapNotNull { (it as? LiveUplink.Audio)?.seq }
        assertEquals((55 until 305).toList(), later)
        assertTrue(rpc.sends.drop(2).all { it.size <= VoiceMethod.SEND_MAX }, "at most 25 messages per call")
    }

    @Test fun theTransportSpeaksThroughTheChannel() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val transport = RelayLiveTransport(channel(rpc))
        val events = mutableListOf<LiveEvent>()
        transport.onEvent = { events += it }
        transport.start(request("turn-whole01"))
        repeat(5) { transport.send(ByteArray(960)) }
        runCurrent()
        assertEquals(5, rpc.sends.single().size)
        rpc.streams[0].push(LiveDownlink.Ended("sessionLimit"))
        runCurrent()
        assertEquals(listOf<LiveEvent>(LiveEvent.Ended(LiveUnavailable.SessionLimit)), events)
    }

    @Test fun theSwitchTurnedOffMidCallEndsTheTurnAsLockedOff() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-switch1")) { heard += it }
        runCurrent()
        rpc.streams[0].finish(ServerError(ServerError.Kind.Authorization(null), VoiceLockedPhone.SWITCHED_OFF))
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.LockedOff.rawValue)), heard)
    }

    @Test fun aRefusedLoginEndsTheTurnAsNeedsUnlock() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-removed")) { heard += it }
        runCurrent()
        rpc.streams[0].finish(ServerError(ServerError.Kind.Authorization("voice:converse"), "No."))
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue)), heard)
    }

    @Test fun noLoginAtStartNeedsUnlocking() = runTest {
        val rpc = FakeVoiceRpc()
        rpc.answer = { _, _ -> throw TransportException.NeedsRepair() }
        assertEquals(LiveUnavailable.NeedsUnlock, assertFailsWith<LiveUnavailableException> { channel(rpc).open(request("turn-nologin")) {} }.reason)
        rpc.answer = { _, _ -> throw ServerError(ServerError.Kind.Authorization(null), VoiceLockedPhone.SWITCHED_OFF) }
        assertEquals(LiveUnavailable.LockedOff, assertFailsWith<LiveUnavailableException> { channel(rpc).open(request("turn-swoff01")) {} }.reason)
    }

    @Test fun limitReasonsReadInEitherSpelling() {
        assertEquals(LiveUnavailable.SessionLimit, LiveUnavailable.ended("timeLimit"))
        assertEquals(LiveUnavailable.SessionLimit, LiveUnavailable.ended("sessionLimit"))
        assertEquals(LiveUnavailable.SpendLimit, LiveUnavailable.ended("spendLimit"))
        assertEquals(LiveUnavailable.SpendLimit, LiveUnavailable.ended("monthly-cap"))
        assertEquals(null, LiveUnavailable.ended(null))
        assertEquals(null, LiveUnavailable.ended("phone"))
        assertEquals(LiveUnavailable.Unreachable, LiveUnavailable.ended("upstream"))
        assertEquals("You reached this month's GPT-Live limit.", VoiceEngineResolver.endNotice(LiveUnavailable.SpendLimit))
    }

    /** A removed phone: the reconnect is refused at the upgrade. */
    @Test fun aRefusedReconnectEndsTheTurnAsNeedsUnlock() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val channel = channel(rpc)
        val heard = mutableListOf<LiveDownlink>()
        channel.open(request("turn-gone0002")) { heard += it }
        runCurrent()
        rpc.streams[0].finish(TransportException.Closed())
        runCurrent()
        assertEquals(2, rpc.streams.size)
        rpc.streams[1].finish(TransportException.NeedsRepair())
        runCurrent()
        assertEquals(listOf<LiveDownlink>(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue)), heard)
    }

    @Test fun theSendResultIsReadAsTheNextSeq() {
        val result = FakeVoiceRpc.scripted().answer(VoiceMethod.LIVE_SEND, WireJson.encodeToJsonElement(LiveSendInput.serializer(), LiveSendInput("live-1", listOf(frame(3), frame(4)))))
        assertEquals(5, result.jsonObject["nextSeq"]?.jsonPrimitive?.int)
    }
}
