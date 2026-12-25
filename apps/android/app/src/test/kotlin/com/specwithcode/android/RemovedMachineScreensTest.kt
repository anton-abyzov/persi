package com.specwithcode.android

import kotlin.test.Test
import kotlin.test.assertEquals

class RemovedMachineScreensTest {
    private val both = setOf("env-direct", "env-account")

    @Test
    fun onlyTheRemovedComputersScreenCloses() {
        val cases = listOf(
            // screen's computer, listed before, listed now, closes
            Triple("env-account", both to setOf("env-direct"), true),
            Triple("env-direct", both to setOf("env-direct"), false),
            Triple("env-account", both to emptySet(), true),
            // Still loading or opened from a link: the computer was never listed.
            Triple("env-new", emptySet<String>() to emptySet(), false),
            Triple("env-account", emptySet<String>() to both, false),
            // A screen with no computer (Home, Settings, a computer's own page).
            Triple(null, both to emptySet(), false),
        )
        for ((machine, lists, closes) in cases) {
            assertEquals(closes, RemovedMachineScreens.leaves(machine, lists.first, lists.second), "screen of $machine, ${lists.first} -> ${lists.second}")
        }
    }

    /**
     * Sign-out runs from Settings, so a removed computer's chat sits below it on the back stack.
     * The removal is remembered, and that chat closes when Back brings it to the top.
     */
    @Test
    fun aScreenBelowTheTopClosesWhenItComesBack() {
        val removed = RemovedMachineScreens.gone(emptySet(), both, setOf("env-direct"))
        assertEquals(setOf("env-account"), removed)
        // Settings on top: nothing to close yet.
        assertEquals(false, RemovedMachineScreens.leaves(null, removed))
        // Later lists without the computer keep it removed; Back shows its chat, which closes.
        val later = RemovedMachineScreens.gone(removed, setOf("env-direct"), setOf("env-direct"))
        assertEquals(true, RemovedMachineScreens.leaves("env-account", later))
        assertEquals(false, RemovedMachineScreens.leaves("env-direct", later))
        // Paired again, its screens stay open.
        val again = RemovedMachineScreens.gone(later, setOf("env-direct"), both)
        assertEquals(false, RemovedMachineScreens.leaves("env-account", again))
        // Opened from a link before the list loaded: never listed, never removed.
        assertEquals(false, RemovedMachineScreens.leaves("env-new", RemovedMachineScreens.gone(emptySet(), emptySet(), emptySet())))
    }

    /**
     * S4: a chat on an account-only computer sits below Settings; sign-out, sign back in there,
     * and the same computer returns before Back. The old chat entry still closes: it holds the
     * session the removal blanked. A chat opened after the return stays open.
     */
    @Test
    fun aScreenFromBeforeTheRemovalClosesEvenWhenItsComputerReturns() {
        val stack = listOf("home" to null, "chat-old" to "env-account", "settings" to null)
        val removed = RemovedMachineScreens.gone(emptySet(), both, setOf("env-direct"))
        val closed = RemovedMachineScreens.closedEntries(emptySet(), stack, removed)
        assertEquals(setOf("chat-old"), closed)
        // Signed back in: the same computer is listed again, so it is no longer removed.
        val back = RemovedMachineScreens.gone(removed, setOf("env-direct"), both)
        assertEquals(emptySet(), back)
        val still = RemovedMachineScreens.closedEntries(closed, stack, back)
        assertEquals(true, "chat-old" in still, "the old chat entry survived the computer's return")
        // A chat opened on the returned computer is a new entry and stays open.
        val later = RemovedMachineScreens.closedEntries(still, stack + ("chat-new" to "env-account"), back)
        assertEquals(false, "chat-new" in later)
        // Once Home cleared the stack, the closed entries are forgotten.
        assertEquals(emptySet(), RemovedMachineScreens.closedEntries(later, listOf("home" to null), back))
    }
}
