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
}
