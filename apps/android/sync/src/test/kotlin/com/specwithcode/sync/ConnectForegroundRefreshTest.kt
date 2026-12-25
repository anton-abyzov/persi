package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** When coming back to the front lists the Connect account's computers again: the iPhone's `refreshConnectIfStale`. */
class ConnectForegroundRefreshTest {
    private fun due(accountSignedIn: Boolean = true, shown: Boolean = true, dropped: Boolean = false, last: Long? = 0L, now: Long) =
        ConnectForegroundRefresh.shouldRefresh(accountSignedIn, shown, dropped, last, now)

    @Test fun signedInItListsAgainAfterAMinute() {
        assertFalse(due(last = 1_000, now = 1_000 + 59_999))
        assertTrue(due(last = 1_000, now = 1_000 + 60_000))
        assertTrue(due(last = null, now = 5))
    }

    @Test fun aDroppedSessionIsNoticedAtOnceTheFirstTime() {
        // Still shown signed in: at once, whatever the interval says.
        assertTrue(due(accountSignedIn = false, shown = true, dropped = true, last = 1_000, now = 1_001))
        // Already shown signed out: retried at most once a minute.
        assertFalse(due(accountSignedIn = false, shown = false, dropped = true, last = 1_000, now = 1_001))
        assertTrue(due(accountSignedIn = false, shown = false, dropped = true, last = 1_000, now = 61_000))
    }

    @Test fun signedOutHereNothingIsAsked() {
        assertFalse(due(accountSignedIn = false, shown = false, dropped = false, last = null, now = 1_000_000))
    }

    @Test fun aSessionCountsAsDroppedOnlyWhenNobodySignedOutHere() {
        fun dropped(account: Boolean = false, signingOut: Boolean = false, removal: Boolean = false, removed: Boolean = false, was: Boolean = true, shown: Boolean = false) =
            ConnectForegroundRefresh.sessionDropped(account, signingOut, removal, removed, was, shown)
        assertTrue(dropped())
        assertTrue(dropped(was = false, shown = true))
        assertFalse(dropped(was = false, shown = false))
        assertFalse(dropped(account = true))
        assertFalse(dropped(signingOut = true))
        assertFalse(dropped(removal = true))
        assertFalse(dropped(removed = true))
    }
}
