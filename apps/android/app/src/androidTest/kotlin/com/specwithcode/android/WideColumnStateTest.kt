package com.specwithcode.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.specwithcode.android.ui.chat.SeatHoldReport
import com.specwithcode.android.ui.home.NavigationColumn
import com.specwithcode.android.ui.home.RootRouter
import com.specwithcode.android.ui.home.ScopedViewModels
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.ProjectRef
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The wide column shows one coordinator at a time from one place on screen. Each chat it shows
 * must start with its own screen state, let go of its own seat hold, and keep its view models
 * through a rotation.
 */
@RunWith(AndroidJUnit4::class)
class WideColumnStateTest {
    @get:Rule val compose = createComposeRule()

    private val first = ChatTarget.Project(ProjectRef("env-a", "p"))
    private val second = ChatTarget.Project(ProjectRef("env-b", "p"))

    @Test fun anotherCoordinatorInTheColumnStartsWithItsOwnScreenState() {
        val router = RootRouter(MemoryPhonePreferences(), live = false)
        var beside by mutableStateOf<ChatTarget>(first)
        compose.setContent {
            NavigationColumn(router, AppState(), threadCoordinator = beside, beside = beside, sidebar = {}) { target ->
                // Stands for the composer's field: typed in the first chat, it must not show in the next.
                val field = rememberSaveable { mutableStateOf("typed in ${target.environmentId}") }
                Text(field.value, Modifier.testTag("column.field"))
            }
        }
        compose.onNodeWithTag("column.field").assertTextEquals("typed in env-a")
        beside = second
        compose.waitForIdle()
        compose.onNodeWithTag("column.field").assertTextEquals("typed in env-b")
    }

    @Test fun aScreenReusedForAnotherChatLetsGoOfTheFirstChatsSeatHold() {
        val router = RootRouter(MemoryPhonePreferences(), live = false)
        var target by mutableStateOf<ChatTarget>(first)
        var held by mutableStateOf(true)
        compose.setContent {
            val shown = target
            SeatHoldReport(shown, held) { reporter, holds -> router.holdSeat(shown, reporter, holds) }
        }
        compose.waitForIdle()
        assertTrue(router.chatHolds(first))
        target = second
        held = false
        compose.waitForIdle()
        assertFalse("the first chat's hold outlived it", router.chatHolds(first))
        assertFalse(router.chatHolds(second))
    }
}

/** The column's view models through an activity recreated by a configuration change. */
@RunWith(AndroidJUnit4::class)
class ScopedViewModelsRotationTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    class Probe : ViewModel() {
        var cleared = false
        override fun onCleared() {
            cleared = true
        }
    }

    @Test fun aRotationKeepsTheColumnsViewModels() {
        val key = ChatTarget.Project(ProjectRef("env-a", "p"))
        var before: Probe? = null
        compose.setContent { ScopedViewModels(key) { before = viewModel { Probe() } } }
        compose.waitForIdle()
        val probe = before!!
        compose.activityRule.scenario.recreate()
        assertFalse("a rotation cleared the column's view model", probe.cleared)
        var after: Probe? = null
        compose.activityRule.scenario.onActivity { activity ->
            activity.setContent { ScopedViewModels(key) { after = viewModel { Probe() } } }
        }
        compose.waitForIdle()
        assertSame(probe, after)
        // Leaving for good still clears it.
        compose.activityRule.scenario.onActivity { activity -> activity.setContent {} }
        compose.waitForIdle()
        assertTrue(probe.cleared)
    }
}
