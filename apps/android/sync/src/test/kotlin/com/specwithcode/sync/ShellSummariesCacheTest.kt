package com.specwithcode.sync

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame

/** The per-machine cache gives exactly what a full rebuild gives, and reuses unchanged machines. */
class ShellSummariesCacheTest {
    // A fixed clock: the cache keys on the minute, so a real one could miss between two builds.
    private val now = Instant.parse("2026-11-01T12:00:00Z")

    private fun machine(id: String, label: String, threads: Int, online: Boolean = true, titleSuffix: String = "") = ShellSummaries.Machine(
        environmentId = id,
        label = label,
        online = online,
        snapshot = TestData.shell(
            threads = (1..threads).map { TestData.thread(id = "thr_$it", title = "Thread $it$titleSuffix") }
                // One thread runs on the other machine, so placement reads the directory.
                .mapIndexed { i, t -> if (i == 0) t.copy(executionMachineId = if (id == "env-a") "env-b" else "env-a") else t },
        ),
        lastSeenAt = Instant.parse("2026-11-01T00:00:00Z"),
    )

    @Test fun cachedBuildsMatchFullBuildsAcrossChanges() {
        val cache = ShellSummaries.Cache()
        var a = machine("env-a", "Mac Studio", 3)
        var b = machine("env-b", "MacBook", 2)
        fun check(includeAide: Boolean = true) =
            assertEquals(ShellSummaries.build(listOf(a, b), includeAide, now = now), ShellSummaries.build(listOf(a, b), includeAide, cache, now = now))

        check()
        // A chunk on one machine.
        b = machine("env-b", "MacBook", 2, titleSuffix = " (edited)")
        check()
        // The other machine goes offline: placements on the first change too.
        b = b.copy(online = false)
        check()
        a = a.copy(label = "Studio")
        check()
        check(includeAide = false)
        b = machine("env-b", "MacBook", 3)
        check()
        // A machine removed.
        assertEquals(ShellSummaries.build(listOf(a), now = now), ShellSummaries.build(listOf(a), cache = cache, now = now))
    }

    @Test fun anUnchangedMachineKeepsItsRowsWhenAnotherOneChanges() {
        val cache = ShellSummaries.Cache()
        val a = machine("env-a", "Mac Studio", 3)
        val first = ShellSummaries.build(listOf(a, machine("env-b", "MacBook", 2)), cache = cache, now = now)
        val second = ShellSummaries.build(listOf(a, machine("env-b", "MacBook", 2, titleSuffix = " (edited)")), cache = cache, now = now)
        val rowA = { out: ShellSummaries.Output -> out.recentThreads.first { it.ref.environmentId == "env-a" && it.ref.threadId == "thr_2" } }
        val rowB = { out: ShellSummaries.Output -> out.recentThreads.first { it.ref.environmentId == "env-b" && it.ref.threadId == "thr_2" } }
        assertSame(rowA(first), rowA(second))
        assertNotSame(rowB(first), rowB(second))
        assertEquals("Thread 2 (edited)", rowB(second).title)
    }

    @Test fun aSnoozeEndingChangesTheStateWithNoShellChange() {
        val cache = ShellSummaries.Cache()
        val snoozed = TestData.thread(id = "thr_1").copy(snoozedUntil = now.plusSeconds(30))
        val a = ShellSummaries.Machine("env-a", "Mac Studio", online = true, snapshot = TestData.shell(threads = listOf(snoozed)))
        fun state(at: Instant) = ShellSummaries.build(listOf(a), cache = cache, now = at).recentThreads.single().state
        assertEquals(CanonicalState.Paused, state(now))
        // The same shells a minute later: the cached rows must not keep the ended snooze.
        val later = now.plusSeconds(90)
        assertEquals(ShellSummaries.build(listOf(a), now = later).recentThreads.single().state, state(later))
        assertNotEquals(CanonicalState.Paused, state(later))
    }

    @Test fun recentsLeaveOutCoordinatorWorkersThatTheProjectStillLists() {
        val worker = TestData.thread(id = "thr_worker").let {
            it.copy(lineage = it.lineage.copy(parentThreadId = "project-coordinator:proj_1", relationshipToParent = com.specwithcode.wire.LineageRelationship.Subagent))
        }
        val a = ShellSummaries.Machine("env-a", "Mac Studio", online = true, snapshot = TestData.shell(threads = listOf(TestData.thread(id = "thr_1"), worker)))
        val output = ShellSummaries.build(listOf(a), now = now)
        assertEquals(listOf("thr_1"), output.recentThreads.map { it.ref.threadId })
        val listed = output.threadsByProject.values.flatten().map { it.ref.threadId to it.isCoordinatorWorker }.toSet()
        assertEquals(setOf("thr_1" to false, "thr_worker" to true), listed)
    }

    @Test fun rowsCarryTheirMachinesColour() {
        val a = machine("env-a", "Mac Studio", 2)
        val b = machine("env-b", "MacBook", 1)
        val colors = mapOf("env-a" to com.specwithcode.wire.MachineColor.Teal, "env-b" to com.specwithcode.wire.MachineColor.Orange)
        val rows = ShellSummaries.build(listOf(a, b), now = now, colors = colors).recentThreads
        val moved = rows.first { it.ref == ThreadRef("env-a", "thr_1") }
        // It lives on env-a and runs on env-b.
        assertEquals(com.specwithcode.wire.MachineColor.Teal, moved.placement.ownerColor)
        assertEquals(com.specwithcode.wire.MachineColor.Orange, moved.placement.runsOnColor)
    }
}
