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

    /**
     * The computers removed while the app runs: [removed] so far, plus any listed in [before]
     * and gone from [now], minus any listed again. Account exits run from Settings, so a removed
     * computer's screen can sit below the top; this set closes it when Back brings it up.
     */
    fun gone(removed: Set<String>, before: Set<String>, now: Set<String>): Set<String> = (removed + (before - now)) - now

    /** Whether the screen showing [machineOnScreen] must close, its computer being in [removed]. */
    fun leaves(machineOnScreen: String?, removed: Set<String>): Boolean = machineOnScreen != null && machineOnScreen in removed

    /**
     * The back stack entries that must close: [closed] so far, still among [entries], plus every
     * entry in [entries] (entry id to the computer its screen shows, each screen that came to the
     * top and may still be on the stack) whose computer is in [removed]. An entry is closed for good: its screen still holds the chat the removal blanked
     * and let go, so it stays closed even when the same computer comes back. Screens opened after
     * that get the fresh chat and stay open.
     */
    fun closedEntries(closed: Set<String>, entries: List<Pair<String, String?>>, removed: Set<String>): Set<String> {
        val onStack = entries.map { it.first }.toSet()
        return (closed intersect onStack) + entries.filter { (_, machine) -> machine != null && machine in removed }.map { it.first }
    }
}
