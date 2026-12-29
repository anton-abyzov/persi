package com.specwithcode.sync

import com.specwithcode.wire.LifecycleSummary
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.ThreadStatus
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/** States that change with time alone (a snooze ends, a receipt expires, a turn stalls) set when the phone builds again. */
class ThreadStatusTimeTest {
    private val now = Instant.parse("2026-11-01T12:00:00Z")

    private fun build(cache: ShellSummaries.Cache, threads: List<ThreadShell>, at: Instant, id: String): CanonicalState? {
        val machine = ShellSummaries.Machine("env", "Mac", online = true, snapshot = TestData.shell(threads = threads))
        return ShellSummaries.build(listOf(machine), cache = cache, now = at).recentThreads.firstOrNull { it.ref.threadId == id }?.state
    }

    /** The phone builds again when time alone can move a row, a second after the boundary, so a quiet fleet still sees a snooze end. */
    @Test fun theNextWakeIsTheEarliestTimeARowCanChange() {
        val snoozed = TestData.thread(id = "thr_snoozed").copy(latestRunId = "run-s", status = ThreadStatus("completed"), snoozedUntil = now.plusSeconds(300))
        val quiet = TestData.thread(id = "thr_quiet").copy(latestRunId = "run-q", status = ThreadStatus("completed"))
        val cache = ShellSummaries.Cache()
        assertEquals(CanonicalState.Paused, build(cache, listOf(snoozed, quiet), now, "thr_snoozed"))
        val wake = assertNotNull(cache.nextWake(now))
        assertEquals(now.plusSeconds(301), wake)
        assertEquals(CanonicalState.Finished, build(cache, listOf(snoozed, quiet), wake, "thr_snoozed"))
        assertNull(cache.nextWake(wake))
    }

    /** A verified delivery record reads finished while its window holds and still finished once it expires. */
    @Test fun aReceiptExpiringWakesThePhone() {
        val receipt = LifecycleSummary(
            runId = "run-r",
            acceptanceRevision = "run-r",
            requestedAt = now.minusSeconds(60).toString(),
            recordedAt = now.minusSeconds(30).toString(),
            validUntil = now.plusSeconds(120).toString(),
        )
        val thread = TestData.thread(id = "thr_receipt").copy(latestRunId = "run-r", status = ThreadStatus("completed"), lifecycleSummary = receipt)
        val cache = ShellSummaries.Cache()
        assertEquals(CanonicalState.Finished, build(cache, listOf(thread), now, "thr_receipt"))
        val wake = assertNotNull(cache.nextWake(now))
        assertEquals(now.plusSeconds(121), wake)
        // An expired delivery record counts as no record, so the thread stays Finished (not ready
        // to resolve). The wake at validUntil is still scheduled so the phone re-reads the record.
        assertEquals(CanonicalState.Finished, build(cache, listOf(thread), wake, "thr_receipt"))
        assertNull(cache.nextWake(wake))
    }

    /** A running turn may stall ten minutes after its last activity (two hours when the server cannot say what runs). */
    @Test fun aRunningTurnChangesWhenItCouldStall() {
        val activity = now.minusSeconds(120)
        val running = TestData.thread(id = "thr_run").copy(
            latestRunId = "run-1",
            activeRunId = "run-1",
            status = ThreadStatus.Running,
            activeRunActivityAt = activity,
        )
        assertEquals(activity.plusMillis(StatusRules.RUN_STALL_IDLE_MS), ThreadStatusEngine.nextChange(listOf(running), now))
        val afterShort = activity.plusMillis(StatusRules.RUN_STALL_IDLE_MS)
        assertEquals(activity.plusMillis(StatusRules.RUN_STALL_WAITING_IDLE_MS), ThreadStatusEngine.nextChange(listOf(running), afterShort))
        assertNull(ThreadStatusEngine.nextChange(listOf(running), activity.plusMillis(StatusRules.RUN_STALL_WAITING_IDLE_MS)))
        // An idle thread with nothing dated in the future never changes with time.
        assertNull(ThreadStatusEngine.nextChange(listOf(TestData.thread()), now))
    }

    /** An unreachable machine's rows do not follow the clock, so it schedules no wake-up. */
    @Test fun anUnreachableMachineNeverWakes() {
        val snoozed = TestData.thread(id = "thr_snoozed").copy(snoozedUntil = now.plusSeconds(300))
        val cache = ShellSummaries.Cache()
        val machine = ShellSummaries.Machine("env", "Mac", online = false, snapshot = TestData.shell(threads = listOf(snoozed)))
        ShellSummaries.build(listOf(machine), cache = cache, now = now)
        assertNull(cache.nextWake(now))
    }
}
