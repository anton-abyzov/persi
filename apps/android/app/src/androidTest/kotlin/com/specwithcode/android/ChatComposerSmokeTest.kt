package com.specwithcode.android

import android.content.Intent
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The chat composer on sample data: it never takes focus on open, a drag on the conversation puts
 * the keyboard away, and an unsent draft is still there after Back and reopening the chat. With
 * nothing to send the mic is the main control; text brings Send; a suggested prompt fills the
 * draft without raising the keyboard.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class ChatComposerSmokeTest {
    @get:Rule val compose = createEmptyComposeRule()

    private fun openRelease() = openThread("t-release")

    private fun openThread(id: String) {
        compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
        compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.$id"))
        compose.onNodeWithTag("thread.row.$id").performClick()
        compose.waitUntilExactlyOneExists(hasTestTag("chat.transcript"), timeoutMillis = 10_000)
    }

    private fun launchSample() = ActivityScenario.launch<MainActivity>(
        Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java).putExtra(MainActivity.EXTRA_FIXTURE, "default").putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no"),
    )

    /** As the iPhone's `testNewChatRaisesTheKeyboardOnlyInAnEmptyConversation` and `ThreadUITests`: the mic stands where Send was. */
    @Test fun theMicIsTheMainControlUntilThereIsTextToSend() {
        launchSample().use {
            // A finished sample thread: no run, so no Stop.
            openThread("t-dedupe")
            compose.onNodeWithTag("composer.input").assertIsNotFocused()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.mic"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.mic").assertIsDisplayed().assertIsEnabled().assertContentDescriptionEquals("Dictate")
            compose.onNodeWithTag("composer.send").assertDoesNotExist()

            compose.onNodeWithTag("composer.input").performTextInput("Looks good")
            compose.waitUntilExactlyOneExists(hasTestTag("composer.send"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.send").assertIsEnabled()
            // The mic stays, beside Send, so a message can be dictated in parts.
            compose.waitUntilExactlyOneExists(hasTestTag("composer.mic"), timeoutMillis = 5_000)

            compose.onNodeWithTag("composer.input").performTextClearance()
            compose.waitUntilDoesNotExist(hasTestTag("composer.send"), timeoutMillis = 5_000)
            compose.waitUntilExactlyOneExists(hasTestTag("composer.mic"), timeoutMillis = 5_000)
        }
    }

    /** As the iPhone's `ComposerFocusPolicy.focusesOnOpen`: with a hardware keyboard the opened chat takes focus, as no keyboard covers it. */
    @Test fun aHardwareKeyboardFocusesTheComposerOnOpen() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_FIXTURE, "default")
            .putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "yes")
        ActivityScenario.launch<MainActivity>(intent).use {
            openThread("t-dedupe")
            compose.waitUntil(timeoutMillis = 5_000) {
                runCatching { compose.onNodeWithTag("composer.input").assertIsFocused() }.isSuccess
            }
        }
    }

    /** As the iPhone's `ComposerBar`: the next tap is Send, so the keyboard comes up only if asked for. */
    @Test fun aSuggestedPromptFillsTheDraftWithoutRaisingTheKeyboard() {
        launchSample().use {
            openThread("t-dedupe")
            compose.waitUntilExactlyOneExists(hasTestTag("composer.suggestion"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.suggestion").assertIsDisplayed().performClick()
            compose.onNodeWithTag("composer.input").assertTextContains("Merge it and delete the branch")
            compose.onNodeWithTag("composer.input").assertIsNotFocused()
            compose.waitUntilDoesNotExist(hasTestTag("composer.suggestion"), timeoutMillis = 5_000)
            compose.waitUntilExactlyOneExists(hasTestTag("composer.send"), timeoutMillis = 5_000)
            compose.onNodeWithTag("composer.send").assertIsEnabled()
            compose.onNodeWithTag("composer.input").performTextClearance()
            compose.waitUntil(timeoutMillis = 5_000) { compose.onAllNodesWithTag("composer.suggestion").fetchSemanticsNodes().size == 1 }
        }
    }

    @Test fun theDraftOutlivesBackAndADragPutsTheKeyboardAway() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_FIXTURE, "default").putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no")
        ActivityScenario.launch<MainActivity>(intent).use {
            openRelease()
            compose.onNodeWithTag("composer.input").assertIsNotFocused()

            compose.onNodeWithTag("composer.input").performTextInput("Half a thought")
            compose.onNodeWithTag("composer.input").assertIsFocused()
            compose.onNodeWithTag("chat.transcript").performTouchInput { swipeDown() }
            compose.waitForIdle()
            compose.onNodeWithTag("composer.input").assertIsNotFocused()

            compose.onNodeWithTag("chat.back").performClick()
            openRelease()
            compose.onNodeWithTag("composer.input").assertTextContains("Half a thought")
            compose.onNodeWithTag("composer.input").assertIsNotFocused()
        }
    }
}
