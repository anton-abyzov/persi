package com.specwithcode.sync

import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.ThreadStatus
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * A server older than the status fields (no latestRunCompletedAt, activeWork, lifecycleSummary,
 * lostBackgroundWork, nativeSubagentStatus, activeRunActivityAt or typed pullRequests) still gets
 * a state from the fields it sends, as the desktop's `presentThreadShell` reads them: an ended
 * run ended at the last update.
 */
class OlderServerStatusTest {
    private val now = Instant.parse("2026-10-18T09:00:00Z")
    private val updated = "2026-10-18T07:00:00.000Z"

    private fun row(status: ThreadStatus, ran: Boolean = true): ThreadSummary {
        val base = TestData.thread(updatedAt = updated)
        val shell: ThreadShell = if (ran) base.copy(latestRunId = "run-1", status = status) else base
        assertNull(shell.sentLatestRunCompletedAt)
        assertNull(shell.sentActiveWork)
        assertNull(shell.lifecycleSummary)
        assertNull(shell.pullRequests)
        val machine = ShellSummaries.Machine(
            environmentId = "env-a",
            label = "Office Mac",
            online = true,
            snapshot = ShellSnapshot(snapshotSequence = 0, threads = listOf(shell), projects = listOf(TestData.project())),
        )
        return ShellSummaries.build(listOf(machine), now = now).threadsByProject.values.flatten().single()
    }

    @Test fun olderShellsClassifyFromTheFieldsPresent() {
        assertEquals(CanonicalState.Planned, row(ThreadStatus.Idle, ran = false).state)
        assertEquals(CanonicalState.Finished, row(ThreadStatus.Completed).state)
        assertEquals(CanonicalState.Working, row(ThreadStatus.Running).state)
        assertEquals(CanonicalState.Stopped, row(ThreadStatus.Interrupted).state)
        val failed = row(ThreadStatus.Failed)
        assertEquals(CanonicalState.Failed, failed.state)
        // With no run end on the wire the run ended at the last update.
        assertEquals(Instant.parse(updated), failed.failedAt)
        assertEquals(false, failed.needsAttention)
    }
}
