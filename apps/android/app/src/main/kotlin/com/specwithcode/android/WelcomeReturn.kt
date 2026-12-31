package com.specwithcode.android

import com.specwithcode.android.app.AppViewModel
import com.specwithcode.sync.AppState

/**
 * When leaving an account sends the screens back to Welcome: Sign out, account deletion, or this
 * phone removed from the account, with no computer left. The screens hear of the sign-out and of
 * the account's computers going separately: in either order, and far apart when a removal is
 * only confirmed later. So the rule holds what it saw last and is asked again at every change of
 * the sign-in, of the computers and of the screen on top.
 *
 * A computer paired with a link stays, and so does home; removing it by hand later stays on home
 * too. A session that only ended elsewhere keeps its computers listed, so it keeps home as well.
 */
class WelcomeReturn {
    /** The sign-in the screens last saw; null until the first pass. */
    private var signedInBefore: Boolean? = null

    /** The computers reached only through the account, as last listed. */
    private var accountComputersBefore = emptySet<String>()

    /** An account exit left nothing, and Welcome is not on screen yet. */
    private var pending = false

    /** What the rule holds, for the screens to keep while the activity is made again (a rotation). */
    fun saved(): List<String> = listOf(signedInBefore?.toString().orEmpty(), pending.toString()) + accountComputersBefore

    companion object {
        /** The rule as [saved] left it. */
        fun restored(saved: List<String>): WelcomeReturn = WelcomeReturn().apply {
            signedInBefore = saved.getOrNull(0)?.toBooleanStrictOrNull()
            pending = saved.getOrNull(1) == "true"
            accountComputersBefore = saved.drop(2).toSet()
        }
    }

    /**
     * Whether to go to Welcome now. [pairing]: the pairing screen is on top and is left alone, so
     * a pairing link that opened the app is never sent back; Welcome follows if it is left with
     * nothing paired. [startedAtHome]: this session opened on home, which it only does signed in
     * or with a computer listed; signed out with none on the first pass, the account's computers
     * went before the screens first looked (this phone was removed while the app was closed).
     */
    fun leaves(signedIn: Boolean, state: AppState, isSample: Boolean, onWelcome: Boolean, pairing: Boolean, startedAtHome: Boolean = false): Boolean {
        val accountComputers = state.machines.filter { it.viaConnect }.map { it.id }.toSet()
        val signedOutNow = if (signedInBefore == null) startedAtHome && !signedIn else signedInBefore == true && !signedIn
        val accountComputerLeft = (accountComputersBefore - accountComputers).isNotEmpty()
        signedInBefore = signedIn
        accountComputersBefore = accountComputers
        if (signedOutNow || accountComputerLeft) pending = true
        // Signed in, a computer still or again listed, sample data, or Welcome reached: nothing to leave for.
        if (onWelcome || AppViewModel.startsAtHome(state, isSample, signedIn)) pending = false
        // While the saved computers are still being read, an empty list says nothing yet.
        return pending && !pairing && !state.isLoading
    }
}
