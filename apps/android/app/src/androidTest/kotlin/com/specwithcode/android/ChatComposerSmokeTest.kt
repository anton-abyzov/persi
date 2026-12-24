package com.specwithcode.android

import android.content.Intent
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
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
 * the keyboard away, and an unsent draft is still there after Back and reopening the chat.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class ChatComposerSmokeTest {
    @get:Rule val compose = createEmptyComposeRule()

    private fun openRelease() {
        compose.waitUntilExactlyOneExists(hasTestTag("thread.list"), timeoutMillis = 15_000)
        compose.onNodeWithTag("thread.list").performScrollToNode(hasTestTag("thread.row.t-release"))
        compose.onNodeWithTag("thread.row.t-release").performClick()
        compose.waitUntilExactlyOneExists(hasTestTag("chat.transcript"), timeoutMillis = 10_000)
    }

    @Test fun theDraftOutlivesBackAndADragPutsTheKeyboardAway() {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_FIXTURE, "default")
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
