package com.specwithcode.sync

import com.specwithcode.wire.LiveVoice
import kotlinx.coroutines.CompletableDeferred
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
 * The Talk entry points' rules over the built-in turn. Port of the iOS `VoiceTalkTests` cases
 * that hold without GPT-Live audio: the tap rules, a turn that begins and ends once, the engine
 * choice and its spoken notice, and the voice shown beside Talk. Virtual time, sample engine.
 */
class VoiceTalkTest {
    /** A recognizer that hears scripted phrases, or waits until cancelled when none is left. */
    private class HeldListener : VoiceListener {
        val phrases = ArrayDeque<String>()
        var listens = 0
        private var held: CompletableDeferred<String>? = null

        override suspend fun listen(locale: String, hints: List<String>): String {
            listens += 1
            phrases.removeFirstOrNull()?.let { return it }
            val wait = CompletableDeferred<String>()
            held = wait
            return wait.await()
        }

        override fun cancel() {
            held?.complete("")
            held = null
        }
    }

    private class FakeLive : LiveTalkTurn {
        override var isSpeaking = false
        var interrupts = 0
        var stops = 0
        override fun interrupt() { interrupts += 1 }
        override fun stop() { stops += 1 }
    }

    private class Parts(
        val talk: VoiceTalk,
        val engine: FixtureEngine,
        val listener: HeldListener,
        val speaker: FakeSpeaker,
        val settings: VoiceSettings,
        val events: MutableList<String>,
        val model: AppModel,
    )

    private fun TestScope.make(
        speaker: FakeSpeaker = FakeSpeaker(finishAtOnce = true),
        liveSupported: Boolean = false,
        link: FakeLink? = null,
        configure: (VoiceSettings) -> Unit = {},
        runLive: (suspend (String) -> VoiceTurnStart.LiveOpen)? = null,
        traces: VoiceTurnTraceStore? = null,
    ): Parts {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val model = AppModel(engine)
        val preferences = MemoryPhonePreferences()
        val settings = VoiceSettings(preferences, liveSupported = liveSupported).also(configure)
        val clock = { testScheduler.currentTime }
        val picker = VoiceMachinePicker(preferences, backgroundScope, clock) { (engine.voiceStatus(it) as? VoiceStatusAnswer.Answered)?.status }
        val listener = HeldListener()
        val events = mutableListOf<String>()
        val talk = VoiceTalk(
            model = model,
            scope = backgroundScope,
            settings = settings,
            picker = picker,
            makeController = { persi ->
                PersiVoiceController(link ?: persi, listener, speaker, backgroundScope, audio = { events += "audio:$it" }, makeId = { "voice-${events.size}" })
            },
            now = clock,
            liveSupported = liveSupported,
            runLive = runLive ?: { VoiceTurnStart.LiveOpen.Failed(com.specwithcode.wire.LiveUnavailable.Unsupported) },
            traces = traces,
        )
        talk.hooks = VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" }, capture = { events += "capture" })
        return Parts(talk, engine, listener, speaker, settings, events, model)
    }

    /** Runs the turn's background work: the sample engine, the reply wait and the quiet poll. */
    private fun TestScope.settle() {
        advanceTimeBy(30_000)
        runCurrent()
    }

    @Test fun aTurnBeginsAndEndsOnceAndHearsTheSampleWords() = runTest {
        val parts = make()
        parts.listener.phrases += PersiVoiceController.FIXTURE_WORDS
        var words = ""
        backgroundScope.launch { words = parts.talk.talk() }
        settle()
        assertEquals(PersiVoiceController.FIXTURE_WORDS, words)
        assertEquals(PersiVoiceController.FIXTURE_WORDS, parts.engine.spokenSends.single().text)
        assertEquals("phone", parts.engine.spokenSends.single().origin?.surface)
        assertEquals(1, parts.events.count { it == "began" })
        assertEquals(1, parts.events.count { it == "ended" })
        assertFalse(parts.talk.isRunning)
        // The sample reply was read aloud once.
        assertEquals(1, parts.speaker.spoken.size)
        assertEquals("audio:Idle", parts.events.last { it.startsWith("audio:") })
    }

