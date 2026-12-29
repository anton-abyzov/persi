package com.specwithcode.sync

import com.specwithcode.wire.ThreadShell
import java.time.Instant

/**
 * The desktop's canonical thread classifier (`classifyCanonicalThreadStatus` in
 * packages/client-runtime/src/state/threadStatusEngine.ts), fed the way the desktop's Threads
 * pane feeds it (`expectedFor` in apps/web/src/studio/threadStatusCases.ts): project attention
 * over all of the machine's shells, each listed thread's delegation, and its dependency graph.
 * packages/shared/src/threadStatusCases/ holds the desktop's answers; ThreadStatusCasesTest
 * runs them here.
 */
object ThreadStatusEngine {
    /** A project on the machine and the coordinator its settings name, if any. */
    data class Project(val id: String, val coordinatorThreadId: String?)

    /** A listed thread's canonical state and, under Failed, when it failed (null when nothing dates it). */
    data class Classified(val state: CanonicalState, val failedAt: Instant?)

    /**
     * The canonical state of each of [listed] (thread ids), read from every shell [shells] holds
     * for the machine [environmentId]. [online] false means the machine does not answer: its
     * threads read Unknown unless resolved. [now] is the clock snoozes, receipts and stalls are
     * judged by.
     */
    fun classify(
        shells: List<ThreadShell>,
        environmentId: String,
        online: Boolean,
        projects: List<Project>,
        listed: Collection<String>,
        now: Instant,
    ): Map<String, CanonicalState> = classifyRows(shells, environmentId, online, projects, listed, now).mapValues { it.value.state }

    /** [classify], with the failure time the Failed group's age fold reads ([FailureTime]). */
    fun classifyRows(
        shells: List<ThreadShell>,
        environmentId: String,
        online: Boolean,
        projects: List<Project>,
        listed: Collection<String>,
        now: Instant,
    ): Map<String, Classified> {
        val nowMs = now.toEpochMilli()
        val all = shells.map { StatusShell(it, environmentId) }
        val coordinatorIds = projects.mapNotNull { it.coordinatorThreadId }.toSet()
        val unreachable = if (online) emptySet() else setOf(environmentId)
        val index = StatusIndex(all, coordinatorIds, unreachable)
        val roots = attentionRoots(all, projects, coordinatorIds)
        StatusAttention.aggregate(all, roots, live = online)
        val failureTime = FailureTime(all)
        val wanted = listed.toSet()
        val result = LinkedHashMap<String, Classified>()
        for (thread in all) {
            if (thread.id !in wanted || result.containsKey(thread.id)) continue
            val delegation = StatusDelegation.of(thread, index, nowMs)
            val state = state(
                thread = thread,
                hostOffline = !online,
                root = roots[thread.id],
                delegation = delegation,
                hasActiveDependencies = StatusDependencyGraph.hasActive(thread, index, nowMs),
                nowMs = nowMs,
            )
            val failedAt = if (state.group == CanonicalGroup.Failed) failureTime.of(thread, delegation.stalledIds) else null
            result[thread.id] = Classified(state, failedAt)
        }
        return result
    }

    /**
     * The earliest time after [now] at which a thread among [shells] may change state with no
     * new shell, or null when none will: a snooze ends ([StatusRules.isPaused]), a receipt's
     * window opens or closes ([Lifecycle.evaluate]), or a running turn could go quiet long
     * enough to stall ([StatusRules.runStalled]). Every comparison the classifier makes with
     * its clock is one of these.
     */
    fun nextChange(shells: List<ThreadShell>, now: Instant): Instant? {
        val nowMs = now.toEpochMilli()
        var next: Long? = null
        fun consider(ms: Long?) {
            if (ms == null || ms <= nowMs) return
            next = minOf(next ?: ms, ms)
        }
        for (shell in shells) {
            consider(shell.snoozedUntil?.toEpochMilli())
            shell.lifecycleSummary?.let {
                consider(parseMillis(it.validUntil))
                consider(parseMillis(it.recordedAt))
            }
            val status = StatusShell(shell, "").runtime?.status
            if (status == "running" || status == "waiting") {
                val last = (shell.activeRunActivityAt ?: shell.updatedAt).toEpochMilli()
                consider(last + StatusRules.RUN_STALL_IDLE_MS)
                consider(last + StatusRules.RUN_STALL_WAITING_IDLE_MS)
            }
        }
        return next?.let(Instant::ofEpochMilli)
    }

