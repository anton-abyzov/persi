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

/**
 * What a project's thread list draws, line by line, as the desktop's Threads pane draws
 * `foldOlderFailures` (apps/web/src/components/studio/shell/ThreadsPane.tsx). The screen only
 * renders these lines, so the fold rules are tested here without a device.
 *
 * - Every group's heading counts all its threads, also the ones a fold hides.
 * - Any group can be folded from its heading; [ThreadStatusGroups.foldedByDefault] start folded.
 * - Under Failed, the recent failures are rows and one "N older" line follows them, folded by
 *   default; it opens and closes in place. When every failure is older, the heading still shows
 *   with the total, then the line.
 * - Folding the Failed group hides the line too.
 * - A search (a non-empty query) opens every group and shows every failure as a row, no line.
 */
object ThreadListLayout {
    sealed interface Line {
        /** A group's heading. [total] counts every thread in it; [folded] hides its rows. */
        data class Heading(val group: CanonicalGroup, val heading: String, val total: Int, val folded: Boolean) : Line

        /** A thread. [older] marks a failure shown because the "N older" line is open. */
        data class Row(val group: CanonicalGroup, val thread: ThreadSummary, val older: Boolean = false) : Line

        /** The Failed group's "N older" line; [open] shows the older failures under it. */
        data class OlderFailures(val count: Int, val open: Boolean) : Line {
            val label: String get() = "$count older"
        }
    }

    /** A search looks inside everything only once something is typed; an open, empty field is not a search. */
    fun isSearching(query: String): Boolean = query.isNotBlank()

    /** Folded unless searching: a default-folded group the person did not open, or another group the person closed. */
    fun isFolded(section: ThreadSection, toggled: Set<CanonicalGroup>, searching: Boolean): Boolean =
        !searching && (section.foldedByDefault != (section.group in toggled))

    /**
     * The lines for [sections] (already narrowed by the query). [toggled] are groups whose fold the
     * person flipped from its default; [olderOpen] is the "N older" line's state.
     */
    fun lines(
        sections: List<ThreadSection>,
        now: Instant,
        query: String,
        toggled: Set<CanonicalGroup> = emptySet(),
        olderOpen: Boolean = false,
    ): List<Line> {
        val searching = isSearching(query)
        val lines = mutableListOf<Line>()
        for (section in sections) {
            val folded = isFolded(section, toggled, searching)
            lines += Line.Heading(section.group, section.heading, section.threads.size, folded)
            if (folded) continue
            if (section.group != CanonicalGroup.Failed) {
                section.threads.mapTo(lines) { Line.Row(section.group, it) }
                continue
            }
            val split = FailedFold.split(section.threads, now, searching)
            split.recent.mapTo(lines) { Line.Row(section.group, it) }
            if (split.older.isEmpty()) continue
            lines += Line.OlderFailures(split.older.size, olderOpen)
            if (olderOpen) split.older.mapTo(lines) { Line.Row(section.group, it, older = true) }
        }
        return lines
    }
}
