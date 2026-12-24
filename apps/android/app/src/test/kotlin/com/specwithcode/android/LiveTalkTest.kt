package com.specwithcode.android

import com.specwithcode.android.app.AppSession
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.voice.LiveResample
import com.specwithcode.android.app.voice.VoicePlatform
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.ui.voice.TalkLabels
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AudioClipPlayer
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureLiveRelay
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.LiveAudioDevice
import com.specwithcode.sync.LivePhase
import com.specwithcode.sync.MemoryPhonePreferences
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
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * GPT-Live in the app: which phones get live parts, the live panel's states over the sample
 * relay, and the fallback on a computer the phone cannot relay to. Fakes stand in for the
 * microphone, the speaker and the microphone service.
 */
class LiveTalkTest {
    /** A phone with live audio; its microphone hears nothing and its speaker plays until flushed. */
    private class LivePlatform : VoicePlatform {
        val events = mutableListOf<String>()
        val spoken = mutableListOf<String>()
        var devices = 0

        override val supportsLive: Boolean get() = true

        override fun liveAudio(onStopped: (String) -> Unit): LiveAudioDevice {
            devices += 1
            return object : LiveAudioDevice {
                var playing = false
                override val isPlaying: Boolean get() = playing
                override fun start(onSamples: (ShortArray) -> Unit) { events += "mic:start" }
                override fun stop() { events += "mic:stop"; playing = false }
                override fun play(pcm: ByteArray) { playing = true }
                override fun flush() { playing = false }
            }
        }

        override fun listener() = object : VoiceListener {
            override suspend fun listen(locale: String, hints: List<String>): String {
                events += "listen"
                return ""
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

        override fun audio(use: VoiceAudioUse) { events += "audio:$use" }
        override fun began() { events += "began" }
        override fun phase(phase: VoicePhase, spoken: String?) { events += "phase:${phase.label}" }
        override fun ended() { events += "ended" }
    }

    private class Setup(val host: VoiceTalkHost, val platform: LivePlatform)

    private fun TestScope.setup(sample: Boolean, relay: FixtureLiveRelay? = null): Setup {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val mode = if (sample) EngineMode.Sample(FixtureScenario.Default) else EngineMode.Live
        val sessions = MutableStateFlow(AppSession(AppModel(engine), mode, backgroundScope))
        val platform = LivePlatform()
        val host = VoiceTalkHost(sessions, MemoryPhonePreferences(), backgroundScope, platform = { if (sample) fail("sample data uses no phone parts") else platform }, now = { testScheduler.currentTime })
        relay?.let { host.sampleLive = { it } }
        host.start()
        runCurrent()
        return Setup(host, platform)
    }

    private fun TestScope.settle(ms: Long = 5_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    @Test fun thePanelFollowsTheLiveTurnOverTheSampleRelay() = runTest {
        val relay = FixtureLiveRelay()
        val setup = setup(sample = true, relay = relay)
        setup.host.chooseEngine(VoiceEngineChoice.GptLive)
        setup.host.talk()
        settle()
        assertEquals(LivePhase.Listening, setup.host.ui.value.live)
        assertEquals(1, relay.requests.size)
        assertEquals("phone", relay.requests.single().surface?.name?.lowercase())
        // Persi answers: the panel says he speaks until the reply played.
        relay.push(LiveDownlink.Audio(ByteArray(24_000 * 2)))
        runCurrent()
        assertEquals(LivePhase.Speaking, setup.host.ui.value.live)
        // A tap stops the reply and keeps the session.
        setup.host.talk()
        runCurrent()
        assertTrue(LiveUplink.Interrupt in relay.sent)
        assertEquals(LivePhase.Listening, setup.host.ui.value.live)
        assertTrue(setup.host.ui.value.isRunning)
        // The computer ends it at the session limit: the panel goes and the phone says why.
        relay.push(LiveDownlink.Ended("sessionLimit"))
        settle()
        assertNull(setup.host.ui.value.live)
        assertFalse(setup.host.ui.value.isRunning)
    }

    @Test fun endingFromThePanelClosesTheSession() = runTest {
        val relay = FixtureLiveRelay()
        val setup = setup(sample = true, relay = relay)
        setup.host.chooseEngine(VoiceEngineChoice.GptLive)
        setup.host.talk()
        settle()
        setup.host.stop()
        runCurrent()
        assertEquals(LiveUplink.Close, relay.sent.last())
        assertNull(setup.host.ui.value.live)
    }

    @Test fun sampleDataWithoutARelayStaysBuiltIn() = runTest {
        val setup = setup(sample = true)
        setup.host.refreshVoiceStatus()
        runCurrent()
        assertEquals(VoiceEngineChoice.BuiltIn, setup.host.ui.value.settings.engine)
        assertEquals("GPT-Live is not available on this phone yet.", setup.host.ui.value.settings.engineNote)
    }

    @Test fun aPhoneWithLiveAudioCanChooseGptLiveInSettings() = runTest {
        val setup = setup(sample = false)
        setup.host.refreshVoiceStatus()
        runCurrent()
        val card = setup.host.ui.value.settings
        assertNull(card.engineNote)
        assertTrue(card.engineChoosable)
        assertTrue(card.voiceChoosable)
        assertEquals(VoiceEngineChoice.GptLive, card.engine, "never chosen: the computer's ready answer chose GPT-Live")
        assertEquals("$1.25 of $10.00 this month", card.spend)
    }

    @Test fun aComputerThePhoneCannotRelayToFallsBackWithTheSpokenNotice() = runTest {
        // The sample engine has no voice calls to relay through.
        val setup = setup(sample = false)
        setup.host.talk()
        settle(30_000)
        assertEquals("Your computer is not reachable for GPT-Live. Using built-in voice.", setup.platform.spoken.first())
        assertTrue("listen" in setup.platform.events, "built-in listens after the notice")
        assertEquals(0, setup.platform.devices, "no live audio was opened")
        assertEquals(1, setup.platform.events.count { it == "began" })
    }

    @Test fun theLivePanelSaysWhatItDoes() {
        assertEquals("Live with Persi", TalkLabels.LIVE_TITLE)
        assertEquals("Stop reply", TalkLabels.STOP_REPLY)
        assertEquals("End", TalkLabels.END)
        assertEquals("Answering in Cedar", TalkLabels.liveVoice("Cedar"))
        assertEquals(listOf("Connecting", "Listening", "Persi is speaking"), LivePhase.entries.map { it.label })
    }

    @Test fun a48kHzMicrophoneIsHalvedTo24kHz() {
        assertContentEquals(shortArrayOf(15, -5, 100), LiveResample.halve(shortArrayOf(10, 20, -10, 0, 100, 100, 7)))
        assertContentEquals(shortArrayOf(Short.MAX_VALUE), LiveResample.halve(shortArrayOf(Short.MAX_VALUE, Short.MAX_VALUE)))
        assertContentEquals(shortArrayOf(15), LiveResample.halve(shortArrayOf(10, 20, 30, 40), count = 2))
    }
}
