package com.specwithcode.android

import com.specwithcode.sync.AppState
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Leaving an account ends on Welcome when no computer is left. The screens hear of the sign-out
 * and of the computers going separately, in either order and sometimes far apart, so each test
 * feeds [WelcomeReturn] what the screens see, one change at a time.
 */
class WelcomeReturnTest {
    /** Reached only through the account: it goes with it. */
    private val mini = MachineSummary("env-mini", "Mini", MachineStatus.Connected, viaConnect = true)

    /** Paired with a link: it stays when the account goes. */
    private val mac = MachineSummary("env-mac", "Mac", MachineStatus.Connected)

    private val rule = WelcomeReturn()

    private fun sees(signedIn: Boolean, vararg machines: MachineSummary, onWelcome: Boolean = false, pairing: Boolean = false, isSample: Boolean = false): Boolean =
        rule.leaves(signedIn, AppState(isLoading = false, machines = machines.toList()), isSample, onWelcome, pairing)

    /** Sign out, from Settings or from home: the sign-out shows first, its computers go a moment later. */
    @Test fun signingOutEndsOnWelcomeOnceTheAccountsComputersAreGone() {
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = false, mini), "its computer is still listed")
        assertTrue(sees(signedIn = false), "no computer is left")
    }

    /** Deleting the account: the screens hear of the sign-out only after its computers went. */
    @Test fun theComputersGoingFirstEndsOnWelcomeToo() {
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = true), "still signed in, as far as the screens know")
        assertTrue(sees(signedIn = false))
    }

    /** Removed on another phone while the app was closed: it opens signed out, and the relay says why later. */
    @Test fun aPhoneFoundRemovedAfterItsSessionEndedEndsOnWelcome() {
        assertFalse(sees(signedIn = false, mini))
        assertFalse(sees(signedIn = false, mini), "another screen opened; nothing changed")
        assertTrue(sees(signedIn = false), "the account's computers went with the removal")
    }

    /** The removal was already known at launch: home was chosen by a computer that went before the screens first looked. */
    @Test fun computersGoneBeforeTheFirstLookEndOnWelcome() {
        val empty = AppState(isLoading = false)
        assertTrue(WelcomeReturn().leaves(signedIn = false, empty, isSample = false, onWelcome = false, pairing = false, startedAtHome = true))
        // Opened on Welcome and moved on by a pairing link or a tap: left alone.
        assertFalse(WelcomeReturn().leaves(signedIn = false, empty, isSample = false, onWelcome = false, pairing = false, startedAtHome = false))
        assertFalse(WelcomeReturn().leaves(signedIn = false, empty, isSample = true, onWelcome = false, pairing = false, startedAtHome = true))
        assertFalse(WelcomeReturn().leaves(signedIn = false, AppState(isLoading = false, machines = listOf(mac)), isSample = false, onWelcome = false, pairing = false, startedAtHome = true))
        assertFalse(WelcomeReturn().leaves(signedIn = true, empty, isSample = false, onWelcome = false, pairing = false, startedAtHome = true))
    }

    /** A sign-out heard before the saved computers were read waits for them. */
    @Test fun aSignOutWhileTheComputersAreStillBeingReadWaitsForThem() {
        val loading = AppState()
        fun first() = WelcomeReturn().also { assertFalse(it.leaves(signedIn = true, loading, isSample = false, onWelcome = false, pairing = false, startedAtHome = true)) }
        val paired = first()
        assertFalse(paired.leaves(signedIn = false, loading, isSample = false, onWelcome = false, pairing = false), "nothing is known yet")
        assertFalse(paired.leaves(signedIn = false, AppState(isLoading = false, machines = listOf(mac)), isSample = false, onWelcome = false, pairing = false), "a computer paired by link was saved")
        val nothing = first()
        assertFalse(nothing.leaves(signedIn = false, loading, isSample = false, onWelcome = false, pairing = false))
        assertTrue(nothing.leaves(signedIn = false, AppState(isLoading = false), isSample = false, onWelcome = false, pairing = false), "read, and no computer is left")
    }

    @Test fun signingOutWithNoComputerAtAllEndsOnWelcome() {
        assertFalse(sees(signedIn = true))
        assertTrue(sees(signedIn = false))
    }

    /** A removed computer's open screen closes to home in the same moment: Welcome still follows. */
    @Test fun homeOpeningInTheSameMomentStillEndsOnWelcome() {
        assertFalse(sees(signedIn = true, mini))
        assertTrue(sees(signedIn = false))
        assertTrue(sees(signedIn = false), "home opened over it")
        assertFalse(sees(signedIn = false, onWelcome = true))
        assertFalse(sees(signedIn = false), "once on Welcome, a later screen stays")
    }

    @Test fun aComputerPairedByLinkKeepsHome() {
        assertFalse(sees(signedIn = true, mini, mac))
        assertFalse(sees(signedIn = false, mini, mac))
        assertFalse(sees(signedIn = false, mac))
        // Removing that last computer by hand, later, stays on home as before.
        assertFalse(sees(signedIn = false))
    }

    /** On purpose: a session that only ended elsewhere keeps its computers listed until the next sign-in. */
    @Test fun aSessionThatOnlyEndedElsewhereKeepsHome() {
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = false, mini))
        assertFalse(sees(signedIn = false, mini))
    }

    @Test fun aPairingLinkOnAColdStartIsNotSentBackToWelcome() {
        assertFalse(sees(signedIn = false, pairing = true))
        assertFalse(sees(signedIn = false, pairing = true))
    }

    /** The pairing screen is left alone; Welcome follows only if it is left with nothing paired. */
    @Test fun aRemovalFoundWhilePairingWaitsForThePairingScreen() {
        assertFalse(sees(signedIn = false, mini, pairing = true))
        assertFalse(sees(signedIn = false, pairing = true))
        assertTrue(sees(signedIn = false), "left without pairing")
    }

    /** A rotation while the pairing screen holds Welcome back: what the rule saw is kept. */
    @Test fun aReturnHeldBackSurvivesTheActivityBeingMadeAgain() {
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = false, mini, pairing = true))
        assertFalse(sees(signedIn = false, pairing = true))
        val again = WelcomeReturn.restored(rule.saved())
        assertTrue(again.leaves(signedIn = false, AppState(isLoading = false), isSample = false, onWelcome = false, pairing = false))
        // Nothing held back: the first pass after a rotation is no sign-out.
        val idle = WelcomeReturn.restored(WelcomeReturn().saved())
        assertFalse(idle.leaves(signedIn = false, AppState(isLoading = false), isSample = false, onWelcome = false, pairing = false))
        // A computer that went during the rotation is still seen to have left.
        val before = WelcomeReturn().also { it.leaves(signedIn = false, AppState(isLoading = false, machines = listOf(mini)), isSample = false, onWelcome = false, pairing = false) }
        assertTrue(WelcomeReturn.restored(before.saved()).leaves(signedIn = false, AppState(isLoading = false), isSample = false, onWelcome = false, pairing = false))
    }

    @Test fun pairingAfterARemovalKeepsHome() {
        assertFalse(sees(signedIn = false, mini, pairing = true))
        assertFalse(sees(signedIn = false, pairing = true))
        assertFalse(sees(signedIn = false, mac), "paired")
        assertFalse(sees(signedIn = false, mac))
    }

    @Test fun signingInAgainBeforeTheComputersGoKeepsHome() {
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = false, mini))
        assertFalse(sees(signedIn = true, mini))
        assertFalse(sees(signedIn = true))
    }

    @Test fun sampleDataKeepsHome() {
        assertFalse(sees(signedIn = true, mini, isSample = true))
        assertFalse(sees(signedIn = false, isSample = true))
    }
}
