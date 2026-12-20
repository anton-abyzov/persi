package com.specwithcode.sync

import java.time.Instant

/**
 * When a thread under Failed failed, as the desktop's fold of old failures dates it:
 * `failureTimeMs` and `failureTimeResolver` in apps/web/src/studio/failedThreadFold.ts, ported
 * step for step. Built once per machine from every shell it holds, like the desktop's resolver
 * for one render. threadStatus.cases.json carries the desktop's answer as `failedAt`.
 */
internal class FailureTime(private val shells: List<StatusShell>) {
    /** Every shell by id, deleted ones too, as the desktop's `byKey` holds them. One machine, so the id alone is the key. */
    private val byId: Map<String, StatusShell> by lazy { shells.associateBy { it.id } }

    /** Live subagents by their parent's id: a fork, or a thread put away, dates nothing. */
    private val childrenOf: Map<String, List<StatusShell>> by lazy {
        shells.filter { it.parentThreadId != null && it.isSubagentLineage && !putAway(it) }.groupBy { it.parentThreadId!! }
    }

    /**
     * When [thread] failed. A lead listed for a stall ([stalledIds], its stalled direct children)
     * whose own run did not fail is dated by the latest activity anywhere under those children.
     * Null when a stalled child is not among the shells: such a failure is shown, never folded on a guess.
     */
    fun of(thread: StatusShell, stalledIds: List<String>): Instant? {
        if (stalledIds.isEmpty() || thread.runtimeFailed) return failureTime(thread)
        val subtree = mutableListOf<StatusShell>()
        val seen = mutableSetOf(thread.id)
        fun collect(shell: StatusShell, depth: Int) {
            if (shell.id in seen || depth > MAX_DEPTH) return
            seen += shell.id
            subtree += shell
            for (child in childrenOf[shell.id].orEmpty()) collect(child, depth + 1)
        }
        for (id in stalledIds) {
            val child = byId[id] ?: return null
            collect(child, 1)
        }
        return failureTime(thread, subtree)
    }

    companion object {
        /** Subagents rarely nest deeply; the cap only stops a malformed cycle. */
        private const val MAX_DEPTH = 16

        private fun putAway(shell: StatusShell) = shell.archived || shell.deleted || shell.settled

        /** The time a row sorts by: created, its latest run asked for, or the person's latest message. */
        fun activityAt(thread: StatusShell): Instant =
            listOfNotNull(thread.raw.createdAt, thread.latestRun?.requestedAt, thread.raw.latestUserMessageAt).max()

        /** When a stalled child last did anything: its run's last event, else when its run ended, else its last update. */
        private fun stallTime(child: StatusShell): Instant =
            child.raw.activeRunActivityAt ?: child.latestRun?.completedAt ?: child.raw.updatedAt

        /**
         * `failureTimeMs`: the failed run's end, or the stalled children's latest activity, never
         * earlier than the row's activity time, so a thread someone just wrote to does not read as old.
         */
        fun failureTime(thread: StatusShell, stalledChildren: List<StatusShell> = emptyList()): Instant {
            val children = if (thread.runtimeFailed) emptyList() else stalledChildren.map(::stallTime)
            return (listOfNotNull(thread.latestRun?.completedAt) + children + activityAt(thread)).max()
        }
    }
}
