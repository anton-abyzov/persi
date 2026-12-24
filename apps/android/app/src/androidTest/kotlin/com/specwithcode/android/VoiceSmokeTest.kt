package com.specwithcode.android

import android.content.Context
import android.content.Intent
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.voice.MemoTranscriber
import com.specwithcode.android.app.voice.VoiceMemoRecorder
import com.specwithcode.android.ui.chat.MemoParts
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.FixtureVoice
import com.specwithcode.sync.RecordedMemo
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The Voice card in Settings and "Recorded memo" on sample data. The memo recorder and the
 * on-device transcriber are fakes: the test emulator has no audio input, and sample data never
 * sends a recording anywhere.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class VoiceSmokeTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val app: SpecWithCodeApp get() = ApplicationProvider.getApplicationContext()

    /** Hands back a small fake voice memo; never touches the microphone. */
    private class FakeRecorder : VoiceMemoRecorder {
        var running = false
        override fun start(onLimit: () -> Unit): Boolean {
            running = true
            return true
        }

        override fun stop(): ByteArray? = if (running) ByteArray(48_000).also { running = false } else null
        override fun discard() { running = false }
    }

    private fun onMain(block: () -> Unit) = InstrumentationRegistry.getInstrumentation().runOnMainSync(block)

    /** [recorder] is the memo recorder every sheet gets; a new fake per sheet without one. */
    private fun launch(recorder: VoiceMemoRecorder? = null): ActivityScenario<MainActivity> {
        onMain {
            app.graph.sessions.switchTo(EngineMode.Sample(FixtureScenario.Empty), persist = false)
            app.graph.memoParts = MemoParts(recorder = { _: Context -> recorder ?: FakeRecorder() }, transcriber = { _: Context -> MemoTranscriber { _, _ -> "Words heard on this phone" } })
        }
        // The microphone is granted so the fake recorder starts without a system dialog.
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, android.Manifest.permission.RECORD_AUDIO)
        return ActivityScenario.launch(Intent(app, MainActivity::class.java).putExtra(MainActivity.EXTRA_FIXTURE, "default").putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no"))
    }

    @After fun restoreParts() = onMain { app.graph.memoParts = MemoParts() }

    @Test fun theVoiceCardSitsAfterDictationAndEditsTheComputersReplyVoice() {
        launch().use {
            compose.waitUntilExactlyOneExists(hasTestTag("home.settings"), timeoutMillis = 15_000)
            compose.onNodeWithTag("home.settings").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("settings.voice"), timeoutMillis = 10_000)
            compose.onNodeWithTag("settings.voice").performScrollTo()
            // The status is read on the visit: the sample computer's spend shows.
            compose.waitUntil(timeoutMillis = 10_000) {
                compose.onAllNodes(hasText(FixtureVoice.status.spend!!.label)).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithTag("settings.voice.engine").assertIsNotEnabled()
            compose.onNode(hasText("GPT-Live is not available on this phone yet.")).assertExists()
            compose.onNodeWithTag("settings.voice.scribe").performScrollTo().assertIsDisplayed().performClick()
            compose.onNodeWithTag("settings.voice.footer").performScrollTo().assertIsDisplayed()
            // Positions, not bounds: bounds are clipped to the screen, so a card scrolled away reads as zero.
            fun top(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().positionInRoot.y
            check(top("settings.dictationLanguage") < top("settings.voice")) { "Voice comes after Dictation" }
            check(top("settings.voice") < top("settings.deviceName")) { "Voice comes before the phone's name" }

            compose.onNodeWithTag("settings.voice.elevenLabsReplies").performScrollTo().performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("replyVoice.provider.local"), timeoutMillis = 10_000)
            compose.onNodeWithTag("replyVoice.saved").assertExists()
            compose.onNodeWithTag("replyVoice.voice").assertExists()
            compose.onNodeWithTag("replyVoice.provider.local").performClick()
            compose.waitUntil(timeoutMillis = 10_000) {
                compose.onAllNodes(hasTestTag("replyVoice.provider.local").and(isSelected())).fetchSemanticsNodes().isNotEmpty()
            }
            // Built-in replies: the account voice row stays, since the key is still saved.
            compose.onNodeWithTag("replyVoice.voice").assertExists()
            compose.onNodeWithTag("replyVoice.done").performClick()
        }
    }

    @Test fun aVoiceMemoIsAnalyzedReviewedAndSentToTheChat() {
        launch().use {
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.t-release"))
            compose.onNodeWithTag("thread.row.t-release").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.attach"), timeoutMillis = 10_000)
            compose.onNodeWithTag("composer.attach").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.attach.memo"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.attach.memo").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.recordVoice"), timeoutMillis = 5_000)
            compose.onNode(hasText(RecordedMemo.LIMITS_FOOTER)).assertExists()
            compose.onNodeWithTag("memo.recordVoice").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.stop"), timeoutMillis = 5_000)
            compose.onNodeWithTag("memo.stop").performClick()
            // Picked: the size, consent first, then the computer's analysis.
            compose.waitUntilExactlyOneExists(hasTestTag("memo.consent"), timeoutMillis = 5_000)
            compose.onNode(hasText("48 KB")).assertExists()
            compose.onNodeWithTag("memo.analyze").assertIsNotEnabled()
            compose.onNodeWithTag("memo.consent").performClick()
            compose.onNodeWithTag("memo.analyze").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.reply"), timeoutMillis = 15_000)
            compose.onNode(hasText(FixtureVoice.memoAnalysis.answer)).assertExists()
            compose.onNodeWithTag("memo.send").performScrollTo().performClick()
            compose.waitUntil(timeoutMillis = 10_000) { compose.onAllNodes(hasTestTag("memo.sheet")).fetchSemanticsNodes().isEmpty() }
            // The request is a plain message in the chat; the recording is not shown.
            compose.waitUntil(timeoutMillis = 15_000) {
                compose.onAllNodes(hasText(FixtureVoice.memoAnalysis.request, substring = true)).fetchSemanticsNodes().isNotEmpty()
            }
        }
    }

    @Test fun anOnDeviceTranscriptGoesIntoTheDraft() {
        launch().use {
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.t-release"))
            compose.onNodeWithTag("thread.row.t-release").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.attach"), timeoutMillis = 10_000)
            compose.onNodeWithTag("composer.attach").performClick()
            compose.onNodeWithTag("composer.attach.memo").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.recordVoice"), timeoutMillis = 5_000)
            compose.onNodeWithTag("memo.recordVoice").performClick()
            compose.onNodeWithTag("memo.stop").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.transcribeHere"), timeoutMillis = 5_000)
            compose.onNodeWithTag("memo.transcribeHere").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.addToDraft"), timeoutMillis = 10_000)
            compose.onNode(hasText(RecordedMemo.ON_DEVICE, ignoreCase = true)).assertExists()
            compose.onNodeWithTag("memo.addToDraft").performClick()
            compose.waitUntil(timeoutMillis = 10_000) {
                compose.onAllNodes(hasTestTag("composer.input").and(hasText("Words heard on this phone", substring = true))).fetchSemanticsNodes().isNotEmpty()
            }
        }
    }

    /** Leaving the app while a voice memo records stops the recorder; the partial memo waits for review, as on the iPhone when its recording stops. */
    @Test fun aVoiceMemoStopsWhenTheAppLeavesTheFrontAndKeepsWhatWasRecorded() {
        val recorder = FakeRecorder()
        launch(recorder).use { scenario ->
            compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
            compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.t-release"))
            compose.onNodeWithTag("thread.row.t-release").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.attach"), timeoutMillis = 10_000)
            compose.onNodeWithTag("composer.attach").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.attach.memo"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.attach.memo").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.recordVoice"), timeoutMillis = 5_000)
            compose.onNodeWithTag("memo.recordVoice").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("memo.stop"), timeoutMillis = 5_000)
            check(recorder.running)
            // Home: the activity stops.
            scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
            check(!recorder.running) { "the recorder still runs with the app in the background" }
            scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
            // The partial memo is picked for review: its size and the consent switch.
            compose.waitUntilExactlyOneExists(hasTestTag("memo.consent"), timeoutMillis = 5_000)
            compose.onNode(hasText("48 KB")).assertExists()
            compose.onNodeWithTag("memo.stop").assertDoesNotExist()
        }
    }
}
