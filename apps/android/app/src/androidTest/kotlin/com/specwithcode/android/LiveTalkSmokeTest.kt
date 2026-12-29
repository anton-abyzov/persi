package com.specwithcode.android

import android.content.Intent
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.EngineMode
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureLiveRelay
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.LivePhase
import com.specwithcode.sync.PersiVoiceController
import com.specwithcode.sync.VoiceEngineChoice
import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The live panel of a GPT-Live turn on sample data, driven by a relay that answers on the phone:
 * connecting and listening, Persi speaking, "Stop reply", "End", the computer ending the session
 * at a limit, and a refused session falling back to built-in voice. No microphone, speaker or
 * computer is used: the sample turn's speaker is silent and the relay is scripted here.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class LiveTalkSmokeTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val app: SpecWithCodeApp get() = ApplicationProvider.getApplicationContext()

    private fun onMain(block: () -> Unit) = InstrumentationRegistry.getInstrumentation().runOnMainSync(block)

    private fun <T> read(block: () -> T): T {
        var value: T? = null
        onMain { value = block() }
        @Suppress("UNCHECKED_CAST")
        return value as T
    }

    /** A sample session whose live turns go through [relay], with GPT-Live chosen on this phone. */
    private fun launch(relay: FixtureLiveRelay): ActivityScenario<MainActivity> {
        onMain {
            app.graph.voice.sampleLive = { relay }
            app.graph.sessions.switchTo(EngineMode.Sample(FixtureScenario.Empty), persist = false)
        }
        val scenario = ActivityScenario.launch<MainActivity>(Intent(app, MainActivity::class.java).putExtra(MainActivity.EXTRA_FIXTURE, "default").putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no"))
        onMain { app.graph.voice.chooseEngine(VoiceEngineChoice.GptLive) }
        return scenario
    }

    @After fun noSampleRelay() {
        onMain {
            app.graph.voice.stop()
            app.graph.voice.sampleLive = null
        }
    }

    private fun liveState(): String? = runCatching {
        compose.onNodeWithTag("live.panel").fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription)
    }.getOrNull()

    private fun startTalk() {
        compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
        compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("home.percy.talk"))
        compose.onNodeWithTag("home.percy.talk").performClick()
    }

    private fun sent(relay: FixtureLiveRelay): List<LiveUplink> = read { relay.sent.toList() }

    @Test fun thePanelFollowsTheTurnFromListeningToPersiSpeakingAndEnds() {
        val relay = FixtureLiveRelay()
        launch(relay).use {
            startTalk()
            compose.waitUntilExactlyOneExists(hasTestTag("live.panel"), timeoutMillis = 15_000)
            compose.waitUntil(timeoutMillis = 10_000) { liveState() == LivePhase.Listening.label }
            check(read { relay.requests.size } == 1) { "one session opened" }
            // Persi answers with three seconds of audio.
            onMain { relay.push(LiveDownlink.Audio(ByteArray(24_000 * 2 * 3))) }
            compose.waitUntil(timeoutMillis = 5_000) { liveState() == LivePhase.Speaking.label }
            compose.onNodeWithTag("live.interrupt").performClick()
            compose.waitUntil(timeoutMillis = 5_000) { liveState() == LivePhase.Listening.label }
            check(LiveUplink.Interrupt in sent(relay)) { "the interrupt went up" }
            compose.onNodeWithTag("live.interrupt").assertDoesNotExist()
            compose.onNodeWithTag("live.end").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("live.panel"), timeoutMillis = 5_000)
            check(sent(relay).last() == LiveUplink.Close) { "the session was closed" }
        }
    }

    @Test fun theComputerEndingTheSessionAtALimitClosesThePanel() {
        val relay = FixtureLiveRelay()
        launch(relay).use {
            startTalk()
            compose.waitUntil(timeoutMillis = 15_000) { liveState() == LivePhase.Listening.label }
            onMain { relay.push(LiveDownlink.Ended("sessionLimit")) }
            compose.waitUntilDoesNotExist(hasTestTag("live.panel"), timeoutMillis = 5_000)
            // The phone says why in the silent sample voice, then the turn is over.
            compose.waitUntil(timeoutMillis = 10_000) {
                runCatching {
                    compose.onNodeWithTag("home.percy.talk").fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription)
                }.getOrNull() == ""
            }
            check(LiveUplink.Close !in sent(relay)) { "a session the computer ended is not closed again" }
        }
    }

    @Test fun aRefusedSessionFallsBackToBuiltInVoice() {
        val relay = FixtureLiveRelay().apply { failure = LiveUnavailable.SpendLimit }
        launch(relay).use {
            startTalk()
            // Built-in hears the sample words after the spoken notice; no live panel shows.
            compose.waitUntil(timeoutMillis = 20_000) {
                read { (app.graph.sessions.current.model.engine as? FixtureEngine)?.spokenSends?.map { it.text }.orEmpty() }
                    .contains(PersiVoiceController.FIXTURE_WORDS)
            }
            compose.onNodeWithTag("live.panel").assertDoesNotExist()
            check(read { relay.requests.size } == 1)
        }
    }
}
