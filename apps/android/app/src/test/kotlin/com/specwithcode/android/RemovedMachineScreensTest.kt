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
}
