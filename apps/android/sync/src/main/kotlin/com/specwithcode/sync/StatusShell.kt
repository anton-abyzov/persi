package com.specwithcode.sync

import com.specwithcode.wire.BackgroundTaskKind
import com.specwithcode.wire.CreationSource
import com.specwithcode.wire.ExecutionState
import com.specwithcode.wire.LifecycleObligation
import com.specwithcode.wire.LifecyclePendingGate
import com.specwithcode.wire.LifecycleSummary
import com.specwithcode.wire.LineageRelationship
import com.specwithcode.wire.RuntimeRequestKind
import com.specwithcode.wire.SettledOverride
import com.specwithcode.wire.ThreadPullRequestLink
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireDates
import java.time.Instant

// A thread shell as the desktop's status rules read it (`presentThreadShell` and `shellRuntime`
// in packages/client-runtime/src/state/models.ts), with the one-thread rules built on it. The
// wire carries flat fields; the desktop derives a runtime and a latest run from them, and every
// status rule reads those, so the phone does the same before it classifies anything.

/** The run the thread's runtime reports; [status] is a run status or `idle`. */
internal data class StatusRuntime(
    val status: String,
    val activeRunId: String?,
    val activityStartedAt: Instant?,
    val lastError: String?,
    val lastErrorClass: String?,
    val lastErrorAt: Instant?,
)

internal data class StatusRun(
    val runId: String,
    val status: String,
    val requestedAt: Instant?,
    val startedAt: Instant?,
    val completedAt: Instant?,
)

internal class StatusShell(val raw: ThreadShell, val environmentId: String) {
    val id: String get() = raw.id
    val projectId: String get() = raw.projectId
    val title: String get() = raw.title
    val parentThreadId: String? get() = raw.lineage.parentThreadId
    val isSubagentLineage: Boolean get() = raw.lineage.relationshipToParent == LineageRelationship.Subagent
    val isAdvisor: Boolean get() = raw.purpose == "advisor"
    val archived: Boolean get() = raw.archivedAt != null
    val deleted: Boolean get() = raw.deletedAt != null

    /** Only an explicit Resolve counts; a settled time alone does not (the desktop's `settledOverride === "settled"`). */
    val settled: Boolean get() = raw.settledOverride == SettledOverride.Settled
    val held: Int get() = raw.heldQueuedCount ?: 0
    val blocker: String? get() = raw.reportedBlocker

    val latestRun: StatusRun? = raw.latestRunId?.let { runId ->
        val status = raw.status.rawValue
        val sent = raw.sentLatestRunCompletedAt
        StatusRun(
            runId = runId,
            status = if (status == "idle") "completed" else status,
            requestedAt = raw.latestRunRequestedAt,
            startedAt = raw.latestRunStartedAt,
            // An older server leaves the key out: an ended run then ended at the last update.
            completedAt = if (sent == null) {
                if (status == "idle" || status in TERMINAL_RUN) raw.updatedAt else null
            } else {
                sent.value
            },
        )
    }

    val runtime: StatusRuntime? = run {
        // Background work that wakes the agent parks the runtime at idle, unless the run failed.
        val parkAtIdle = raw.pendingBackgroundTasks.any { holdsCompletion(it.kind) } && raw.status.rawValue != "failed"
        if (raw.latestRunId == null && raw.activeProviderThreadId == null && !parkAtIdle && raw.activityRunStatus == null) {
            null
        } else {
            StatusRuntime(
                status = if (parkAtIdle) "idle" else (raw.activityRunStatus?.rawValue ?: raw.status.rawValue),
                activeRunId = raw.activeRunId,
                activityStartedAt = raw.activityRunStartedAt,
                lastError = raw.lastError,
                lastErrorClass = raw.lastErrorClass?.rawValue,
                lastErrorAt = if (raw.lastError == null || raw.latestRunCompletedAt == null) null else raw.latestRunCompletedAt,
            )
        }
    }

    /** The thread's pull requests; an older server's single linked pull request reads as one link with no snapshot or watch. */
    val pullRequests: List<ThreadPullRequestLink> = raw.pullRequests
        ?: raw.linkedPullRequest?.let { listOf(ThreadPullRequestLink(number = it.number, url = it.url, repository = it.repository, source = "manual")) }
        ?: emptyList()