    @Test fun tappingAgainHangsUp() = runTest {
        val parts = make()
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertTrue(parts.talk.isRunning)
        assertEquals(VoicePhase.Listening, parts.talk.phase)
        assertEquals("", parts.talk.talk())
        settle()
        assertFalse(parts.talk.isRunning)
        assertTrue(parts.engine.spokenSends.isEmpty(), "a cancelled phrase sends nothing")
        assertEquals(1, parts.events.count { it == "ended" })
        assertEquals(1, parts.listener.listens, "the second tap opened no second microphone")
    }

    @Test fun aTapDuringABuiltInReplyStopsItAndStartsANewTurn() = runTest {
        val link = FakeLink()
        val parts = make(speaker = FakeSpeaker(), link = link)
        parts.listener.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        link.push(VoiceConversation(replyId = "r1", reply = "Two threads finished.", revision = 2))
        runCurrent()
        assertEquals(VoicePhase.Talking, parts.talk.phase)
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertTrue(parts.speaker.stops >= 1, "the reply stopped")
        assertEquals(VoicePhase.Listening, parts.talk.phase)
        assertEquals(2, parts.listener.listens)
        assertTrue(parts.talk.isRunning)
        parts.talk.stop()
        settle()
    }

    @Test fun aTapDuringALiveReplyStopsTheReplyAndKeepsTheSession() = runTest {
        val live = FakeLive()
        lateinit var talk: VoiceTalk
        val parts = make(liveSupported = true, configure = { it.engine = VoiceEngineChoice.GptLive }, runLive = {
            talk.liveTurn = live
            VoiceTurnStart.LiveOpen.Opened(null)
        })
        talk = parts.talk
        backgroundScope.launch { talk.talk() }
        settle()
        assertEquals("live", talk.lastPath)
        assertTrue(talk.isRunning)
        assertEquals(VoicePhase.Listening, talk.phase)
        live.isSpeaking = true
        talk.talk()
        assertEquals(1, live.interrupts)
        assertTrue(talk.isRunning, "the session stays open")
        live.isSpeaking = false
        talk.talk()
        assertEquals(1, live.stops)
        assertFalse(talk.isRunning)
        assertNull(talk.liveTurn)
        assertEquals(0, parts.listener.listens, "a live turn never opens the built-in recognizer")
    }

    @Test fun stopDuringOpenCannotStartTheMicrophone() = runTest {
        val opening = CompletableDeferred<VoiceTurnStart.LiveOpen>()
        val parts = make(liveSupported = true, configure = { it.engine = VoiceEngineChoice.GptLive }, runLive = { opening.await() })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertTrue(parts.talk.isRunning)
        parts.talk.stop()
        opening.complete(VoiceTurnStart.LiveOpen.Failed(com.specwithcode.wire.LiveUnavailable.Unreachable))
        settle()
        assertFalse(parts.talk.isRunning)
        assertEquals(0, parts.listener.listens)
        assertTrue(parts.speaker.spoken.isEmpty(), "a stopped start says no notice")
    }

    @Test fun anEngineNeverChosenStaysBuiltInWithoutAWordOnAPhoneWithoutLiveVoice() = runTest {
        val parts = make()
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("built-in: no live voice on this phone", parts.talk.lastPath)
        assertFalse(parts.settings.engineChosen, "a ready computer does not choose GPT-Live for a phone that lacks it")
        assertTrue(parts.speaker.spoken.none { it.contains("GPT-Live") })
        assertEquals("Hello", parts.engine.spokenSends.single().text)
    }

    @Test fun withScribeOnANeverChosenEngineReadsStatusBesideListeningAndLeavesATrace() = runTest {
        val traces = VoiceTurnTraceStore(MemoryPhonePreferences())
        val parts = make(traces = traces, configure = { it.transcribeWithElevenLabs = true })
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        // Scribe learns the computer can transcribe; GPT-Live is still not chosen for this phone.
        assertTrue(parts.settings.scribeReady)
        assertFalse(parts.settings.engineChosen)
        assertEquals(VoiceEngineChoice.BuiltIn, parts.settings.engine)
        val trace = traces.turns.single()
        assertEquals("built-in: no live voice on this phone", trace.path)
        assertTrue(trace.readyMs >= 0)
        // No words in the trace.
        assertFalse(trace.toString().contains("Hello"))
    }

