package com.specwithcode.android.push

import com.specwithcode.android.app.PendingLiveEngine
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.CanonicalState
import com.specwithcode.sync.DeliveredNotifications
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.ThreadSummary
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class ShadeReconcilerTest {
    private val base = 1_800_000_000_000L
    private val done = ThreadRef("m", "done")

    private class Pass(val atMillis: Long, val plan: DeliveredNotifications.Plan)

    private class Harness(scope: TestScope, base: Long, var tooRecent: Boolean = false) {
        val model = AppModel(PendingLiveEngine())
        val passes = mutableListOf<Pass>()
        val now = { base + scope.testScheduler.currentTime }
        val reconciler = ShadeReconciler(scope.backgroundScope, MutableStateFlow(model), { plan, judgedAt ->
            passes += Pass(judgedAt, plan)
            tooRecent
        }, now).also { it.start() }

        /** The machine's thread list catches up now. */
        fun catchUp(loading: Boolean = false) = model.update {
            it.copy(
                isLoading = loading,
                machines = listOf(MachineSummary(id = "m", label = "m", status = MachineStatus.Connected, caughtUpAt = Instant.ofEpochMilli(now()))),
                recentThreads = listOf(ThreadSummary(ref = ThreadRef("m", "done"), title = "done", state = CanonicalState.Finished, updatedAt = Instant.EPOCH, machineLabel = "m", machineOnline = true)),
            )
        }
    }

    /** Long enough for every pass; advanceUntilIdle does not run the reconciler's background scope. */
    private fun TestScope.settle() {
        advanceTimeBy(200_000)
        runCurrent()
    }

    @Test fun aCatchUpInFrontRunsOnePassAfterTheBurstSettles() = runTest {
        val h = Harness(this, base)
        h.reconciler.foreground()
        advanceTimeBy(5_000)
        h.passes.clear()
        h.catchUp()
        advanceTimeBy(ShadeReconciler.DEBOUNCE_MILLIS - 1)
        runCurrent()
        assertTrue(h.passes.isEmpty())
        advanceTimeBy(2)
        runCurrent()
        assertEquals(setOf(done), h.passes.single().plan.notWaiting)
        assertEquals(0, h.passes.single().plan.badge)
        settle()
        assertEquals(1, h.passes.size)
    }

    @Test fun aTooRecentAlertIsJudgedAgainOnceSettledAtMostFourTimes() = runTest {
        val h = Harness(this, base, tooRecent = true)
        h.reconciler.foreground()
        runCurrent()
        h.catchUp()
        settle()
        // The catch-up's pass replaced the foreground one still waiting out its pause.
        val gap = DeliveredNotifications.SETTLE_MILLIS + 1_000
        val first = base + ShadeReconciler.DEBOUNCE_MILLIS
        assertEquals(listOf(first, first + gap, first + 2 * gap, first + 3 * gap), h.passes.map { it.atMillis })
    }

    @Test fun nothingRunsInTheBackgroundOrWhileLoading() = runTest {
        val h = Harness(this, base)
        h.catchUp()
        settle()
        assertTrue(h.passes.isEmpty())
        h.reconciler.foreground()
        h.catchUp(loading = true)
        settle()
        assertTrue(h.passes.isEmpty())
        h.catchUp()
        settle()
        assertEquals(1, h.passes.size)
    }

    @Test fun onlyATripToTheBackgroundAsksTheMachinesToCatchUpAgain() = runTest {
        val h = Harness(this, base)
        h.reconciler.foreground()
        settle()
        h.catchUp()
        settle()
        assertEquals(setOf(done), h.passes.last().plan.notWaiting)
        // A rotation is not a trip away: the catch-up still counts.
        h.passes.clear()
        h.reconciler.background(changingConfigurations = true)
        advanceTimeBy(10_000)
        h.reconciler.foreground()
        settle()
        assertEquals(setOf(done), h.passes.single().plan.notWaiting)
        // Back from the background, the list may predate what came in meanwhile: judge nothing.
        h.passes.clear()
        h.reconciler.background(changingConfigurations = false)
        advanceTimeBy(10_000)
        h.reconciler.foreground()
        settle()
        assertTrue(h.passes.single().plan.notWaiting.isEmpty())
        assertNull(h.passes.single().plan.badge)
    }
}
