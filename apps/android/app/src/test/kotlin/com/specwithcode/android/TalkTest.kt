package com.specwithcode.android

import com.specwithcode.android.app.AppSession
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.voice.QuietVoiceSpeaker
import com.specwithcode.android.app.voice.ScriptedVoiceListener
import com.specwithcode.android.app.voice.TalkMicrophone
import com.specwithcode.android.app.voice.TalkUi
import com.specwithcode.android.app.voice.VoiceAudioRules
import com.specwithcode.android.app.voice.VoicePlatform
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.app.voice.VoiceTurnNotice
import com.specwithcode.android.ui.voice.TalkLabels
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AudioClipPlayer
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.PersiVoiceController
import com.specwithcode.sync.VoiceAudioUse
import com.specwithcode.sync.VoiceEngineChoice
import com.specwithcode.sync.VoiceListener
import com.specwithcode.sync.VoicePhase
import com.specwithcode.sync.VoiceSettings
import com.specwithcode.sync.VoiceSpeaker
import kotlinx.coroutines.flow.MutableStateFlow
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
import kotlin.test.fail

/**
 * Talk in the app: which parts a turn uses on sample data and on real machines, the microphone
 * service around each turn, the refused microphone, and the words of the controls and the
 * notification. A fake platform stands in for the recognizer, the voices and the service.
 */
class TalkTest {
    private class FakePlatform : VoicePlatform {
        val events = mutableListOf<String>()
        val phrases = ArrayDeque<String>()
        val spoken = mutableListOf<String>()

        /** Set to stand for a phone that can hand the recognizer its own capture (Android 13 and newer). */
        var captures = false
        override val capturesAudio: Boolean get() = captures

        override fun listener() = object : VoiceListener {
            override suspend fun listen(locale: String, hints: List<String>): String {
                events += "listen"
                return phrases.removeFirstOrNull() ?: ""
            }

            override fun cancel() {}
        }

        /** Hears the phrase and, when Scribe wants it, one second of 16 kHz audio for its recorder. */
        override fun listener(capture: com.specwithcode.android.app.voice.ScribeCapture) = object : VoiceListener {
            override suspend fun listen(locale: String, hints: List<String>): String {
                events += "listen"
                if (capture.wanted()) capture.recorder.append(ShortArray(16_000) { 400 }, 16_000.0)
                return phrases.removeFirstOrNull() ?: ""
            }

            override fun cancel() {}
        }

        private val voice = object : VoiceSpeaker {
            override var onFinish: (() -> Unit)? = null
            override var onStop: (() -> Unit)? = null
            override fun speak(text: String) {
                spoken += text
                onFinish?.invoke()
            }

            override fun stop() {}
        }

        override fun systemVoice() = voice
        override fun clipPlayer() = object : AudioClipPlayer {
            override fun play(mp3: ByteArray, onEnd: (Boolean) -> Unit): Boolean = fail("sample computers have no voice of their own")
            override fun stop() {}
        }

        override fun audio(use: VoiceAudioUse) {
            events += "audio:$use"
        }

        override fun began() {
            events += "began"
        }

        /** Set to stand for a microphone service Android refuses to start. */
        var refusal: com.specwithcode.sync.VoiceServiceLifecycle.Refusal? = null

        override fun beginCapture(): com.specwithcode.sync.VoiceServiceLifecycle.Refusal? = refusal ?: run {
            began()
            null
        }

        override fun phase(phase: VoicePhase, spoken: String?) {
            events += "phase:${phase.label}"
        }

        override fun ended() {
            events += "ended"
        }
    }

    private class Setup(val host: VoiceTalkHost, val engine: FixtureEngine, val platform: FakePlatform, val sessions: MutableStateFlow<AppSession>)