    /**
     * `projectAttentionRoots` with user chats included: each project's current coordinator and
     * every thread that is not another thread's subagent. The desktop pane lists only
     * agent-owned threads and roots only those; the phone also lists the person's own chats,
     * so they are roots too and a subagent's ask reaches them.
     */
    private fun attentionRoots(all: List<StatusShell>, projects: List<Project>, coordinatorIds: Set<String>): Map<String, StatusAttention.Root> {
        val byProject = projects.associateBy { it.id }
        val roots = LinkedHashMap<String, StatusAttention.Root>()
        for (thread in all) {
            val project = byProject[thread.projectId] ?: continue
            if (thread.archived || thread.deleted) continue
            val coordinator = project.coordinatorThreadId
            val role = coordinatorRole(thread.id, project)
            val isRoot = if (role != null) role == CoordinatorRole.Current else !StatusIndex.isNestedSubagent(thread, setOfNotNull(coordinator))
            if (isRoot && !roots.containsKey(thread.id)) roots[thread.id] = StatusAttention.Root(thread, coordinator)
        }
        return roots
    }

    private enum class CoordinatorRole { Current, Previous }

    /** `projectCoordinatorRole`: the coordinator the settings name (or the host's default id), or an earlier one. */
    private fun coordinatorRole(threadId: String, project: Project): CoordinatorRole? {
        val current = project.coordinatorThreadId ?: "${StatusRules.COORDINATOR_PREFIX}${project.id}"
        return when {
            threadId == current -> CoordinatorRole.Current
            threadId.startsWith(StatusRules.COORDINATOR_PREFIX) -> CoordinatorRole.Previous
            else -> null
        }
    }

    /**
     * `classifyCanonicalThreadStatus`, in its order:
     * archived, unreachable machine, asks the person, resolved, failed run, held queue, own turn,
     * Stop, delivery record verdicts, live or recorded waits, stalled children or lost work, snooze,
     * never run, finished. An expired or superseded delivery record counts as no record: the
     * thread falls through to its real state and is never marked ready to resolve by it.
     */
    internal fun state(
        thread: StatusShell,
        hostOffline: Boolean,
        root: StatusAttention.Root?,
        delegation: Delegation,
        hasActiveDependencies: Boolean,
        nowMs: Long,
    ): CanonicalState {
        if (thread.archived) return CanonicalState.Resolved
        if (hostOffline) return if (thread.settled) CanonicalState.Resolved else CanonicalState.Unknown

        // The pane classifies with no lead and no coordinator id; lifted asks come through the root.
        val question = StatusAttention.questionWait(thread, null, null)
        val ownNeedsYou = StatusAttention.observe(thread, question != null, null).hasActions
        if (ownNeedsYou || root?.asks == true) return CanonicalState.NeedsYou

        if (thread.settled) return CanonicalState.Resolved
        if (thread.runtimeFailed) return CanonicalState.Failed
        if (StatusRules.isHeldIdle(thread)) return CanonicalState.Stopped

        val runtimeStatus = thread.runtime?.status
        val waitingOnPeerTool = StatusRules.isWaitingOnPeerTool(thread)
        val isWaitingStep = runtimeStatus == "waiting" || waitingOnPeerTool
        val isOwnActiveRun = thread.runtimeActive && !isWaitingStep
        val stopped = StatusRules.isStopped(thread)
        val depWait = if (stopped) StatusAttention.backgroundWait(thread) else StatusAttention.dependencyWait(thread)
        val prWatches = StatusRules.activeWatchedPullRequests(thread)
        val childWorking = delegation.working
        val attentionWait = !stopped && (root?.waits?.isNotEmpty() == true)
        val liveWaiting = isWaitingStep || childWorking > 0 || depWait != null || attentionWait || prWatches.isNotEmpty() || hasActiveDependencies

        if (isOwnActiveRun) return CanonicalState.Working
        // Stop is kept unless live child or background work still runs.
        if (stopped && childWorking == 0 && depWait == null) return CanonicalState.Stopped

        val lifecycle = if (stopped) null else Lifecycle.evaluate(thread, nowMs)
        when (lifecycle) {
            is LifecycleVerdict.Obligation -> when (lifecycle.kind) {
                LifecycleVerdict.Obligation.Kind.Stopped -> return CanonicalState.Stopped
                LifecycleVerdict.Obligation.Kind.NeedsYou -> return CanonicalState.NeedsYou
                LifecycleVerdict.Obligation.Kind.Unknown -> return CanonicalState.Unknown
                LifecycleVerdict.Obligation.Kind.Waiting -> Unit
            }
            else -> Unit
        }
        val hasRecordedWait = (lifecycle is LifecycleVerdict.Obligation && lifecycle.kind == LifecycleVerdict.Obligation.Kind.Waiting) ||
            lifecycle is LifecycleVerdict.WaitingGate
        if (liveWaiting || hasRecordedWait) return CanonicalState.Waiting

        if (delegation.stalled > 0 || StatusRules.lostWork(thread) != null) return CanonicalState.Failed
        if (StatusRules.isPaused(thread, nowMs)) return CanonicalState.Paused
        if (thread.latestRun == null) return CanonicalState.Planned
        return CanonicalState.Finished
    }
}
