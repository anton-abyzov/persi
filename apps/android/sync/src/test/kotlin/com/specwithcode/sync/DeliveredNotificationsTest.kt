package com.specwithcode.sync

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DeliveredNotificationsTest {
    private val a = ThreadRef("env", "a")
    private val b = ThreadRef("env", "b")
    private val otherMachineA = ThreadRef("env-2", "a")
    private val judgedAt = 10_000_000L
    private val old = judgedAt - 600_000

    private fun notices() = listOf(
        DeliveredNotice("1", a, old),
        DeliveredNotice("2", a, old),
        DeliveredNotice("3", b, old),
        DeliveredNotice("4", otherMachineA, old),
        DeliveredNotice("5", null, old),
    )

    @Test
    fun clearingAThreadRemovesOnlyItsNotifications() {
        assertEquals(listOf("1", "2"), DeliveredNotifications.clear(a, notices()))
        // The tag the app posts with names the thread, machine included.
        assertEquals(otherMachineA, DeliveredNotifications.thread(DeliveredNotifications.tag(otherMachineA)))
        assertNull(DeliveredNotifications.thread("agent-alert"))
    }

    @Test
    fun reconcileRemovesThreadsNotWaitingAndSetsTheBadge() {
        val outcome = DeliveredNotifications.reconcile(setOf(b, otherMachineA), 0, judgedAt, notices())
        assertEquals(listOf("3", "4"), outcome.remove)
        assertEquals(0, outcome.badge)
        assertFalse(outcome.again)
        assertNull(DeliveredNotifications.reconcile(emptySet(), null, judgedAt, notices()).badge)
    }

    @Test
    fun reconcileKeepsARecentNotificationAndTheBadge() {
        // A request that arrived moments ago may not be in the thread list yet.
        val delivered = notices() + DeliveredNotice("6", b, judgedAt - 5_000)
        val first = DeliveredNotifications.reconcile(setOf(b), 0, judgedAt, delivered)
        assertTrue(first.again)
        assertEquals(listOf("3"), first.remove)
        assertNull(first.badge)
        // Judged again once it has settled, it goes and the badge is set.
        val settled = DeliveredNotifications.reconcile(setOf(b), 0, judgedAt + 31_000, delivered - delivered[2])
        assertFalse(settled.again)
        assertEquals(listOf("6"), settled.remove)
        assertEquals(0, settled.badge)
    }

    private val since = Instant.ofEpochSecond(1_000)

    private fun machine(id: String, status: MachineStatus = MachineStatus.Connected, stale: Boolean = false, settling: Boolean = false, disconnected: Boolean = false, caughtUpAt: Instant? = Instant.ofEpochSecond(1_010)) =
        MachineSummary(id = id, label = id, status = status, isStale = stale, isSettling = settling, isDisconnected = disconnected, caughtUpAt = caughtUpAt)

    private fun thread(env: String, id: String, state: CanonicalState = CanonicalState.Finished) =
        ThreadSummary(ref = ThreadRef(env, id), title = id, state = state, updatedAt = Instant.EPOCH, machineLabel = env, machineOnline = true)

    private fun plan(machines: List<MachineSummary>, threads: List<ThreadSummary>, unloaded: Set<String> = emptySet(), loading: Boolean = false) =
        DeliveredNotifications.plan(machines, threads, unloaded, loading, since)

    @Test
    fun planClearsThreadsThatDoNotNeedThePersonAndCountsTheOnesThatDo() {
        val result = plan(listOf(machine("a")), listOf(
            thread("a", "done"),
            thread("a", "working", CanonicalState.Working),
            thread("a", "asks", CanonicalState.NeedsYou),
            thread("a", "resolved", CanonicalState.Resolved),
            thread("a", "asks", CanonicalState.NeedsYou),
        ))
        assertEquals(1, result.badge)
        assertEquals(setOf("done", "working", "resolved").map { ThreadRef("a", it) }.toSet(), result.notWaiting)
    }

    @Test
    fun planLeavesAMachineThatHasNotCaughtUpSinceForegroundAlone() {
        val untrusted = listOf(
            machine("b", status = MachineStatus.Offline),
            machine("b", stale = true),
            machine("b", settling = true),
            machine("b", disconnected = true),
            machine("b", caughtUpAt = null),
            // Caught up before the app came back: the list may predate new requests.
            machine("b", caughtUpAt = Instant.ofEpochSecond(990)),
        )
        for (other in untrusted) {
            val result = plan(listOf(machine("a"), other), listOf(thread("a", "done"), thread("b", "done")))
            assertEquals(setOf(ThreadRef("a", "done")), result.notWaiting)
            assertNull(result.badge)
        }
        val unloaded = plan(listOf(machine("a"), machine("b")), listOf(thread("b", "done")), unloaded = setOf("b"))
        assertTrue(unloaded.notWaiting.isEmpty())
        assertNull(unloaded.badge)
    }

    @Test
    fun planSetsNoBadgeWhileLoading() {
        assertNull(plan(listOf(machine("a")), listOf(thread("a", "asks", CanonicalState.NeedsYou)), loading = true).badge)
    }
}
