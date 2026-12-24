package com.specwithcode.sync

import com.specwithcode.transport.TransportException
import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import com.specwithcode.wire.VoiceSurface
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A Talk turn on GPT-Live through the computer, end to end in the JVM: the engine choice, the
 * session opened through a fake relay, the phone's microphone and speaker as fakes, and virtual
 * time. Port of the iOS `VoiceTalkTests` live cases, plus the relay drop, a refused microphone
 * and leaving the screen.
 */
class VoiceTalkLiveTest {
    /** The phone's microphone and speaker for one live turn. */
    private class FakeDevice : LiveAudioDevice {
        var feed: ((ShortArray) -> Unit)? = null
        var refuse = false
        var micStops = 0
        val played = mutableListOf<ByteArray>()
        var playing = false
        var flushes = 0
        var playbackStops = 0
        val listening: Boolean get() = feed != null

        override fun start(onSamples: (ShortArray) -> Unit) {
            if (refuse) throw SecurityException("RECORD_AUDIO refused")
            feed = onSamples
        }

        override fun stop() {
            if (feed != null) micStops += 1
            feed = null
            playing = false
            playbackStops += 1
        }

        override val isPlaying: Boolean get() = playing
        override fun play(pcm: ByteArray) {
            played += pcm
            playing = true
        }

        override fun flush() {
            flushes += 1
            playing = false
        }
    }

    private class Parts(
        val talk: VoiceTalk,
        val engine: FixtureEngine,
        val listener: FakeListener,
        val speaker: FakeSpeaker,
        val settings: VoiceSettings,
        val device: FakeDevice,
        val events: MutableList<String>,
        val traces: VoiceTurnTraceStore,
    )

    private fun TestScope.make(
        channel: (String) -> LiveRelayChannel?,
        configure: (VoiceSettings) -> Unit = {},
    ): Parts {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val model = AppModel(engine)
        val preferences = MemoryPhonePreferences()
        val settings = VoiceSettings(preferences).also(configure)
        val clock = { testScheduler.currentTime }
        val picker = VoiceMachinePicker(preferences, backgroundScope, clock) { (engine.voiceStatus(it) as? VoiceStatusAnswer.Answered)?.status }
        val listener = FakeListener()
        val speaker = FakeSpeaker(finishAtOnce = true)
        val device = FakeDevice()
        val events = mutableListOf<String>()
        val traces = VoiceTurnTraceStore(MemoryPhonePreferences())
        var turns = 0
        val talk = VoiceTalk(
            model = model,
            scope = backgroundScope,
            settings = settings,
            picker = picker,
            makeController = { persi -> PersiVoiceController(persi, listener, speaker, backgroundScope, audio = { events += "audio:$it" }, makeId = { "voice-${events.size}" }) },
            now = clock,
            traces = traces,
            live = VoiceTalk.LiveParts(
                channel = channel,
                audio = { device },
                locale = { "en-US" },
                release = { events += "release" },
                makeTurnId = { "turn-${++turns}-0000" },
            ),
        )
        talk.hooks = VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" })
        return Parts(talk, engine, listener, speaker, settings, device, events, traces)
    }