    val runtimeActive: Boolean get() = runtimeIsActive(runtime)
    val runtimeFailed: Boolean get() = runtime?.status == "failed"

    companion object {
        val TERMINAL_RUN = setOf("completed", "interrupted", "failed", "cancelled", "rolled_back")
        private val ACTIVE_RUNTIME = setOf("preparing", "queued", "starting", "running", "waiting")

        fun runtimeIsActive(runtime: StatusRuntime?): Boolean = runtime != null && runtime.status in ACTIVE_RUNTIME

        /** Commands may run for hours after the agent is done; subagents, monitors and workflows wake it (`backgroundWorkHoldsCompletion`). */
        fun holdsCompletion(kind: BackgroundTaskKind): Boolean = kind == BackgroundTaskKind.Subagent ||
            kind == BackgroundTaskKind.Monitor || kind == BackgroundTaskKind.Workflow || kind == BackgroundTaskKind.BackgroundTask
    }
}

/** Parses a date as JavaScript's `Date.parse` would for the ISO strings the server sends; null for anything else. */
internal fun parseMillis(text: String?): Long? = text?.let(WireDates::parse)?.toEpochMilli()

internal fun Instant?.millis(): Long? = this?.toEpochMilli()

/** What a pending request asks of the person, from the desktop's request-kind table; null when the app answers it. */
internal enum class AwaitingPerson { Approval, Answer, SignIn }

internal object StatusRules {
    const val COORDINATOR_PREFIX = "project-coordinator:"
    private val TERMINAL_SUBAGENT = setOf("completed", "failed", "cancelled", "interrupted")
    private val WORK_ACTIVE = setOf("pending", "running", "waiting")
    private const val RUN_STALL_IDLE_MS = 10 * 60_000L
    private const val RUN_STALL_WAITING_IDLE_MS = 2 * 60 * 60_000L
    private const val LABEL_MAX = 60

    fun isWorkActive(status: String): Boolean = status in WORK_ACTIVE

    /** `threadAwaitingPerson`: the open request's kind decides; with none, nothing is asked. */
    fun awaitingPerson(thread: StatusShell): AwaitingPerson? = when (thread.raw.pendingRuntimeRequest?.kind) {
        null -> null
        RuntimeRequestKind.Command, RuntimeRequestKind.FileRead, RuntimeRequestKind.FileChange,
        RuntimeRequestKind.Permission, RuntimeRequestKind.McpElicitation -> AwaitingPerson.Approval
        RuntimeRequestKind.UserInput -> AwaitingPerson.Answer
        RuntimeRequestKind.AuthRefresh -> AwaitingPerson.SignIn
        else -> null
    }

    /** True when a running turn has gone quiet for longer than its work explains (`threadRunHealth` reading stalled). */
    fun runStalled(thread: StatusShell, nowMs: Long): Boolean {
        val status = thread.runtime?.status
        if (status != "running" && status != "waiting") return false
        val lastActivityMs = thread.raw.activeRunActivityAt.millis() ?: thread.raw.updatedAt.toEpochMilli()
        val idleMs = maxOf(0, nowMs - lastActivityMs)
        // A turn blocked on the person waits on them however long it stays quiet.
        if (awaitingPerson(thread) != null) return false
        val sent = thread.raw.sentActiveWork
        val work = sent?.value
        if (work == null) {
            // A server older than activeWork cannot say what is in flight; quiet then means as little as a long command.
            val limit = if (sent == null) RUN_STALL_WAITING_IDLE_MS else RUN_STALL_IDLE_MS
            return idleMs >= limit
        }
        // Waiting on another thread is that thread's progress, not this one stalling.
        return work.waitThreadId == null && idleMs >= RUN_STALL_WAITING_IDLE_MS
    }

    /** `threadLostWork`: background work the latest run lost to a restart, with no run since. */
    fun lostWork(thread: StatusShell): String? {
        if (thread.runtimeActive) return null
        val first = thread.raw.lostBackgroundWork.firstOrNull { it.trim().isNotEmpty() }?.trim() ?: return null
        return if (first.length > LABEL_MAX) first.take(LABEL_MAX - 1).trimEnd() + "…" else first
    }

    /** `isThreadPaused`: a paused goal, or a snooze that has not ended. */
    fun isPaused(thread: StatusShell, nowMs: Long): Boolean {
        if (thread.raw.goal?.status == "paused") return true
        val until = thread.raw.snoozedUntil ?: return false
        return until.toEpochMilli() > nowMs
    }

