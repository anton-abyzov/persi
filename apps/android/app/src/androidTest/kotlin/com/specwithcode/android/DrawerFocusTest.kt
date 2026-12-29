package com.specwithcode.android

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.specwithcode.android.ui.home.LocalChatCovered
import com.specwithcode.android.ui.home.RootChatFrame
import com.specwithcode.android.ui.home.RootRouter
import com.specwithcode.android.ui.home.SidebarActions
import com.specwithcode.android.ui.home.rememberSidebarState
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.ProjectRef
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * As the iPhone's `ChatView` on `isDrawerOpen`: opening the drawer over the root chat takes focus
 * out of its composer and withdraws a focus request still on its way. Sample data never has a
 * root chat (it does not land), so this draws the real drawer frame around a stand-in field.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class DrawerFocusTest {
    @get:Rule val compose = createComposeRule()

    @Test fun openingTheDrawerTakesFocusFromTheComposer() {
        val router = RootRouter(MemoryPhonePreferences(), live = false)
        val target = ChatTarget.Project(ProjectRef("env-a", "p"))
        compose.setContent {
            RootChatFrame(
                isRoot = true,
                state = AppState(),
                sidebar = rememberSidebarState(),
                actions = SidebarActions(onOpen = {}, onNewThread = {}, onProjectThreads = {}, onEditProject = null),
                host = null,
                selected = null,
                onDrawerOpens = router::dismissFocusRequest,
            ) { onMenu ->
                Column {
                    var text by remember { mutableStateOf("") }
                    TextField(text, { text = it }, Modifier.testTag("composer.input"))
                    Button(onClick = { onMenu?.invoke() }, modifier = Modifier.testTag("chat.menu")) { Text("Projects") }
                }
            }
        }
        compose.onNodeWithTag("composer.input").performClick()
        compose.onNodeWithTag("composer.input").assertIsFocused()
        compose.runOnIdle { router.coordinatorLineOpened(target) }
        assertTrue(router.focuses(target))

        compose.onNodeWithTag("chat.menu").performClick()
        compose.waitUntil(timeoutMillis = 5_000) { !router.focuses(target) }
        compose.onNodeWithTag("composer.input").assertIsNotFocused()
        assertFalse("a focus request outlived the drawer", router.focuses(target))
    }

    /**
     * As the iPhone's `focusOnOpen`, which checks `isUncovered` after waiting for the drawer: a
     * composer about to take focus by itself sees the drawer covering the chat, so keys typed into
     * the drawer never land in the draft behind it.
     */
    @Test fun theChatReadsAsCoveredWhileTheDrawerIsOpen() {
        var covered: () -> Boolean = { true }
        compose.setContent {
            RootChatFrame(
                isRoot = true,
                state = AppState(),
                sidebar = rememberSidebarState(),
                actions = SidebarActions(onOpen = {}, onNewThread = {}, onProjectThreads = {}, onEditProject = null),
                host = null,
                selected = null,
            ) { onMenu ->
                covered = LocalChatCovered.current
                Button(onClick = { onMenu?.invoke() }, modifier = Modifier.testTag("chat.menu")) { Text("Projects") }
            }
        }
        compose.runOnIdle { assertFalse("nothing covers a chat with the drawer shut", covered()) }
        compose.onNodeWithTag("chat.menu").performClick()
        compose.waitUntil(timeoutMillis = 5_000) { covered() }
    }
}
