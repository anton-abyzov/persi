package com.specwithcode.sync

import java.time.Duration
import java.time.Instant

/**
 * One status group of a project's thread list. [threads] keeps the list order: pinned first, then
 * the latest activity. [foldedByDefault] comes from the shared group file, so only Resolved starts
 * closed today.
 */
data class ThreadSection(
    val group: CanonicalGroup,
    val heading: String,
    val threads: List<ThreadSummary>,
    val foldedByDefault: Boolean,
)

/** A project's threads in the shared group order, as the desktop's project pane lists them. */
object ProjectThreadSections {
    private val order = compareBy<ThreadSummary> { !it.isPinned }.thenByDescending { it.activityAt }
        .thenBy { it.ref.environmentId }.thenBy { it.ref.threadId }

    /**
     * Non-empty sections in [ThreadStatusGroups.ordered]. Nothing here names a group's position,
     * so a reordered group file reorders every list.
     */
    fun of(threads: List<ThreadSummary>, include: (ThreadSummary) -> Boolean = { true }): List<ThreadSection> {
        val byGroup = threads.filter(include).sortedWith(order).groupBy { it.group }
        return ThreadStatusGroups.ordered.mapNotNull { spec ->
            val rows = byGroup[spec.group]?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            ThreadSection(spec.group, spec.heading, rows, spec.group in ThreadStatusGroups.foldedByDefault)
        }
    }
}

/**
 * The Failed group's age fold: a failure from the last [ThreadStatusGroups.FAILED_FOLD_AFTER_DAYS]
 * days is a row, an older one waits behind one "N older" line so stale failures do not bury new ones.
 */
object FailedFold {
    data class Split(val recent: List<ThreadSummary>, val older: List<ThreadSummary>) {
        val olderLabel: String? get() = if (older.isEmpty()) null else "${older.size} older"
    }

    private val limit: Duration = Duration.ofDays(ThreadStatusGroups.FAILED_FOLD_AFTER_DAYS)

    /**
     * Older only when its failure time is known and more than the limit ago. Exactly the limit
     * still shows, and a failure with no usable time is shown rather than hidden.
     */
    fun isOlder(thread: ThreadSummary, now: Instant): Boolean {
        val failedAt = thread.failedAt ?: return false
        return Duration.between(failedAt, now) > limit
    }

    /** While searching every failure is a row, so a match is never hidden behind the fold. */
    fun split(failed: List<ThreadSummary>, now: Instant, searching: Boolean): Split {
        if (searching) return Split(failed, emptyList())
        val (older, recent) = failed.partition { isOlder(it, now) }
        return Split(recent, older)
    }
}