    /** `isThreadStopped`: the latest run was stopped or interrupted and nothing runs now. */
    fun isStopped(thread: StatusShell): Boolean {
        if (thread.runtimeActive) return false
        if (thread.runtimeFailed) return false
        val status = thread.latestRun?.status ?: thread.runtime?.status
        return status == "cancelled" || status == "interrupted"
    }

    /** `isThreadHeldIdle`: a held queue on a thread not running its own turn. */
    fun isHeldIdle(thread: StatusShell): Boolean {
        if (thread.held <= 0) return false
        return !(thread.runtimeActive && thread.runtime?.status != "waiting")
    }

    /** `activeWatchedPullRequests`: watches on open pull requests of an open, live thread. */
    fun activeWatchedPullRequests(thread: StatusShell): List<ThreadPullRequestLink> {
        if (thread.archived || thread.deleted || thread.settled || thread.runtimeFailed || isStopped(thread) || isHeldIdle(thread)) return emptyList()
        return thread.pullRequests.filter { it.watch != null && (it.snapshot == null || it.snapshot?.state == "open") }
    }

    /** `threadWaitTargetId`: the peer thread an active run explicitly waits on. */
    fun waitTargetId(thread: StatusShell): String? {
        if (!thread.runtimeActive) return null
        return thread.raw.activeWork?.waitThreadId?.trim()?.takeIf { it.isNotEmpty() }
    }

    /** `isThreadWaitingOnPeerTool`: an active run blocked inside a wait on another thread. */
    fun isWaitingOnPeerTool(thread: StatusShell): Boolean {
        if (!thread.runtimeActive) return false
        val work = thread.raw.activeWork ?: return false
        if (work.kind == "thread") return true
        return !work.waitThreadId?.trim().isNullOrEmpty()
    }

    /**
     * `subagentExecutionStatus` with no parent record: whether a thread's work runs, from its own
     * native record and shell. A child on a machine that does not answer is unknown.
     */
    fun subagentExecutionStatus(thread: StatusShell, parent: StatusShell? = null, unreachable: Set<String> = emptySet()): String {
        val record = thread.raw.nativeSubagentStatus
        val ended = thread.raw.nativeSubagentCompletedAt.millis()
        val started = (thread.runtime?.activityStartedAt ?: thread.latestRun?.startedAt).millis()
        val resumedAfterReceipt = ended != null && started != null && started > ended
        if (record != null && record in TERMINAL_SUBAGENT && !resumedAfterReceipt) return record
        val machine = thread.raw.executionMachineId ?: thread.environmentId
        if (thread.raw.executionState == ExecutionState.Unknown || thread.environmentId in unreachable || machine in unreachable) return "unknown"
        if (thread.runtimeActive && !nativeChildOutlivedParent(thread, parent)) {
            val status = thread.runtime?.status
            if (status == "waiting") return "waiting"
            if (status == "queued" || status == "preparing" || status == "starting") return "pending"
            return if (record != null && isWorkActive(record)) record else "running"
        }
        val run = thread.latestRun?.status
        if (run == "failed" || run == "cancelled" || run == "interrupted") return run
        if (run != null && run in StatusShell.TERMINAL_RUN) return "completed"
        if (record == "running" || record == "waiting") return "interrupted"
        return record ?: "completed"
    }

    /** A provider-native child works only inside its parent's live turn or as one of its pending background subagents. */
    private fun nativeChildOutlivedParent(thread: StatusShell, parent: StatusShell?): Boolean {
        if (parent == null) return false
        if (thread.latestRun != null || thread.raw.creationSource != CreationSource.Provider) return false
        if (parent.runtimeActive) return false
        return parent.raw.pendingBackgroundTasks.none { task ->
            task.kind == BackgroundTaskKind.Subagent && (task.childThreadId ?: thread.id) == thread.id
        }
    }

    fun isTerminalSubagent(thread: StatusShell): Boolean = thread.isSubagentLineage && subagentExecutionStatus(thread) in TERMINAL_SUBAGENT
}

