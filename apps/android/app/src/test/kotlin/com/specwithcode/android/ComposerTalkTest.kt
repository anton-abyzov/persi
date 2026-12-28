package com.specwithcode.android

import com.specwithcode.android.app.AppSession
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.voice.VoicePlatform
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.ui.voice.TalkLabels
import com.specwithcode.android.ui.voice.TalkTaps
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AudioClipPlayer
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureLiveRelay
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.LivePhase
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.PersiVoiceController
import com.specwithcode.sync.VoiceAudioUse
import com.specwithcode.sync.VoiceEngineChoice
import com.specwithcode.sync.VoiceListener
import com.specwithcode.sync.VoicePhase
import com.specwithcode.sync.VoiceSpeaker
import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveUplink
import kotlinx.coroutines.flow.MutableStateFlow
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
 * The composer's "End live talk" ends the turn in every phase (review round 2, R1): during a
 * built-in answer it opens no recognizer again, during GPT-Live speech it closes the session and
 * its microphone, and during a typed answer it never starts capture. The phone's parts are fakes
 * that count every microphone start.
 */
class ComposerTalkTest {
    /** A phone whose voice reads until stopped, and whose recognizer counts each start. */
    private class CountingPlatform : VoicePlatform {
        val phrases = ArrayDeque<String>()
        var listens = 0
        val spoken = mutableListOf<String>()

        override fun listener() = object : VoiceListener {
            override suspend fun listen(locale: String, hints: List<String>): String {
                listens += 1
                return phrases.removeFirstOrNull() ?: ""
            }

            override fun cancel() {}
        }

        private val voice = object : VoiceSpeaker {
            override var onFinish: (() -> Unit)? = null
            override var onStop: (() -> Unit)? = null
            override fun speak(text: String) { spoken += text }
            override fun stop() { onStop?.invoke() }
        }

        override fun systemVoice() = voice
        override fun clipPlayer() = object : AudioClipPlayer {
            override fun play(mp3: ByteArray, onEnd: (Boolean) -> Unit): Boolean = false
            override fun stop() {}
        }

        override fun audio(use: VoiceAudioUse) {}
        override fun began() {}
        override fun phase(phase: VoicePhase, spoken: String?) {}
        override fun ended() {}
    }

    private class Setup(val host: VoiceTalkHost, val engine: FixtureEngine, val platform: CountingPlatform)

