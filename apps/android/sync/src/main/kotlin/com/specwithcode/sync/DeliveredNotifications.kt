package com.specwithcode.sync

import java.time.Instant

/**
 * One notification in the shade, with the thread its push named, if any. [id] is whatever the
 * app needs to cancel it (for example the tag and id joined); [postedAtMillis] is its post time
 * on the same clock as the `judgedAtMillis` given to [DeliveredNotifications.reconcile].
 */
data class DeliveredNotice(val id: String, val thread: ThreadRef?, val postedAtMillis: Long)

/**
 * Keeps the shade and the launcher badge in step with what needs the person: a thread's
 * notifications go once it is opened, answered or resolved, and the badge is the Needs-you count
 * when every machine is loaded. These are the decisions only; the app posts, cancels and badges.
 */
object DeliveredNotifications {
    /**
     * A notification this recent may belong to a request the thread list has not shown yet (the
     * push and the stream race), so reconcile leaves it.
     */
    const val SETTLE_MILLIS = 30_000L

    private const val TAG_PREFIX = "thread:"

    /** The notification tag for a thread's pushes, so they can be found and cancelled by thread. */
    fun tag(thread: ThreadRef): String = "$TAG_PREFIX${thread.environmentId}/${thread.threadId}"

    /** The thread a [tag] names, or null for another tag. Environment ids hold no slash. */
    fun thread(tag: String?): ThreadRef? {
        if (tag == null || !tag.startsWith(TAG_PREFIX)) return null
        val rest = tag.removePrefix(TAG_PREFIX)
        val slash = rest.indexOf('/')
        if (slash <= 0 || slash == rest.length - 1) return null
        return ThreadRef(rest.substring(0, slash), rest.substring(slash + 1))
    }

    /** The notifications that belong to one of [threads]. */
    fun ids(threads: Set<ThreadRef>, delivered: List<DeliveredNotice>): List<String> =
        delivered.filter { it.thread != null && it.thread in threads }.map { it.id }

    /** What to cancel when [thread] is opened, answered or resolved. */
    fun clear(thread: ThreadRef, delivered: List<DeliveredNotice>): List<String> = ids(setOf(thread), delivered)

    /**
     * What a reconcile pass does. [badge] is null when the badge must be left alone; [again] is
     * true when a notification was too recent to judge, so the pass should run again once
     * [SETTLE_MILLIS] has passed.
     */
    data class Outcome(val remove: List<String>, val badge: Int?, val again: Boolean)

    /**
     * Removes the notifications of threads known not to need the person and, when [badge] is
     * known, sets the badge. Only notifications posted at least [SETTLE_MILLIS] before
     * [judgedAtMillis], the moment the plan read the thread list, are removed. Notifications of
     * threads missing from [notWaiting] (an offline or unloaded machine, a thread not listed)
     * stay. While a notification that recent exists the badge is left alone too: the count may
     * not include its request yet.
     */
    fun reconcile(notWaiting: Set<ThreadRef>, badge: Int?, judgedAtMillis: Long, delivered: List<DeliveredNotice>): Outcome {
        val settled = delivered.filter { judgedAtMillis - it.postedAtMillis >= SETTLE_MILLIS }
        val allSettled = settled.size == delivered.size
        return Outcome(ids(notWaiting, settled), if (allSettled) badge else null, !allSettled)
    }

    /** What to clear and what the badge should read, from the threads the app has loaded. */
    data class Plan(val notWaiting: Set<ThreadRef>, val badge: Int?)

    /**
     * A machine is trusted only once its thread list finished catching up after [since] (when the
     * app last came to the front): until then the list may predate requests that came in while the
     * app was away. A trusted machine's listed threads that do not need the person lose their
     * notifications. The badge is the Needs-you count the Threads list shows, set only when every
     * paired machine is trusted; otherwise the relay's count stays.
     */
    fun plan(machines: List<MachineSummary>, threads: List<ThreadSummary>, unloaded: Set<String>, isLoading: Boolean, since: Instant): Plan {
        val trusted = machines.filter { machine ->
            val caughtUpAt = machine.caughtUpAt
            caughtUpAt != null && caughtUpAt >= since &&
                machine.status.isOnline && !machine.isStale && !machine.isSettling && !machine.isDisconnected && machine.id !in unloaded
        }.map { it.id }.toSet()
        val seen = HashSet<ThreadRef>()
        val listed = threads.filter { it.ref.environmentId in trusted && seen.add(it.ref) }
        // Exactly the rows the Needs you group shows.
        val waiting = listed.filter { it.needsAttention }.map { it.ref }.toSet()
        // A notification is cleared only for a thread whose state is known.
        val notWaiting = listed.filter { !it.isUnknown }.map { it.ref }.toSet() - waiting
        // A machine paused on this phone may still have requests waiting, so its share is unknown.
        val everyMachineLoaded = !isLoading && machines.all { it.id in trusted }
        return Plan(notWaiting, if (everyMachineLoaded) waiting.size else null)
    }

    /** The plan for [state]. */
    fun plan(state: AppState, since: Instant): Plan = plan(
        machines = state.machines,
        threads = state.threadsByProject.values.flatten() + state.recentThreads,
        unloaded = state.unloadedShells,
        isLoading = state.isLoading,
        since = since,
    )
}
