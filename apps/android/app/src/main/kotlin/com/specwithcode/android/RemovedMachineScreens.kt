package com.specwithcode.android

/**
 * A screen that shows one computer's data (a chat, its threads, a project's settings, a new
 * thread on it, its device stream) closes when that computer leaves this phone: Remove,
 * sign-out of an account-only computer, or this phone removed from the account. The app goes
 * Home, so nothing of a removed computer stays on screen.
 */
object RemovedMachineScreens {
    /**
     * Whether the screen showing [machineOnScreen] must close: the computer was listed in
     * [before] and is gone from [now]. A computer not yet listed (the list is still loading,
     * or the screen was opened from a link) never closes a screen.
     */
    fun leaves(machineOnScreen: String?, before: Set<String>, now: Set<String>): Boolean =
        machineOnScreen != null && machineOnScreen in before && machineOnScreen !in now
}
