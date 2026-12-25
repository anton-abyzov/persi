package com.specwithcode.android

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.voice.TalkMicrophone
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.PersiVoiceController
import com.specwithcode.sync.VoiceEngineChoice
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Talk to Persi on sample data: the Talk button beside Persi's row on Home and in the drawer, the
 * composer's "Talk live with Persi", the `specwithcode://talk` links, Persi's voice menu and the
 * refused microphone. Sample data hears scripted words and speaks with a silent voice, so no
 * microphone, speaker or computer is used.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class TalkSmokeTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val app: SpecWithCodeApp get() = ApplicationProvider.getApplicationContext()

    /** [shortcut] opens the link as the launcher shortcut does, through its alias; [browser] as a web page does. */
    private fun launch(link: String? = null, shortcut: Boolean = false, browser: Boolean = false): ActivityScenario<MainActivity> {
        // A new sample session per test: its sends, voice choices and turn start empty.
        onMain { app.graph.sessions.switchTo(EngineMode.Sample(FixtureScenario.Empty), persist = false) }
        val intent = Intent(app, MainActivity::class.java).putExtra(MainActivity.EXTRA_FIXTURE, "default").putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no")
        if (shortcut) intent.setClassName(app, com.specwithcode.android.app.DeepLink.SHORTCUT_ACTIVITY)
        if (browser) intent.addCategory(Intent.CATEGORY_BROWSABLE)
        if (link != null) intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse(link))
        return ActivityScenario.launch(intent)
    }

    /** What the sample machines were told aloud, read on the main thread. */
    private fun spokenSends(): List<String> {
        var texts = emptyList<String>()
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            texts = (app.graph.sessions.current.model.engine as? FixtureEngine)?.spokenSends?.map { it.text }.orEmpty()
        }
        return texts
    }

    private fun onMain(block: () -> Unit) = InstrumentationRegistry.getInstrumentation().runOnMainSync(block)

    private fun phase(tag: String): String? = runCatching {
        compose.onNodeWithTag(tag).fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription)
    }.getOrNull()

    private fun homeTalk() {
        compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
        compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("home.percy.talk"))
    }

    @Test fun theTalkButtonBesidePersiRunsOneTurnAndSaysItsPhase() {
        launch().use {
            homeTalk()
            compose.onNodeWithTag("home.percy.talk").assertIsDisplayed().assert(hasContentDescription("Talk to Persi"))
            compose.onNodeWithTag("home.percy.talk").performClick()
            // While the turn runs, the button says its phase.
            compose.waitUntil(timeoutMillis = 10_000) { phase("home.percy.talk") in setOf("Listening", "Heard", "Thinking", "Talking") }
            compose.waitUntil(timeoutMillis = 15_000) { PersiVoiceController.FIXTURE_WORDS in spokenSends() }
            // The reply was read and the turn is over.
            compose.waitUntil(timeoutMillis = 20_000) { phase("home.percy.talk") == "" }
            check(spokenSends().count { it == PersiVoiceController.FIXTURE_WORDS } == 1) { "one turn, one send" }
        }
    }

    @Test fun theDrawerHasTalkBesidePersi() {
        launch().use {
            compose.waitUntilExactlyOneExists(hasTestTag("home.drawer"), timeoutMillis = 15_000)
            compose.onNodeWithTag("home.drawer").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("drawer.percy.talk"), timeoutMillis = 10_000)
            compose.onNodeWithTag("drawer.percy.talk").assert(hasContentDescription("Talk to Persi"))
        }
    }

    @Test fun theComposerTalksLiveWithPersiAndEndsTheTalk() {
        launch().use {
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.t-release"))
            compose.onNodeWithTag("thread.row.t-release").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.talk"), timeoutMillis = 10_000)
            compose.onNodeWithTag("composer.talk").assertIsDisplayed()
            compose.onNode(hasTestTag("composer.talk").and(hasContentDescription("Talk live with Persi"))).assertExists()
            compose.onNodeWithTag("composer.talk").performClick()
            compose.waitUntil(timeoutMillis = 10_000) {
                compose.onAllNodes(hasContentDescription("End live talk"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.waitUntil(timeoutMillis = 20_000) {
                compose.onAllNodes(hasContentDescription("Talk live with Persi"), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            check(PersiVoiceController.FIXTURE_WORDS in spokenSends())
        }
    }

    /** Only the launcher shortcut may have the phone read what needs you; a web page cannot open the microphone. */
    @Test fun talkLinksFromOtherAppsOrWebPagesDoNotRun() {
        launch("specwithcode://talk/what-needs-me").use {
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            val asked = runCatching { compose.waitUntil(timeoutMillis = 4_000) { spokenSends().isNotEmpty() } }.isSuccess
            check(!asked) { "another app's link asked Persi aloud" }
        }
        launch("specwithcode://talk", browser = true).use {
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            val talked = runCatching { compose.waitUntil(timeoutMillis = 4_000) { spokenSends().isNotEmpty() } }.isSuccess
            check(!talked) { "a web page's link started Talk" }
        }
    }

    /** The launcher shortcut's Talk starts a turn by itself. */
    @Test fun theTalkLinkStartsATurn() {
        launch("specwithcode://talk", shortcut = true).use {
            compose.waitUntil(timeoutMillis = 20_000) { PersiVoiceController.FIXTURE_WORDS in spokenSends() }
        }
    }

    /** The same link from another app opens Talk ready: nothing listens until the person taps Talk. */
    @Test fun aTalkLinkFromAnotherAppWaitsForATap() {
        launch("specwithcode://talk").use {
            compose.waitUntilExactlyOneExists(hasTestTag("talk.ready"), timeoutMillis = 15_000)
            val talked = runCatching { compose.waitUntil(timeoutMillis = 4_000) { spokenSends().isNotEmpty() } }.isSuccess
            check(!talked) { "another app's link started Talk without a tap" }
            check(phase("home.percy.talk").isNullOrEmpty()) { "no turn runs before the tap" }
            compose.onNodeWithTag("talk.ready.talk").performClick()
            compose.waitUntil(timeoutMillis = 20_000) { PersiVoiceController.FIXTURE_WORDS in spokenSends() }
            compose.onNodeWithTag("talk.ready").assertDoesNotExist()
        }
    }

    @Test fun theWhatNeedsMeLinkAsksWithoutListening() {
        launch("specwithcode://talk/what-needs-me", shortcut = true).use {
            compose.waitUntil(timeoutMillis = 20_000) { PersiVoiceController.WHAT_NEEDS_ME in spokenSends() }
            check(PersiVoiceController.FIXTURE_WORDS !in spokenSends()) { "nothing was heard" }
        }
    }

    /** "Ask a question": the shortcut opens the prompt, an empty question cannot be asked, and the typed one is asked aloud as spelled by the app. */
    @Test fun theAskAQuestionShortcutAsksTheTypedQuestion() {
        launch("specwithcode://talk/ask", shortcut = true).use {
            compose.waitUntilExactlyOneExists(hasTestTag("ask.question"), timeoutMillis = 15_000)
            compose.onNodeWithTag("ask.question.send").assertIsNotEnabled()
            compose.onNodeWithTag("ask.question.field").performTextInput("  which work trees are open?  ")
            compose.onNodeWithTag("ask.question.send").performClick()
            compose.waitUntil(timeoutMillis = 20_000) { "which worktrees are open?" in spokenSends() }
            compose.onNodeWithTag("ask.question").assertDoesNotExist()
            check(PersiVoiceController.FIXTURE_WORDS !in spokenSends()) { "nothing was heard" }
        }
    }

    @Test fun persisVoiceMenuShowsOnceGptLiveListsItsVoices() {
        launch().use {
            homeTalk()
            compose.onNodeWithTag("home.percy.voice").assertDoesNotExist()
            // Chosen on this phone: the computer's voices arrive with the next turn's status read.
            onMain { app.graph.voice.chooseEngine(VoiceEngineChoice.GptLive) }
            compose.onNodeWithTag("home.percy.talk").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("home.percy.voice"), timeoutMillis = 15_000)
            compose.onNodeWithTag("home.percy.voice").assert(hasContentDescription("Persi's voice, Marin"))
            compose.waitUntil(timeoutMillis = 20_000) { phase("home.percy.talk") == "" }
            compose.onNodeWithTag("home.percy.voice").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("home.percy.voice.voice.gpt:cedar"), timeoutMillis = 5_000)
            compose.onNodeWithTag("home.percy.voice.voice.elevenlabs:sample-sarah").assertExists()
            compose.onNodeWithTag("home.percy.voice.voice.gpt:cedar").performClick()
            compose.waitUntil(timeoutMillis = 5_000) {
                compose.onAllNodes(hasTestTag("home.percy.voice").and(hasContentDescription("Persi's voice, Cedar"))).fetchSemanticsNodes().isNotEmpty()
            }
        }
    }

    @Test fun aRefusedMicrophoneSaysSoWithAWayToSettings() {
        launch().use {
            homeTalk()
            onMain { app.graph.voice.microphoneDenied() }
            compose.waitUntilExactlyOneExists(hasTestTag("home.percy.talkNotice"), timeoutMillis = 5_000)
            compose.onNode(hasTestTag("home.percy.talkNotice").and(SemanticsMatcher("says why") { node ->
                node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty().any { TalkMicrophone.DENIED in it } ||
                    node.config.getOrNull(SemanticsProperties.Text).orEmpty().any { TalkMicrophone.DENIED in it.text }
            }), useUnmergedTree = false).assertExists()
            onMain { app.graph.voice.dismissNotice() }
            compose.waitUntilDoesNotExist(hasTestTag("home.percy.talkNotice"), timeoutMillis = 5_000)
        }
    }
}