    @Test fun gptLiveChosenOnAPhoneWithoutItSaysWhyThenListens() = runTest {
        val parts = make(configure = { it.engine = VoiceEngineChoice.GptLive })
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("GPT-Live is not available on this phone yet. Using built-in voice.", parts.speaker.spoken.first())
        assertEquals("built-in: start failed: unsupported", parts.talk.lastPath)
        assertEquals(1, parts.listener.listens)
        assertEquals("Hello", parts.engine.spokenSends.single().text)
    }

    @Test fun builtInChosenReadsNoStatusAndSaysNothingFirst() = runTest {
        val parts = make(liveSupported = true, configure = { it.engine = VoiceEngineChoice.BuiltIn })
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("built-in: chosen", parts.talk.lastPath)
        assertEquals(1, parts.speaker.spoken.size, "only the reply was read")
    }

    @Test fun whatNeedsMeAsksWithoutListening() = runTest {
        val parts = make()
        backgroundScope.launch { parts.talk.ask(PersiVoiceController.WHAT_NEEDS_ME) }
        settle()
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, parts.engine.spokenSends.single().text)
        assertEquals(0, parts.listener.listens)
        assertEquals(listOf("began", "ended"), parts.events.filter { it == "began" || it == "ended" })
    }

    @Test fun aSubstitutedVoiceShowsBesideTalkUntilTheChosenOneReturns() = runTest {
        val sarah = "elevenlabs:sample-sarah"
        val parts = make(liveSupported = true, configure = { it.engine = VoiceEngineChoice.GptLive; it.liveVoiceId = sarah }, runLive = {
            VoiceTurnStart.LiveOpen.Opened("gpt:cedar")
        })
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals("Cedar", parts.talk.state.value.substitute)
        parts.talk.voiceChanged(sarah)
        assertNull(parts.talk.state.value.substitute)
        parts.talk.stop()
    }

    @Test fun theVoiceMenuGroupsVoicesAndShowsOnlyForGptLive() {
        val settings = VoiceSettings(MemoryPhonePreferences())
        val groups = LiveVoiceSections.of(FixtureVoice.voices)
        assertEquals(listOf("ElevenLabs", "GPT-Live"), groups.map { it.title })
        assertEquals(listOf("Sarah"), groups.first().voices.map { it.name })
        assertEquals(listOf("GPT-Live"), LiveVoiceSections.of(FixtureVoice.voices.filter { it.provider == LiveVoice.Provider.GptLive }).map { it.title })
        assertFalse(LiveVoiceSections.showsMenu(settings))
        settings.engine = VoiceEngineChoice.GptLive
        assertFalse(LiveVoiceSections.showsMenu(settings), "no voices listed yet")
        settings.apply(FixtureVoice.status)
        assertTrue(LiveVoiceSections.showsMenu(settings))
    }

    /** Persi turned off after a turn: the next turn sends nothing to the seat the first one opened. */
    @Test fun aTurnFollowsPersisSeatAsItIsNow() = runTest {
        val parts = make()
        parts.listener.phrases += PersiVoiceController.FIXTURE_WORDS
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(1, parts.engine.spokenSends.size)
        parts.model.update { it.copy(aide = null) }
        parts.listener.phrases += "Anything else?"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(1, parts.engine.spokenSends.size, "nothing went to the old seat")
        assertEquals(PersiVoiceController.NO_PERSI_LINE, parts.speaker.spoken.last())
        assertFalse(parts.talk.isRunning)
    }

    /** Stop while Persi thinks: neither the reply that comes later nor the no-answer line is read aloud. */
    @Test fun afterStopALaterReplyIsNotReadAloud() = runTest {
        val link = FakeLink()
        val parts = make(link = link)
        parts.listener.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.talk.stop()
        assertFalse(parts.talk.isRunning)
        link.push(VoiceConversation(replyId = "r1", reply = "A private answer.", revision = 2))
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS + 1_000)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "nothing is read after Stop: ${parts.speaker.spoken}")
        assertTrue(link.closed >= 1, "the turn let Persi's chat go")
    }

    /** A turn that ended normally reads only its own reply; a later one in the same chat stays silent. */
    @Test fun aFinishedTurnReadsNoLaterReply() = runTest {
        val link = FakeLink()
        val parts = make(link = link)
        parts.listener.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        link.push(VoiceConversation(replyId = "r1", reply = "Two threads finished.", revision = 2))
        settle()
        assertFalse(parts.talk.isRunning)
        assertEquals(listOf("Two threads finished."), parts.speaker.spoken)
        link.push(VoiceConversation(replyId = "r2", reply = "Another answer, for nobody.", revision = 3))
        settle()
        assertEquals(listOf("Two threads finished."), parts.speaker.spoken)
    }

    /** Stop while the model still loads Persi: the queued question is never sent, not even once Persi shows up. */
    @Test fun stopWhileTheModelLoadsSendsNoQuestion() = runTest {
        val parts = make()
        // The sample engine loads first; then the model reads as loading again, as on a cold start.
        runCurrent()
        parts.model.update { it.copy(isLoading = true) }
        backgroundScope.launch { parts.talk.ask(PersiVoiceController.WHAT_NEEDS_ME) }
        runCurrent()
        assertTrue(parts.talk.isRunning)
        parts.talk.stop()
        assertFalse(parts.talk.isRunning)
        parts.model.update { it.copy(isLoading = false) }
        settle()
        assertTrue(parts.engine.spokenSends.isEmpty(), "nothing was sent after Stop")
        assertTrue(parts.speaker.spoken.isEmpty())
        assertEquals(listOf("began", "ended"), parts.events.filter { it == "began" || it == "ended" })
    }

    /** A typed question holds the engine but never starts the microphone service; a Talk turn does, before it listens. */
    @Test fun onlyATurnThatListensStartsTheMicrophoneService() = runTest {
        val parts = make()
        backgroundScope.launch { parts.talk.ask(PersiVoiceController.WHAT_NEEDS_ME) }
        settle()
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, parts.engine.spokenSends.single().text)
        assertEquals(listOf("began", "ended"), parts.events.filter { it == "began" || it == "ended" || it == "capture" })
        parts.listener.phrases += "Hello"
        backgroundScope.launch { parts.talk.talk() }
        settle()
        assertEquals(
            listOf("began", "ended", "began", "capture", "ended"),
            parts.events.filter { it == "began" || it == "ended" || it == "capture" },
        )
        assertEquals(1, parts.listener.listens)
    }

    /** Stop while the spoken words are still going out: the send that returns later starts no reply wait and no quiet poll. */
    @Test fun stopWhileTheWordsAreSendingReadsNothingLater() = runTest {
        val link = FakeLink().apply { sending = CompletableDeferred() }
        val parts = make(link = link)
        parts.listener.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.talk.stop()
        assertFalse(parts.talk.isRunning)
        link.sending?.complete(Unit)
        runCurrent()
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS * 2)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "nothing is read after Stop: ${parts.speaker.spoken}")
        assertFalse(parts.events.contains("audio:Speaking"), "no audio taken after Stop: ${parts.events}")
        assertEquals(1, parts.events.count { it == "ended" })
    }

    /** A typed question has no notification with Stop, so leaving the app ends it and its answer is not read aloud. */
    @Test fun leavingTheAppEndsATypedQuestion() = runTest {
        val link = FakeLink()
        val parts = make(link = link)
        backgroundScope.launch { parts.talk.ask(PersiVoiceController.WHAT_NEEDS_ME) }
        runCurrent()
        assertTrue(parts.talk.isRunning)
        assertFalse("capture" in parts.events, "a typed question starts no microphone service")
        parts.talk.leftFront()
        assertFalse(parts.talk.isRunning)
        assertEquals(1, parts.events.count { it == "ended" })
        link.push(VoiceConversation(replyId = "r1", reply = "Two threads need you.", revision = 2))
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS * 2)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "nothing is read once the app left: ${parts.speaker.spoken}")
    }

    /** A turn that listens keeps going when the app leaves: its microphone service shows Stop. */
    @Test fun leavingTheAppKeepsATurnThatListens() = runTest {
        val link = FakeLink()
        val parts = make(link = link)
        parts.listener.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertTrue("capture" in parts.events)
        parts.talk.leftFront()
        assertTrue(parts.talk.isRunning)
        link.push(VoiceConversation(replyId = "r1", reply = "Two threads finished.", revision = 2))
        settle()
        assertEquals(listOf("Two threads finished."), parts.speaker.spoken)
    }
}
