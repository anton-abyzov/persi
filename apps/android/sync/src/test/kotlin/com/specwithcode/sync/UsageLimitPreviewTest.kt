package com.specwithcode.sync

import com.specwithcode.wire.ProviderFailureClass
import com.specwithcode.wire.ThreadStatus
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A thread row's preview after a usage limit stopped its turn, as the iPhone's
 * `ShellSummaries.preview` reads a failed thread: a reply needed first, then the thread's error
 * line, and "Usage limit reached" only when that line is empty (ShellSummariesTests,
 * `usageStopsRespectTheExecutingMachineParentAndResolution`).
 */
class UsageLimitPreviewTest {
    private fun stopped(error: String?) = TestData.thread().copy(
        status = ThreadStatus.Failed,
        lastErrorClass = ProviderFailureClass("usage_limit"),
        lastError = error,
    )

    @Test fun theErrorLineComesBeforeTheGenericWords() {
        assertEquals("You've hit your limit, resets 9am", ShellSummaries.preview(stopped("You've hit your limit,\nresets 9am"), CanonicalState.NeedsYou))
        assertEquals("You've hit your limit, resets 9am", ShellSummaries.preview(stopped("You've hit your limit,\nresets 9am"), CanonicalState.Failed))
    }

    @Test fun anEmptyErrorLineSaysUsageLimitReached() {
        assertEquals("Usage limit reached", ShellSummaries.preview(stopped("   "), CanonicalState.NeedsYou))
        assertEquals("Usage limit reached", ShellSummaries.preview(stopped(null), CanonicalState.NeedsYou))
        assertEquals("Usage limit reached", ShellSummaries.preview(stopped(null), CanonicalState.Failed))
    }
}
