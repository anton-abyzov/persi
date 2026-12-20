package com.specwithcode.sync

import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** A project's thread list in the shared groups, and the Failed group's age fold. */
class ThreadSectionsTest {
    private val now = Instant.parse("2026-12-01T12:00:00Z")

    private fun thread(id: String, state: CanonicalState, minutesAgo: Long = 0, pinned: Boolean = false, failedAt: Instant? = null) = ThreadSummary(
        ref = ThreadRef("env-a", id),
        title = id,
        state = state,
        updatedAt = now.minusSeconds(minutesAgo * 60),
        activityAt = now.minusSeconds(minutesAgo * 60),
        isPinned = pinned,
        machineLabel = "Office Mac",
        machineOnline = true,
        failedAt = failedAt,
    )

    @Test fun sectionsFollowTheSharedOrderAndHideEmptyGroups() {
        val threads = listOf(
            thread("finished", CanonicalState.Finished),
            thread("paused", CanonicalState.Paused, 5),
            thread("planned", CanonicalState.Planned, 1),
            thread("resolved", CanonicalState.Resolved),
            thread("needs", CanonicalState.NeedsYou),
            thread("failed", CanonicalState.Failed),
        )
        val sections = ProjectThreadSections.of(threads)
        val expected = ThreadStatusGroups.ordered.map { it.group }
            .filter { it in setOf(CanonicalGroup.NeedsYou, CanonicalGroup.Failed, CanonicalGroup.Planned, CanonicalGroup.Finished, CanonicalGroup.Resolved) }
        assertEquals(expected, sections.map { it.group })
        assertEquals(listOf("planned", "paused"), sections.first { it.group == CanonicalGroup.Planned }.threads.map { it.ref.threadId })
        assertEquals("Planned & paused", sections.first { it.group == CanonicalGroup.Planned }.heading)
        assertEquals(listOf(CanonicalGroup.Resolved), sections.filter { it.foldedByDefault }.map { it.group })
    }

    @Test fun pinnedFirstThenLatestActivity() {
        val threads = listOf(
            thread("old", CanonicalState.Working, 30),
            thread("new", CanonicalState.Working, 1),
            thread("pinned", CanonicalState.Working, 60, pinned = true),
        )
        assertEquals(listOf("pinned", "new", "old"), ProjectThreadSections.of(threads).single().threads.map { it.ref.threadId })
    }

    @Test fun aFilterNarrowsAndCanEmptyTheList() {
        val threads = listOf(thread("login", CanonicalState.Working), thread("docs", CanonicalState.Finished))
        assertEquals(listOf("login"), ProjectThreadSections.of(threads) { it.title == "login" }.flatMap { it.threads }.map { it.ref.threadId })
        assertTrue(ProjectThreadSections.of(threads) { false }.isEmpty())
    }

    @Test fun failuresOlderThanTheFoldAgeWaitBehindOneLine() {
        val days = ThreadStatusGroups.FAILED_FOLD_AFTER_DAYS
        val recent = thread("recent", CanonicalState.Failed, failedAt = now.minus(Duration.ofHours(3)))
        val exactly = thread("exactly", CanonicalState.Failed, failedAt = now.minus(Duration.ofDays(days)))
        val older = thread("older", CanonicalState.Failed, failedAt = now.minus(Duration.ofDays(days)).minusSeconds(1))
        val noTime = thread("no-time", CanonicalState.Failed, failedAt = null)
        val split = FailedFold.split(listOf(recent, exactly, older, noTime), now, searching = false)
        assertEquals(listOf("recent", "exactly", "no-time"), split.recent.map { it.ref.threadId })
        assertEquals(listOf("older"), split.older.map { it.ref.threadId })
        assertEquals("1 older", split.olderLabel)
        assertFalse(FailedFold.isOlder(exactly, now))
        assertFalse(FailedFold.isOlder(noTime, now))
    }

    @Test fun searchingShowsEveryFailure() {
        val older = thread("older", CanonicalState.Failed, failedAt = now.minus(Duration.ofDays(30)))
        val split = FailedFold.split(listOf(older), now, searching = true)
        assertEquals(listOf("older"), split.recent.map { it.ref.threadId })
        assertNull(split.olderLabel)
    }

    @Test fun failureTimeIsTheRunEndNeverBeforeActivity() {
        val ended = "2026-11-20T10:00:00.000Z"
        val shell = TestData.thread(id = "thr_failed").copy(
            status = com.specwithcode.wire.ThreadStatus.Failed,
            latestRunId = "run-1",
            sentLatestRunCompletedAt = com.specwithcode.wire.Sent(Instant.parse(ended)),
        )
        assertEquals(Instant.parse(ended), ShellSummaries.failureTime(shell, Instant.parse("2026-11-01T00:00:00Z")))
        // A message after the failure moves the time forward, so a thread just touched is not folded.
        val later = Instant.parse("2026-11-29T00:00:00Z")
        assertEquals(later, ShellSummaries.failureTime(shell, later))
    }
}