    private fun TestScope.setup(sample: Boolean): Setup {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val mode = if (sample) EngineMode.Sample(FixtureScenario.Default) else EngineMode.Live
        val sessions = MutableStateFlow(AppSession(AppModel(engine), mode, backgroundScope))
        val platform = FakePlatform()
        val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { if (sample) fail("sample data uses no phone parts") else platform }, now = { testScheduler.currentTime })
        host.start()
        runCurrent()
        return Setup(host, engine, platform, sessions)
    }

    private fun TestScope.settle() {
        advanceTimeBy(30_000)
        runCurrent()
    }

    @Test fun sampleDataHearsTheScriptedWordsWithoutAMicrophone() = runTest {
        val setup = setup(sample = true)
        assertTrue(setup.host.ui.value.available)
        assertFalse(setup.host.needsMicrophone, "sample data asks for no microphone")
        setup.host.talk()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        settle()
        assertEquals(PersiVoiceController.FIXTURE_WORDS, setup.engine.spokenSends.single().text)
        assertFalse(setup.host.ui.value.isRunning)
        assertEquals("", setup.host.ui.value.phaseLabel)
    }

    @Test fun realMachinesUseThePhonesPartsAndTheServiceAroundEachTurn() = runTest {
        val setup = setup(sample = false)
        assertTrue(setup.host.needsMicrophone)
        setup.platform.phrases += "What changed today?"
        setup.host.talk()
        settle()
        assertEquals("What changed today?", setup.engine.spokenSends.single().text)
        val events = setup.platform.events
        assertEquals(1, events.count { it == "began" })
        assertEquals(1, events.count { it == "ended" })
        assertTrue(events.indexOf("began") < events.indexOf("listen"))
        assertTrue("phase:Listening" in events && "phase:Thinking" in events)
        assertEquals("audio:Idle", events.last { it.startsWith("audio:") }, "the audio focus is given back")
        // The sample computer has no voice of its own: the phone's voice read the reply once.
        assertEquals(1, setup.platform.spoken.size)
    }

    @Test fun whatNeedsMeAsksWithoutListening() = runTest {
        val setup = setup(sample = false)
        setup.host.askWhatNeedsMe()
        settle()
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, setup.engine.spokenSends.single().text)
        assertFalse("listen" in setup.platform.events)
    }

    /** The iPhone's AskPersiQuestionIntent: the question trimmed, spelled as the app spells its names, and asked without listening. */
    @Test fun aTypedQuestionIsAskedWithoutListening() = runTest {
        val setup = setup(sample = false)
        assertFalse(setup.host.askQuestion("   "), "an empty question asks nothing")
        settle()
        assertTrue(setup.engine.spokenSends.isEmpty())
        assertTrue(setup.host.askQuestion("  which work trees are open?  "))
        settle()
        assertEquals("which worktrees are open?", setup.engine.spokenSends.single().text)
        assertFalse("listen" in setup.platform.events)
    }

    @Test fun aRefusedMicrophoneSaysSoBesideTalkUntilTheNextTap() = runTest {
        val setup = setup(sample = false)
        setup.host.microphoneDenied()
        runCurrent()
        assertEquals(TalkMicrophone.DENIED, setup.host.ui.value.notice)
        setup.host.dismissNotice()
        runCurrent()
        assertNull(setup.host.ui.value.notice)
        setup.host.microphoneDenied()
        setup.host.talk()
        runCurrent()
        assertNull(setup.host.ui.value.notice)
        setup.host.stop()
        settle()
    }

    @Test fun leavingSampleDataEndsTheTurn() = runTest {
        val setup = setup(sample = true)
        backgroundScope.launch { setup.host.talk() }
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        val engine = FixtureEngine(FixtureScenario.Empty, aideEnabled = false, scope = backgroundScope)
        setup.sessions.value = AppSession(AppModel(engine), EngineMode.Sample(FixtureScenario.Empty), backgroundScope)
        settle()
        assertFalse(setup.host.ui.value.isRunning)
        assertTrue(setup.engine.spokenSends.isEmpty(), "the stopped turn sent nothing")
        assertFalse(setup.host.ui.value.available, "no Persi in the new session")
    }

    @Test fun choosingAVoiceIsKeptAndShownInTheMenu() = runTest {
        val setup = setup(sample = false)
        val preferences = MemoryPhonePreferences()
        val settings = VoiceSettings(preferences)
        settings.engine = VoiceEngineChoice.GptLive
        settings.apply(com.specwithcode.sync.FixtureVoice.status)
        val ui = VoiceTalkHost.ui(available = true, turn = com.specwithcode.sync.VoiceTalkState(substitute = "Cedar"), settings = settings, notice = null)
        assertTrue(ui.showsVoiceMenu)
        assertEquals("Marin", ui.voiceLabel)
        assertEquals("gpt:marin", ui.chosenVoiceId, "the computer's default shows as chosen")
        assertEquals(listOf("ElevenLabs", "GPT-Live"), ui.voiceGroups.map { it.title })
        setup.host.chooseVoice("gpt:cedar")
        runCurrent()
        assertEquals("gpt:cedar", setup.host.ui.value.chosenVoiceId)
    }

    @Test fun theVoiceCardRereadsTheComputerAndKeepsBuiltInOnThisPhone() = runTest {
        val setup = setup(sample = false)
        assertEquals(VoiceSettings.NO_SPEND, setup.host.ui.value.settings.spend)
        setup.host.refreshVoiceStatus()
        runCurrent()
        val card = setup.host.ui.value.settings
        assertEquals("$1.25 of $10.00 this month", card.spend)
        // The sample computer has GPT-Live ready, but this phone cannot run it: Built-in stays.
        assertEquals(VoiceEngineChoice.BuiltIn, card.engine)
        assertFalse(card.engineChoosable)
        assertFalse(card.voiceChoosable)
        assertEquals("GPT-Live is not available on this phone yet.", card.engineNote)
        assertTrue(card.scribeAvailable)
        assertFalse(card.scribeShown, "a phone that cannot capture for Scribe hides the switch")
        assertEquals(VoiceSettings.SCRIBE_LINE, card.scribeSubtitle)
        assertTrue(card.replyMachineId != null && card.replyMachineName.isNotEmpty() && card.replyMachineOnline)
        assertTrue(listOf(VoiceSettings.CONSENT_LINE, VoiceSettings.SCRIBE_LINE).none { "iPhone" in it })
    }

    @Test fun scribeIsOffByDefaultAndItsWordsWinOnceSwitchedOn() = runTest {
        val setup = setup(sample = false)
        setup.platform.captures = true
        setup.host.refreshVoiceStatus()
        runCurrent()
        assertTrue(setup.host.ui.value.settings.scribeShown)
        assertFalse(setup.host.ui.value.settings.scribe)
        // Off: the phone's recognizer's words go to Persi.
        setup.platform.phrases += "What changed today?"
        setup.host.talk()
        settle()
        assertEquals("What changed today?", setup.engine.spokenSends.last().text)
        // On: the same phrase goes once to the computer's Scribe, whose words win.
        setup.host.setScribe(true)
        runCurrent()
        assertTrue(setup.host.ui.value.settings.scribe)
        setup.platform.phrases += "What change today"
        setup.host.talk()
        settle()
        assertEquals(PersiVoiceController.FIXTURE_WORDS, setup.engine.spokenSends.last().text)
    }

    @Test fun theReplyVoiceEditorSavesOneFieldOnTheVoiceComputer() = runTest {
        val setup = setup(sample = false)
        val editor = setup.host.replyVoiceEditor() ?: fail("Persi's computer has a reply voice")
        editor.load()
        assertEquals("elevenlabs", editor.state.saved?.provider)
        assertEquals("Sarah", editor.state.voiceLabel)
        editor.submit(com.specwithcode.wire.ReplyVoiceEdit.Provider("local"))
        assertEquals("local", editor.state.saved?.provider)
        assertEquals("sample-sarah", editor.state.saved?.elevenLabsVoiceId, "the voice was not resent")
    }

    @Test fun theControlsAndTheNotificationSayWhatTheTurnDoes() {
        assertEquals("Talk live with Persi", TalkLabels.composer(isRunning = false))
        assertEquals("End live talk", TalkLabels.composer(isRunning = true))
        assertEquals("Talk to Persi", TalkLabels.TALK)
        assertEquals("Thinking", TalkUi(isRunning = true, phase = VoicePhase.Thinking).phaseLabel)
        assertEquals("", TalkUi(isRunning = false, phase = VoicePhase.NeedsYou).phaseLabel)
        assertEquals(VoiceTurnNotice("Persi", "Listening", listening = true), VoiceTurnNotice.of(VoicePhase.Listening))
        assertEquals(VoiceTurnNotice("Persi", "Needs you", listening = false), VoiceTurnNotice.of(VoicePhase.NeedsYou))
        assertEquals("Stop", VoiceTurnNotice.STOP)
        assertTrue(TalkMicrophone.asksFirst(needsMicrophone = true, granted = false))
        assertFalse(TalkMicrophone.asksFirst(needsMicrophone = true, granted = true))
        assertFalse(TalkMicrophone.asksFirst(needsMicrophone = false, granted = false))
        // The Talk notification with Stop needs Android 13's notification permission, which
        // builds without push never asked for: a real turn asks for it once, beside the microphone.
        val mic = android.Manifest.permission.RECORD_AUDIO
        val notifications = android.Manifest.permission.POST_NOTIFICATIONS
        fun asks(needs: Boolean = true, mic: Boolean = false, android13: Boolean = true, granted: Boolean = false, asked: Boolean = false) =
            TalkMicrophone.permissions(needs, mic, android13, granted, asked)
        assertEquals(listOf(mic, notifications), asks())
        assertEquals(listOf(notifications), asks(mic = true), "the microphone was allowed before")
        assertEquals(listOf(mic), asks(asked = true), "notifications are asked for once")
        assertEquals(listOf(mic), asks(granted = true))
        assertEquals(listOf(mic), asks(android13 = false))
        assertEquals(emptyList(), asks(needs = false), "never on sample data")
        assertFalse(VoiceAudioRules.holdsFocus(VoiceAudioUse.Idle))
        assertTrue(VoiceAudioUse.entries.filter { it != VoiceAudioUse.Idle }.all(VoiceAudioRules::holdsFocus))
        // A call (a short loss in ringtone or call mode) or another app taking the audio ends the turn;
        // the recognizer's own short focus and ducking do not.
        assertTrue(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS, android.media.AudioManager.MODE_NORMAL))
        assertTrue(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, android.media.AudioManager.MODE_RINGTONE))
        assertTrue(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, android.media.AudioManager.MODE_IN_CALL))
        assertFalse(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, android.media.AudioManager.MODE_NORMAL))
        assertFalse(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, android.media.AudioManager.MODE_IN_COMMUNICATION), "Persi's own live turn")
        assertFalse(VoiceAudioRules.endsTurn(android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, android.media.AudioManager.MODE_IN_CALL))
        // The welcome says what Talk adds, in the iPhone's words.
        assertEquals(
            "Talk to Persi, follow your projects and answer approvals while you're away from your desk.",
            com.specwithcode.android.ui.welcome.WELCOME_TALK_LINE,
        )
    }

    @Test fun sampleVoicesHearScriptedWordsAndFinishAfterAMoment() = runTest {
        val listener = ScriptedVoiceListener("What needs me?")
        var heard: String? = null
        launch { heard = listener.listen("en-US", emptyList()) }
        advanceTimeBy(301)
        assertEquals("What needs me?", heard)
        launch { heard = listener.listen("en-US", emptyList()) }
        runCurrent()
        listener.cancel()
        runCurrent()
        assertEquals("", heard, "a cancel hears nothing")
        val speaker = QuietVoiceSpeaker(this)
        var finished = 0
        var stopped = 0
        speaker.onFinish = { finished += 1 }
        speaker.onStop = { stopped += 1 }
        speaker.speak("Hello")
        advanceTimeBy(801)
        assertEquals(1, finished)
        speaker.speak("Again")
        speaker.stop()
        advanceTimeBy(1_000)
        assertEquals(1, finished)
        assertEquals(1, stopped)
    }

    /** Talk from anywhere (the sidebar, a shortcut) stops a chat's dictation first, so the recognizer is free. */
    @Test fun anyTalkStopsDictationFirst() = runTest {
        val setup = setup(sample = true)
        var stops = 0
        val unregister = setup.host.stopsDictation { stops += 1 }
        setup.host.talk()
        runCurrent()
        assertEquals(1, stops)
        settle()
        setup.host.askWhatNeedsMe()
        runCurrent()
        assertEquals(2, stops)
        settle()
        unregister()
        setup.host.talk()
        runCurrent()
        assertEquals(2, stops, "a screen that went away is not asked")
        settle()
    }

    /**
     * A tap during a built-in reply stops the reply and listens for a new phrase, so it stops a
     * screen's dictation or memo first too, as the iPhone's Talk tap always does.
     */
    @Test fun talkDuringAReplyStopsDictationBeforeListeningAgain() = runTest {
        val setup = setup(sample = true)
        var stops = 0
        val unregister = setup.host.stopsDictation { stops += 1 }
        setup.host.talk()
        runCurrent()
        assertEquals(1, stops)
        var waited = 0L
        while (setup.host.ui.value.phase != VoicePhase.Talking && waited < 30_000) {
            advanceTimeBy(50)
            runCurrent()
            waited += 50
        }
        assertTrue(setup.host.ui.value.isRunning && setup.host.ui.value.phase == VoicePhase.Talking, "the reply is read")
        setup.host.talk()
        runCurrent()
        assertEquals(2, stops, "the new phrase's recognizer starts with no other microphone user")
        settle()
        unregister()
    }

    /**
     * Composer or search dictation, or a memo, about to open the microphone ends a turn that
     * listens, so the two never overlap; a typed question opens no microphone and keeps going.
     */
    @Test fun aScreenMicrophoneEndsATurnThatListensButNotATypedQuestion() = runTest {
        val setup = setup(sample = true)
        setup.host.talk()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        setup.host.microphoneWanted()
        runCurrent()
        assertFalse(setup.host.ui.value.isRunning, "the listening turn ended")
        settle()
        assertTrue(setup.engine.spokenSends.isEmpty(), "the ended turn sent nothing")
        setup.host.askWhatNeedsMe()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning)
        setup.host.microphoneWanted()
        runCurrent()
        assertTrue(setup.host.ui.value.isRunning, "a typed question keeps going")
        settle()
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, setup.engine.spokenSends.single().text)
    }

    /**
     * The microphone service refused at the start (no microphone permission): the turn ends at
     * once, before the recognizer starts, and Talk says why beside its button.
     */
    @Test fun aRefusedMicrophoneServiceEndsTheTurnBeforeTheRecognizerStarts() = runTest {
        val setup = setup(sample = false)
        setup.platform.refusal = com.specwithcode.sync.VoiceServiceLifecycle.Refusal.NoMicrophone
        setup.platform.phrases += "What changed today?"
        setup.host.chooseEngine(VoiceEngineChoice.BuiltIn)
        setup.host.talk()
        settle()
        assertFalse("listen" in setup.platform.events, "the recognizer started after the refusal: ${setup.platform.events}")
        assertTrue(setup.engine.spokenSends.isEmpty())
        assertFalse(setup.host.ui.value.isRunning)
        assertEquals(TalkMicrophone.DENIED, setup.host.ui.value.notice)
    }

    /** As the iPhone's drawer Talk button: the waveform animates only while Persi listens. */
    @Test fun theWaveformAnimatesOnlyWhileListening() {
        assertTrue(TalkUi(isRunning = true, phase = VoicePhase.Listening).animatesWaveform)
        assertFalse(TalkUi(isRunning = true, phase = VoicePhase.Thinking).animatesWaveform)
        assertFalse(TalkUi(isRunning = false, phase = VoicePhase.Listening).animatesWaveform)
    }

    /**
     * A typed question ("What needs me", "Ask a question") holds the engine but never starts the
     * microphone service or its notification; a Talk tap starts it before it listens, and the
     * service and the hold end together.
     */
    @Test fun aTypedQuestionHoldsTheEngineButStartsNoMicrophoneService() = runTest {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val sessions = MutableStateFlow(AppSession(AppModel(engine), EngineMode.Live, backgroundScope))
        val platform = FakePlatform()
        val holds = com.specwithcode.sync.EngineHolds { platform.events += "engine:$it" }
        val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { platform }, now = { testScheduler.currentTime }, holds = holds)
        host.start()
        runCurrent()
        host.askWhatNeedsMe()
        runCurrent()
        assertEquals(setOf(com.specwithcode.sync.EngineHolds.VOICE), holds.holds, "the question holds the engine")
        settle()
        assertEquals(PersiVoiceController.WHAT_NEEDS_ME, engine.spokenSends.single().text)
        assertFalse("began" in platform.events, "no microphone service for a typed question: ${platform.events}")
        assertTrue(holds.holds.isEmpty())
        platform.events.clear()
        platform.phrases += "What changed today?"
        host.talk()
        settle()
        assertTrue(platform.events.indexOf("began") in 0 until platform.events.indexOf("listen"))
        assertTrue(platform.events.indexOf("ended") > platform.events.indexOf("listen"))
        assertTrue(holds.holds.isEmpty(), "the hold went with the service")
    }

    /** The notification never says Listening before the turn reports that the microphone is open. */
    @Test fun theNotificationSaysStartingUntilTheMicrophoneOpens() {
        assertEquals(VoiceTurnNotice("Persi", VoiceTurnNotice.STARTING, listening = false), VoiceTurnNotice.of(null))
        assertEquals(VoiceTurnNotice("Persi", "Listening", listening = true), VoiceTurnNotice.of(VoicePhase.Listening))
    }
}
