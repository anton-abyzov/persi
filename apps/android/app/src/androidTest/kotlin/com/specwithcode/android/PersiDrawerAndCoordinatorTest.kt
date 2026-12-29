package com.specwithcode.android

import android.content.Intent
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.specwithcode.sync.FixtureOnePercy
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The drawer's Persi row, drawer search by meaning and the coordinator sheet, on sample data.
 * The fixture engine answers everything; nothing leaves the device.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class PersiDrawerAndCoordinatorTest {
    @get:Rule val compose = createEmptyComposeRule()

    private fun launch(fixture: String): ActivityScenario<MainActivity> {
        val intent = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
        intent.putExtra(MainActivity.EXTRA_FIXTURE, fixture).putExtra(MainActivity.EXTRA_HARDWARE_KEYBOARD, "no")
        return ActivityScenario.launch(intent)
    }

    private fun openDrawer() {
        compose.waitUntilExactlyOneExists(hasTestTag("home.drawer"), timeoutMillis = 15_000)
        compose.onNodeWithTag("home.drawer").performClick()
    }

    @Test fun theDrawersPersiRowOpensPersiWithItsMark() {
        launch("one-percy").use {
            openDrawer()
            val row = "drawer.percy.${FixtureOnePercy.studio.environmentId}"
            compose.waitUntilExactlyOneExists(hasTestTag(row), timeoutMillis = 10_000)
            compose.onNodeWithTag(row).performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("chat.title"), timeoutMillis = 10_000)
            // The mark sits inside the merged title, so read the unmerged tree.
            compose.waitUntil(timeoutMillis = 10_000) {
                compose.onAllNodesWithTag("chat.avatar", useUnmergedTree = true).fetchSemanticsNodes().size == 1
            }
        }
    }

    @Test fun drawerSearchFindsAThreadByWhatItMeans() {
        launch("default").use {
            openDrawer()
            compose.waitUntilExactlyOneExists(hasTestTag("drawer.search"), timeoutMillis = 10_000)
            compose.onNodeWithTag("drawer.search").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("drawer.searchField"), timeoutMillis = 10_000)
            // No sample thread says "deploy"; the release checklist means it.
            compose.onNodeWithTag("drawer.searchField").performTextInput("deploy")
            compose.waitUntil(timeoutMillis = 10_000) {
                runCatching { compose.onNodeWithTag("drawer.searchResults").performScrollToNode(hasTestTag("search.thread.t-release")) }.isSuccess
            }
            compose.onNodeWithTag("search.thread.t-release").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("chat.transcript"), timeoutMillis = 10_000)
        }
    }

    /** The opening keyboard pushes the sheet up; a tap aimed before it settles lands elsewhere. */
    private fun waitUntilStill(tag: String) {
        var place = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot
        var since = android.os.SystemClock.uptimeMillis()
        compose.waitUntil(timeoutMillis = 10_000) {
            val now = compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot
            if (now != place) {
                place = now
                since = android.os.SystemClock.uptimeMillis()
            }
            android.os.SystemClock.uptimeMillis() - since >= 700
        }
    }

    @Test fun theCoordinatorSheetStagesAModelAndCancelDropsIt() {
        launch("default").use {
            openDrawer()
            compose.waitUntilExactlyOneExists(hasTestTag("drawer.projects"), timeoutMillis = 10_000)
            compose.onNodeWithTag("drawer.projects").performScrollToNode(hasTestTag("drawer.project.specweave"))
            compose.onNodeWithTag("drawer.project.specweave").performClick()

            compose.waitUntilExactlyOneExists(hasTestTag("chat.coordinator"), timeoutMillis = 10_000)
            compose.onNodeWithTag("chat.coordinator").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("coordinator.sheet"), timeoutMillis = 10_000)
            compose.waitUntilExactlyOneExists(hasTestTag("coordinator.model"), timeoutMillis = 10_000)
            compose.onNodeWithTag("coordinator.save").assertDoesNotExist()

            // Stage a model: the picker's search finds it, and Save appears.
            compose.onNodeWithTag("coordinator.model").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("model-picker.search"), timeoutMillis = 10_000)
            compose.onNodeWithTag("model-picker.search").performTextInput("haiku")
            val haiku = "model-picker.search.claudeAgent/claude-haiku-5-5"
            compose.waitUntilAtLeastOneExists(hasTestTag(haiku), timeoutMillis = 10_000)
            waitUntilStill(haiku)
            compose.onNodeWithTag(haiku).performClick()
            compose.waitUntilDoesNotExist(hasTestTag("model-picker.search"), timeoutMillis = 10_000)
            compose.waitUntilExactlyOneExists(hasTestTag("coordinator.save"), timeoutMillis = 10_000)

            // Cancel drops the staged model: reopened, nothing is waiting to be saved.
            compose.onNodeWithTag("coordinator.cancel").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("coordinator.sheet"), timeoutMillis = 10_000)
            compose.onNodeWithTag("chat.coordinator").performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("coordinator.model"), timeoutMillis = 10_000)
            compose.onNodeWithTag("coordinator.save").assertDoesNotExist()
            compose.onNodeWithTag("coordinator.cancel").performClick()
            compose.waitUntilDoesNotExist(hasTestTag("coordinator.sheet"), timeoutMillis = 10_000)
        }
    }

    /**
     * A machine chosen in the coordinator sheet leaves the draft where it was typed, as on the
     * iPhone: only "Continue on <machine>'s coordinator" takes it along.
     */
    @Test fun aSeatChosenInTheSheetLeavesTheDraftOnItsOwnSeat() {
        launch("one-percy").use {
            openDrawer()
            val row = "drawer.percy.${FixtureOnePercy.studio.environmentId}"
            compose.waitUntilExactlyOneExists(hasTestTag(row), timeoutMillis = 10_000)
            compose.onNodeWithTag(row).performClick()
            compose.waitUntilExactlyOneExists(hasTestTag("composer.input"), timeoutMillis = 10_000)
            compose.onNodeWithTag("composer.input").performTextInput("Only for Studio")

            fun choose(environmentId: String) {
                compose.onNodeWithTag("chat.coordinator").performClick()
                val view = "coordinator.view.$environmentId"
                compose.waitUntilExactlyOneExists(hasTestTag(view), timeoutMillis = 10_000)
                compose.onNodeWithTag(view).performClick()
                compose.waitUntilDoesNotExist(hasTestTag("coordinator.sheet"), timeoutMillis = 10_000)
                compose.waitUntilExactlyOneExists(hasTestTag("composer.input"), timeoutMillis = 10_000)
            }
            choose(FixtureOnePercy.laptop.environmentId)
            compose.waitForIdle()
            compose.onNodeWithTag("composer.input").assert(hasText("Only for Studio", substring = true).not())
            choose(FixtureOnePercy.studio.environmentId)
            compose.waitUntil(timeoutMillis = 10_000) {
                runCatching { compose.onNodeWithTag("composer.input").assertTextContains("Only for Studio") }.isSuccess
            }
        }
    }
}