    private fun TestScope.setup(sample: Boolean, relay: FixtureLiveRelay? = null): Setup {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val mode = if (sample) EngineMode.Sample(FixtureScenario.Default) else EngineMode.Live
        val sessions = MutableStateFlow(AppSession(AppModel(engine), mode, backgroundScope))
        val platform = CountingPlatform()
        val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { platform }, now = { testScheduler.currentTime })
        relay?.let { host.sampleLive = { it } }
        host.start()
        runCurrent()
        return Setup(host, engine, platform)
    }

    /** The composer's control as the button runs it, with its label as the button shows it. */
    private fun TestScope.tapComposer(host: VoiceTalkHost): String {
        val label = TalkLabels.composer(host.ui.value.isRunning)
        TalkTaps.composer(host.ui.value.isRunning, stop = host::stop) { host.talk() }
        runCurrent()
        return label
    }

    private fun TestScope.waitFor(ms: Long = 30_000, until: () -> Boolean) {
        var waited = 0L
        while (!until() && waited < ms) {
            advanceTimeBy(50)
            runCurrent()
            waited += 50
        }
    }

    @Test fun endDuringABuiltInAnswerEndsTheTurnWithoutListeningAgain() = runTest {
        val setup = setup(sample = false)
        setup.host.chooseEngine(VoiceEngineChoice.BuiltIn)
        setup.platform.phrases += "What changed today?"
        setup.host.talk()
        waitFor { setup.host.ui.value.phase == VoicePhase.Talking }
        assertEquals(VoicePhase.Talking, setup.host.ui.value.phase, "the answer is read")
        assertEquals(1, setup.platform.listens)
        assertEquals(TalkLabels.END_LIVE, tapComposer(setup.host))
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(1, setup.platform.listens, "End opened the recognizer again")
        assertFalse(setup.host.ui.value.isRunning)
    }

    @Test fun endDuringGptLiveSpeechClosesTheSessionAndItsMicrophone() = runTest {
        val relay = FixtureLiveRelay()
        val setup = setup(sample = true, relay = relay)
        setup.host.chooseEngine(VoiceEngineChoice.GptLive)
        setup.host.talk()
        advanceTimeBy(5_000)
        runCurrent()
        relay.push(LiveDownlink.Audio(ByteArray(24_000 * 2)))
        runCurrent()
        assertEquals(LivePhase.Speaking, setup.host.ui.value.live)
        assertEquals(TalkLabels.END_LIVE, tapComposer(setup.host))
        assertFalse(setup.host.ui.value.isRunning, "End only cut the reply; capture kept running")
        assertNull(setup.host.ui.value.live)
        assertEquals(LiveUplink.Close, relay.sent.last())
        assertFalse(relay.isOpen)
    }

    @Test fun endDuringATypedAnswerNeverStartsCapture() = runTest {
        val setup = setup(sample = false)
        setup.host.askWhatNeedsMe()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        assertEquals(TalkLabels.END_LIVE, tapComposer(setup.host))
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(0, setup.platform.listens, "End started capture during a typed answer")
        assertFalse(setup.host.ui.value.isRunning)
    }

    private fun TestScope.sample(scenario: FixtureScenario): Pair<AppSession, FixtureEngine> {
        val engine = FixtureEngine(scenario, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        return AppSession(AppModel(engine), EngineMode.Sample(scenario), backgroundScope) to engine
    }

    /** A Talk link can start its turn before the host hears of the session it opened with. */
    @Test fun aTurnRightAfterASessionSwitchGoesToTheNewSession() = runTest {
        for (typed in listOf(false, true)) {
            val (empty) = sample(FixtureScenario.Empty)
            val (next, engine) = sample(FixtureScenario.Default)
            val sessions = MutableStateFlow(empty)
            val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { CountingPlatform() }, now = { testScheduler.currentTime })
            host.start()
            runCurrent()
            sessions.value = next
            if (typed) host.askWhatNeedsMe() else host.talk()
            waitFor { engine.spokenSends.isNotEmpty() }
            val words = if (typed) PersiVoiceController.WHAT_NEEDS_ME else PersiVoiceController.FIXTURE_WORDS
            assertEquals(listOf(words), engine.spokenSends.map { it.text })
        }
    }

    /** The link asks about the microphone before the turn, in the same moment. */
    @Test fun theMicrophoneRuleFollowsASessionSwitchAtOnce() = runTest {
        val (sample) = sample(FixtureScenario.Default)
        val live = AppSession(sample.model, EngineMode.Live, backgroundScope)
        val sessions = MutableStateFlow(sample)
        val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { CountingPlatform() }, now = { testScheduler.currentTime })
        host.start()
        runCurrent()
        sessions.value = live
        assertTrue(host.needsMicrophone, "real machines need the microphone")
        runCurrent()
        sessions.value = sample
        assertFalse(host.needsMicrophone, "sample data needs none")
    }

    /** "Stop reply" in the live panel is the one control that interrupts and keeps listening. */
    @Test fun stopReplyInterruptsAndKeepsTheLiveSession() = runTest {
        val relay = FixtureLiveRelay()
        val setup = setup(sample = true, relay = relay)
        setup.host.chooseEngine(VoiceEngineChoice.GptLive)
        setup.host.talk()
        advanceTimeBy(5_000)
        runCurrent()
        relay.push(LiveDownlink.Audio(ByteArray(24_000 * 2)))
        runCurrent()
        setup.host.interruptReply()
        runCurrent()
        assertTrue(LiveUplink.Interrupt in relay.sent)
        assertTrue(setup.host.ui.value.isRunning)
        assertEquals(LivePhase.Listening, setup.host.ui.value.live)
        // Nothing plays now: a second "Stop reply" changes nothing.
        setup.host.interruptReply()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        setup.host.stop()
        runCurrent()
    }
}