    private fun TestScope.settle(ms: Long = 5_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private fun TestScope.started(relay: FixtureLiveRelay = FixtureLiveRelay(), configure: (VoiceSettings) -> Unit = {}): Pair<Parts, FixtureLiveRelay> {
        val parts = make({ relay }, configure)
        backgroundScope.launch { parts.talk.talk() }
        settle()
        return parts to relay
    }

    /** The engine hold covers a GPT-Live turn: up through leaving the front, let go when the relay ends it. */
    @Test fun aGptLiveTurnHoldsTheEngineUntilItEnds() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay })
        val told = mutableListOf<Boolean>()
        val holds = EngineHolds { told += it }
        parts.talk.hooks = holds.holdingVoice(parts.talk.hooks)
        holds.scene(true)
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("live", parts.talk.lastPath)
        assertEquals(setOf(EngineHolds.VOICE), holds.holds)
        holds.scene(false)
        assertEquals(listOf(true), told, "the turn keeps the engine up in the background")
        relay.push(LiveDownlink.Ended(null))
        settle()
        assertFalse(parts.talk.isRunning)
        assertEquals(listOf(true, false), told, "the engine goes inactive once the turn ends")
    }

    @Test fun aReadyComputerRunsTheTurnLiveUntilItEnds() = runTest {
        val (parts, relay) = started()
        // Never chosen: the computer's ready answer chose GPT-Live for this phone.
        assertEquals(VoiceEngineChoice.GptLive, parts.settings.engine)
        assertEquals("live", parts.talk.lastPath)
        val request = relay.requests.single()
        assertEquals("en-US", request.locale)
        assertEquals(VoiceSurface.Phone, request.surface)
        assertEquals("turn-1-0000", request.turnId)
        assertTrue(parts.talk.isRunning && parts.talk.phase == VoicePhase.Listening && parts.device.listening)
        assertEquals(LivePhase.Listening, parts.talk.state.value.live)
        assertEquals(0, parts.listener.cancelled + parts.speaker.spoken.size, "live turns are heard on the computer")
        relay.push(LiveDownlink.Ended(null))
        settle()
        assertFalse(parts.talk.isRunning)
        assertFalse(parts.device.listening)
        assertNull(parts.talk.state.value.live)
        assertEquals(1, parts.events.count { it == "ended" })
        assertTrue("release" in parts.events, "the audio is given back")
        assertTrue(parts.speaker.spoken.isEmpty(), "a normal end says nothing")
    }

    @Test fun theChosenVoiceIsAskedForAndTheSpendIsKept() = runTest {
        val relay = FixtureLiveRelay().apply { info = info.copy(monthlySpentUsd = 2.5, monthlyCapUsd = 10.0, voice = "gpt:cedar") }
        val (parts, _) = started(relay) { it.liveVoiceId = "gpt:marin" }
        assertEquals("gpt:marin", relay.requests.single().voice)
        assertEquals("$2.50 of $10.00 this month", parts.settings.spend?.label)
        assertEquals("Cedar", parts.talk.state.value.substitute, "another voice spoke: it shows beside Talk")
        relay.push(LiveDownlink.Voice("gpt:marin"))
        assertNull(parts.talk.state.value.substitute, "the chosen voice is back")
        parts.talk.stop()
    }

    @Test fun theFirstAudioPlaysAndThePanelSaysPersiSpeaks() = runTest {
        val (parts, relay) = started()
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        assertEquals(1, parts.device.played.size)
        assertEquals(LivePhase.Speaking, parts.talk.state.value.live)
        assertTrue(parts.traces.turns.last().firstAudioMs >= 0, "the first reply audio is traced")
        assertEquals(VoicePhase.Listening, parts.talk.phase, "the turn's phase stays listening, as on the iPhone")
        // The phone played it all: the panel follows within a poll.
        parts.device.playing = false
        settle(VoiceTalk.SPEAKING_POLL_MS + 1)
        assertEquals(LivePhase.Listening, parts.talk.state.value.live)
        parts.talk.stop()
    }

    /** The Talk notification follows a live reply: Speaking while Persi's audio plays, Listening again after. */
    @Test fun theNotificationSaysSpeakingWhileALiveReplyPlays() = runTest {
        val (parts, relay) = started()
        val phases = mutableListOf<VoicePhase>()
        val base = parts.talk.hooks
        parts.talk.hooks = VoiceTalk.Hooks(began = base.began, ended = base.ended, phase = { phase, _ -> phases += phase })
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        assertEquals(VoicePhase.Talking, phases.lastOrNull(), "the service hears that Persi speaks: $phases")
        parts.device.playing = false
        settle(VoiceTalk.SPEAKING_POLL_MS + 1)
        assertEquals(VoicePhase.Listening, phases.lastOrNull(), "and that the microphone listens again: $phases")
        parts.talk.stop()
    }

    @Test fun speakingOverPersiStopsTheReplyAndKeepsTheSession() = runTest {
        val (parts, relay) = started()
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        // Frames arrive every 20 ms, as the microphone gives them.
        repeat(10) {
            parts.device.feed?.invoke(frame(-18f))
            advanceTimeBy(PcmFramer.FRAME_MS)
        }
        assertEquals(1, parts.device.flushes)
        assertTrue(LiveUplink.Interrupt in relay.sent)
        assertTrue(parts.talk.isRunning, "the conversation goes on")
        assertEquals(LivePhase.Listening, parts.talk.state.value.live)
        val interrupt = parts.traces.turns.last().interrupts.single()
        assertTrue(interrupt.startsWith("speech:") && interrupt.removePrefix("speech:").toLong() in 1..300, interrupt)
        // A tap during the next reply stops it too, and is traced as a tap.
        relay.push(LiveDownlink.Interrupted)
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        assertEquals("", parts.talk.talk())
        assertEquals(2, parts.device.flushes)
        assertEquals("tap:0", parts.traces.turns.last().interrupts.last())
        assertTrue(parts.talk.isRunning)
        // Nothing plays now: the next tap hangs up.
        parts.talk.talk()
        settle()
        assertFalse(parts.talk.isRunning)
        assertEquals(LiveUplink.Close, relay.sent.last())
    }

    @Test fun quietFramesStopGoingUpOnceTheSpeechEnds() = runTest {
        val (parts, relay) = started()
        val voice = ShortArray(480) { 600 }
        val quiet = ShortArray(480)
        repeat(50) { parts.device.feed?.invoke(voice) }
        repeat(200) { parts.device.feed?.invoke(quiet) }
        val audio = relay.sent.filterIsInstance<LiveUplink.Audio>()
        assertEquals(50 + QuietFrames.HANGOVER_FRAMES, audio.size, "1.5 s of quiet after the words, then nothing until speech")
        assertEquals((0 until audio.size).toList(), audio.map { it.seq })
        repeat(1) { parts.device.feed?.invoke(voice) }
        assertEquals(50 + QuietFrames.HANGOVER_FRAMES + QuietFrames.PREROLL_FRAMES + 1, relay.sent.filterIsInstance<LiveUplink.Audio>().size, "speech again brings its 300 ms preroll")
        parts.talk.stop()
    }

    @Test fun aDroppedRelayIsFollowedAgainAndALongDropEndsWithASpokenReason() = runTest {
        val rpc = FakeVoiceRpc.scripted()
        val parts = make({ RpcLiveRelayChannel(rpc, backgroundScope, now = { testScheduler.currentTime }) })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(1, rpc.streams.size)
        // A short drop: the stream is followed again on the same session.
        rpc.streams[0].finish(TransportException.Closed())
        settle(1_000)
        assertEquals(2, rpc.streams.size)
        rpc.streams[1].push(LiveDownlink.Heard("Is the release green?"))
        settle(100)
        assertTrue(parts.talk.isRunning, "recovered: the turn goes on")
        // The computer stays gone past the grace window.
        var waited = 0L
        while (parts.talk.isRunning && waited < 40_000) {
            rpc.streams.filter { !it.stopped }.forEach { it.finish(TransportException.Unreachable("Offline")) }
            settle(250)
            waited += 250
        }
        assertFalse(parts.talk.isRunning)
        assertEquals(listOf("Lost the connection to your computer."), parts.speaker.spoken)
        assertFalse(parts.device.listening)
        assertEquals(0, parts.listener.cancelled, "no built-in turn was started")
    }

    @Test fun aSessionThatCannotOpenFallsBackToBuiltInWithItsReason() = runTest {
        val relay = FixtureLiveRelay().apply { failure = LiveUnavailable.SpendLimit }
        val (parts, _) = started(relay)
        assertEquals("You reached this month's GPT-Live limit. Using built-in voice.", parts.speaker.spoken.first())
        assertEquals("built-in: start failed: spendLimit", parts.talk.lastPath)
        assertFalse(parts.device.listening, "the early microphone was let go")
        assertTrue("release" in parts.events, "the audio goes back before built-in voice runs")
        assertNull(parts.talk.state.value.live)
    }

    @Test fun aRefusedMicrophoneClosesTheSessionAndFallsBack() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay })
        parts.device.refuse = true
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("GPT-Live is not available on this phone yet. Using built-in voice.", parts.speaker.spoken.first())
        assertEquals("built-in: start failed: unsupported", parts.talk.lastPath)
        assertEquals(listOf<LiveUplink>(LiveUplink.Close), relay.sent, "the session that opened is closed")
        assertFalse(relay.isOpen)
    }

    @Test fun leavingTheScreenEndsTheSessionWithoutAWord() = runTest {
        val (parts, relay) = started()
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        // The task is swiped away, or the session changes (sample data on or off).
        parts.talk.end()
        settle()
        assertFalse(parts.talk.isRunning)
        assertEquals(LiveUplink.Close, relay.sent.last())
        assertFalse(relay.isOpen)
        assertFalse(parts.device.listening)
        assertFalse(parts.device.playing)
        assertTrue(parts.speaker.spoken.isEmpty())
        assertEquals(1, parts.events.count { it == "ended" })
        assertTrue("release" in parts.events)
    }

    @Test fun aStopWhileTheSessionOpensLetsTheMicrophoneGoAtOnce() = runTest {
        val relay = FakeLiveChannel().apply { holdOpen = true }
        val parts = make({ relay })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertTrue(parts.device.listening, "the microphone opens at the tap")
        assertEquals(LivePhase.Connecting, parts.talk.state.value.live)
        repeat(3) { parts.device.feed?.invoke(frame(-18f)) }
        parts.talk.stop()
        assertFalse(parts.device.listening, "before the computer answers")
        assertTrue("release" in parts.events)
        relay.releaseOpen()
        settle()
        assertFalse(parts.talk.isRunning)
        assertNull(parts.talk.state.value.live)
        assertTrue(relay.sent.isEmpty(), "nothing said before the stop is sent")
        assertTrue(parts.speaker.spoken.isEmpty(), "a stopped start says no notice")
    }

    @Test fun theComputerEndingAtALimitSaysWhy() = runTest {
        val (parts, relay) = started()
        relay.push(LiveDownlink.Ended("sessionLimit"))
        settle()
        assertEquals(listOf("This GPT-Live session reached its time limit."), parts.speaker.spoken)
        assertFalse(parts.talk.isRunning)
        assertEquals(1, parts.events.count { it == "ended" })
    }

    @Test fun theAudioStoppingUnderTheTurnEndsItAndSaysSo() = runTest {
        val (parts, relay) = started()
        parts.talk.liveAudioStopped(LiveRoute.ROUTE_CHANGED)
        settle()
        assertEquals(LiveUplink.Close, relay.sent.last())
        assertEquals(listOf(LiveRoute.ROUTE_CHANGED), parts.speaker.spoken)
        assertFalse(parts.talk.isRunning)
    }

    @Test fun builtInChosenNeverOpensALiveSession() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay }) { it.engine = VoiceEngineChoice.BuiltIn }
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle(30_000)
        assertTrue(relay.requests.isEmpty())
        assertFalse(parts.device.listening)
        assertEquals("Hello", parts.engine.spokenSends.single().text)
    }

    @Test fun noRelayToTheComputerFallsBack() = runTest {
        val parts = make({ null })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("Your computer is not reachable for GPT-Live. Using built-in voice.", parts.speaker.spoken.first())
        assertFalse(parts.device.listening)
    }

    /** The microphone opened at the tap stops while the computer still opens the session: the turn ends and says why, never stuck on Listening. */
    @Test fun theAudioStoppingWhileTheSessionOpensEndsTheTurnAndSaysSo() = runTest {
        val relay = FakeLiveChannel().apply { holdOpen = true }
        val parts = make({ relay })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(LivePhase.Connecting, parts.talk.state.value.live)
        parts.talk.liveAudioStopped(LiveRoute.ROUTE_CHANGED)
        assertFalse(parts.device.listening)
        assertTrue("release" in parts.events, "the audio and call mode are given back")
        relay.releaseOpen()
        settle()
        assertFalse(parts.talk.isRunning)
        assertNull(parts.talk.state.value.live)
        assertNull(parts.talk.liveTurn, "no session runs without a microphone")
        assertEquals(listOf(LiveRoute.ROUTE_CHANGED), parts.speaker.spoken)
        assertTrue(relay.sent.none { it is LiveUplink.Audio })
        assertEquals(1, parts.events.count { it == "ended" })
    }

    /** A tap during a live reply is traced once, by the live turn itself (iPhone `onInterrupt`). */
    @Test fun aTapDuringALiveReplyIsTracedOnce() = runTest {
        val (parts, relay) = started()
        relay.push(LiveDownlink.Audio(ByteArray(960) { 1 }))
        assertEquals("", parts.talk.talk())
        assertEquals(listOf("tap:0"), parts.traces.turns.last().interrupts)
        parts.talk.stop()
    }

    /**
     * "What needs me" during a live conversation: one turn at a time. The live session closes
     * first, and the microphone, the service and the engine hold end together with the turn;
     * no frame goes up after the live controls are gone.
     */
    @Test fun aQuestionDuringALiveTalkEndsItFirstAndNoFrameLeavesAfter() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay })
        val told = mutableListOf<Boolean>()
        val holds = EngineHolds { told += it }
        parts.talk.hooks = holds.holdingVoice(parts.talk.hooks)
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("live", parts.talk.lastPath)
        assertEquals(LivePhase.Listening, parts.talk.state.value.live)
        val feed = parts.device.feed!!
        val voice = ShortArray(480) { 600 }
        backgroundScope.launch { parts.talk.ask(PersiVoiceController.WHAT_NEEDS_ME) }
        runCurrent()
        assertNull(parts.talk.liveTurn, "the live turn ended before the question")
        assertFalse(parts.device.listening, "the live microphone is closed")
        assertEquals(LiveUplink.Close, relay.sent.last())
        settle(30_000)
        assertFalse(parts.talk.isRunning)
        assertNull(parts.talk.state.value.live)
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, parts.engine.spokenSends.single().text)
        assertTrue(holds.holds.isEmpty(), "the engine hold went with the turn")
        assertEquals(parts.events.count { it == "began" }, parts.events.count { it == "ended" })
        val sent = relay.sent.count { it is LiveUplink.Audio }
        repeat(20) { feed(voice) }
        assertEquals(sent, relay.sent.count { it is LiveUplink.Audio }, "no audio after the controls went")
    }

    /** The microphone opens at the tap, so the notification says Listening before the computer answers, and stops saying it when the start fails. */
    @Test fun theNotificationSaysListeningOnceTheMicrophoneOpens() = runTest {
        val relay = FakeLiveChannel().apply { holdOpen = true }
        val parts = make({ relay })
        val phases = mutableListOf<VoicePhase>()
        val base = parts.talk.hooks
        parts.talk.hooks = VoiceTalk.Hooks(began = base.began, ended = base.ended, phase = { phase, _ -> phases += phase })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertTrue(parts.device.listening, "the microphone opens at the tap")
        assertEquals(LivePhase.Connecting, parts.talk.state.value.live)
        assertEquals(VoicePhase.Listening, phases.lastOrNull(), "the notification says Listening while the microphone captures: $phases")
        parts.talk.stop()
        settle()
        assertFalse(parts.talk.isRunning)
    }

    /** A start that fails gives the microphone back, and the notification no longer says Listening. */
    @Test fun aFailedStartStopsSayingListening() = runTest {
        val relay = FakeLiveChannel().apply { holdOpen = true; failure = TransportException.Unreachable("Offline") }
        val parts = make({ relay })
        val phases = mutableListOf<VoicePhase>()
        parts.talk.hooks = VoiceTalk.Hooks(phase = { phase, _ -> phases += phase })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(listOf(VoicePhase.Listening), phases, "Listening while the session opens")
        relay.releaseOpen()
        settle(30_000)
        assertEquals(VoicePhase.Ready, phases.getOrNull(1), "the notification stops saying Listening once the start failed: $phases")
    }

    /**
     * A relay whose computer ends the session at the edge of the open: inside the open itself
     * ([inside]), or right after the phone's start returned and before the turn took it over.
     */
    private class EndsAtOpen(
        private val scope: kotlinx.coroutines.CoroutineScope,
        private val inside: Boolean,
        private val reason: String? = null,
        val relay: FixtureLiveRelay = FixtureLiveRelay(),
    ) : LiveRelayChannel {
        override suspend fun open(request: com.specwithcode.wire.LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): com.specwithcode.wire.LiveSessionInfo {
            val info = relay.open(request, onMessage)
            if (inside) relay.push(LiveDownlink.Ended(reason)) else scope.launch { relay.push(LiveDownlink.Ended(reason)) }
            return info
        }
        override fun send(message: LiveUplink) = relay.send(message)
        override fun cancel() = relay.cancel()
    }

    private fun TestScope.heldTurn(channel: LiveRelayChannel): Pair<Parts, EngineHolds> {
        val parts = make({ channel })
        val holds = EngineHolds()
        parts.talk.hooks = holds.holdingVoice(parts.talk.hooks)
        backgroundScope.launch { parts.talk.talk() }
        settle()
        return parts to holds
    }

    /** An end after the start returned and before the turn took the session over is not dropped. */
    @Test fun anEndRightAfterTheOpenEndsTheTurnFully() = runTest {
        val channel = EndsAtOpen(backgroundScope, inside = false)
        val (parts, holds) = heldTurn(channel)
        assertFalse(parts.talk.isRunning, "the turn stayed running on a dead session")
        assertFalse(parts.device.listening, "the microphone stayed open")
        assertFalse(channel.relay.isOpen)
        assertNull(parts.talk.liveTurn)
        assertNull(parts.talk.state.value.live)
        assertEquals(VoicePhase.Ready, parts.talk.phase)
        assertEquals(1, parts.events.count { it == "ended" }, "the microphone service was not ended")
        assertTrue("release" in parts.events, "the audio was not given back")
        assertTrue(holds.holds.isEmpty(), "the voice hold was kept")
    }

    /** The same end at a limit says why, as an end during the turn does. */
    @Test fun anEndAtALimitRightAfterTheOpenSaysWhyAndEnds() = runTest {
        val (parts, holds) = heldTurn(EndsAtOpen(backgroundScope, inside = false, reason = "sessionLimit"))
        assertEquals(listOf("This GPT-Live session reached its time limit."), parts.speaker.spoken)
        assertFalse(parts.talk.isRunning)
        assertFalse(parts.device.listening)
        assertTrue(holds.holds.isEmpty())
    }

    /** An end inside the open is a session that did not open: built-in voice takes the turn, the live microphone is shut. */
    @Test fun anEndWhileTheSessionOpensClosesTheLiveMicrophone() = runTest {
        val channel = EndsAtOpen(backgroundScope, inside = true, reason = "spendLimit")
        val (parts, holds) = heldTurn(channel)
        assertEquals("built-in: start failed: spendLimit", parts.talk.lastPath)
        assertFalse(parts.device.listening, "the live microphone stayed open")
        assertFalse(channel.relay.isOpen)
        assertNull(parts.talk.liveTurn)
        assertFalse(parts.talk.isRunning)
        assertTrue(holds.holds.isEmpty())
    }

    /** The microphone service refusing to start (Android 14 without the app in front) ends the turn it began. */
    @Test fun aHookThatThrowsAtTheStartEndsTheTurnAndLetsTheHoldGo() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay })
        val holds = EngineHolds()
        val events = parts.events
        parts.talk.hooks = holds.holdingVoice(
            VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" }, capture = { throw SecurityException("startForeground refused") }),
        )
        var thrown: Throwable? = null
        backgroundScope.launch { runCatching { parts.talk.talk() }.onFailure { thrown = it } }
        settle()
        assertTrue(thrown is SecurityException)
        assertFalse(parts.talk.isRunning, "the turn stayed running")
        assertFalse(parts.device.listening)
        assertTrue(relay.requests.isEmpty(), "no session opened")
        assertEquals(1, events.count { it == "ended" })
        assertTrue(holds.holds.isEmpty(), "the voice hold was kept")
    }

    /** A question whose start throws in the app's hook ends its turn and lets the hold go. */
    @Test fun aQuestionThatThrowsEndsItsTurn() = runTest {
        val parts = make({ FixtureLiveRelay() })
        val holds = EngineHolds()
        val events = parts.events
        parts.talk.hooks = holds.holdingVoice(
            VoiceTalk.Hooks(began = { throw IllegalStateException("notification refused") }, ended = { events += "ended" }),
        )
        var thrown: Throwable? = null
        backgroundScope.launch { runCatching { parts.talk.ask("What needs me?") }.onFailure { thrown = it } }
        settle()
        assertTrue(thrown is IllegalStateException, "the question did not throw: $thrown")
        assertFalse(parts.talk.isRunning, "the question's turn stayed running")
        assertEquals(1, events.count { it == "ended" })
        assertTrue(holds.holds.isEmpty(), "the voice hold was kept")
    }

    /** The app's end throwing still ends the turn's state and lets the hold go. */
    @Test fun anEndHookThatThrowsStillLetsTheHoldGo() = runTest {
        val relay = FixtureLiveRelay()
        val parts = make({ relay })
        val holds = EngineHolds()
        parts.talk.hooks = holds.holdingVoice(VoiceTalk.Hooks(ended = { throw IllegalStateException("service already gone") }))
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertTrue(parts.talk.isRunning)
        runCatching { parts.talk.stop() }
        assertFalse(parts.talk.isRunning)
        assertFalse(parts.device.listening)
        assertTrue(holds.holds.isEmpty(), "the voice hold was kept")
    }
}
