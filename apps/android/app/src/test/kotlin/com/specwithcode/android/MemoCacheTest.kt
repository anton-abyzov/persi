package com.specwithcode.android

import com.specwithcode.android.app.voice.MemoCache
import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A memo video left behind by a camera app the activity never heard back from is swept; one in use is not. */
class MemoCacheTest {
    @Test fun onlyLeftoverMemoFilesAreSwept() {
        val now = 10_000_000L
        assertTrue(MemoCache.stale(now - 120_000, now, 60_000), "a file from an earlier sheet")
        assertFalse(MemoCache.stale(now - 1_000, now, 60_000), "a file being written now")
        assertFalse(MemoCache.stale(0, now, 60_000), "a file whose time cannot be read")
    }
}