/** The receipt's verdict (`LifecycleSummaryEvaluation` in threadLifecycleStatus.ts). */
internal sealed interface LifecycleVerdict {
    data class Obligation(
        val kind: Kind,
        val obligation: LifecycleObligation,
        val obligations: List<LifecycleObligation>,
        val count: Int,
    ) : LifecycleVerdict {
        enum class Kind { NeedsYou, Stopped, Unknown, Waiting }
    }

    data class WaitingGate(val gate: LifecyclePendingGate, val count: Int, val reportedBy: String) : LifecycleVerdict
    data class Expired(val summary: LifecycleSummary) : LifecycleVerdict
    data class Superseded(val summary: LifecycleSummary) : LifecycleVerdict
    data class ScopedReady(val summary: LifecycleSummary) : LifecycleVerdict
    data class VerifiedUnsettled(val summary: LifecycleSummary) : LifecycleVerdict
}

internal object Lifecycle {
    /** `evaluateLifecycleSummary`: the persisted receipt read against the latest run and the clock. */
    fun evaluate(thread: StatusShell, nowMs: Long): LifecycleVerdict? {
        val summary = thread.raw.lifecycleSummary ?: return null
        val latest = thread.latestRun
        val latestCompleted = latest != null && latest.status == "completed"
        val expectedRevision = summary.threadLifecycleRevision ?: latest?.runId
        val matchesCurrentRun = latestCompleted && summary.runId == latest!!.runId && summary.acceptanceRevision == expectedRevision
        val requested = parseMillis(summary.requestedAt)
        val recorded = parseMillis(summary.recordedAt)
        val validUntil = parseMillis(summary.validUntil)
        val hasCurrentWindow = requested != null && recorded != null && validUntil != null &&
            recorded >= requested && recorded <= nowMs && validUntil > nowMs && validUntil > recorded
        val isCurrentReceipt = matchesCurrentRun && hasCurrentWindow

        // Unresolved goal work stays visible across turns; a current receipt's own obligations join it.
        val goal = summary.goalObligations
        val receipt = if (isCurrentReceipt) summary.obligations else emptyList()
        if (goal.isNotEmpty() || receipt.isNotEmpty()) {
            val prioritized = receipt + goal
            val all = goal + receipt
            val total = summary.goalObligationCount + (if (isCurrentReceipt) summary.obligationCount else 0)
            prioritized.firstOrNull { it.kind == "stopped" }?.let {
                return LifecycleVerdict.Obligation(LifecycleVerdict.Obligation.Kind.Stopped, it, all, total)
            }
            // Only current evidence promotes an obligation into Needs you.
            if (isCurrentReceipt) {
                prioritized.firstOrNull { it.needsUserOutput }?.let {
                    return LifecycleVerdict.Obligation(LifecycleVerdict.Obligation.Kind.NeedsYou, it, all, total)
                }
            }
            prioritized.firstOrNull { it.kind == "unknown" }?.let {
                return LifecycleVerdict.Obligation(LifecycleVerdict.Obligation.Kind.Unknown, it, all, total)
            }
            val primary = goal.firstOrNull() ?: receipt.first()
            return LifecycleVerdict.Obligation(LifecycleVerdict.Obligation.Kind.Waiting, primary, all, total)
        }
        if (!latestCompleted) return null
        if (!matchesCurrentRun) return LifecycleVerdict.Superseded(summary)
        if (!hasCurrentWindow) return LifecycleVerdict.Expired(summary)
        if (summary.pendingGates.isNotEmpty()) return LifecycleVerdict.WaitingGate(summary.pendingGates.first(), summary.pendingGates.size, summary.reportedBy)
        if (summary.scopedDeploymentExempt == true) return LifecycleVerdict.ScopedReady(summary)
        return LifecycleVerdict.VerifiedUnsettled(summary)
    }

    private val threadRef = Regex("\\b(?:mcp|thread|project-coordinator):[A-Za-z0-9._:-]+")
    private val trailing = Regex("[.,;:)]+$")

    /** `extractLifecycleThreadRefs`: thread ids named in an obligation's owner or next event. */
    fun threadRefs(text: String?): List<String> {
        if (text.isNullOrEmpty()) return emptyList()
        val unique = mutableListOf<String>()
        for (match in threadRef.findAll(text)) {
            val cleaned = match.value.replace(trailing, "")
            if (cleaned.isNotEmpty() && cleaned !in unique) unique += cleaned
        }
        return unique
    }
}
