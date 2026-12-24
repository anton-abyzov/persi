package com.specwithcode.android.push

import com.specwithcode.sync.ThreadRef
import org.junit.After
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The chat on screen silences its own alerts, also while one chat animates into the next. */
class ForegroundThreadTest {
    private val a = ThreadRef("env-1", "t-a")
    private val b = ThreadRef("env-1", "t-b")

    @After fun tearDown() = ForegroundThread.show(null)

    @Test fun aChatLeavingAfterTheNextOneOpenedKeepsTheNextOne() {
        ForegroundThread.show(a)
        // Chat B enters before chat A's exit animation ends.
        ForegroundThread.show(b)
        ForegroundThread.hide(a)
        assertEquals(AlertThread("env-1", "t-b"), ForegroundThread.thread)
        ForegroundThread.hide(b)
        assertNull(ForegroundThread.thread)
    }

    @Test fun hidingNothingChangesNothing() {
        ForegroundThread.show(a)
        ForegroundThread.hide(null)
        assertEquals(AlertThread("env-1", "t-a"), ForegroundThread.thread)
    }
}
