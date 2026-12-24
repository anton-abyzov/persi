package com.specwithcode.sync

import com.specwithcode.wire.BackgroundTaskKind
import com.specwithcode.wire.ExecutionState
import com.specwithcode.wire.PendingRuntimeRequestSummary
import com.specwithcode.wire.RuntimeRequestKind

// What asks the person and what a quiet thread waits on, from the desktop's
// packages/client-runtime/src/state/projectAttention.ts and packages/shared/src/projectAttention.ts.
// One rule set for a thread's own row and for the asks its subagents lift to it.

internal object StatusAttention {
    const val SUBAGENT_QUESTION_WAIT = "Waiting for subagents"
    private const val REOPENED_REQUEST_PREFIX = "update-reopen"
    private const val REOPEN_PREFIX = "update-reopen:"
    private val personOnlyCardPrefixes = listOf("project-action:", "gmail-send:", "slack-send:", "payment:", "cloud-delete:", "project-route:")

    /**
     * `reportsToParentAgent`: a thread whose report an agent reads, not the person: an advisor,
     * a provider's own subagent, or a delegated child of anything but the project's coordinator.
     */
    fun reportsToParentAgent(thread: StatusShell, coordinatorThreadId: String? = null): Boolean {
        if (thread.isAdvisor) return true
        if (!thread.isSubagentLineage) return false
        if (thread.raw.creationSource == com.specwithcode.wire.CreationSource.Provider) return true
        val parent = thread.parentThreadId ?: return false
        return !parent.startsWith(StatusRules.COORDINATOR_PREFIX) && (coordinatorThreadId == null || parent != coordinatorThreadId)
    }

    private fun opensBlocker(blocker: String?): Boolean =
        !blocker.isNullOrEmpty() && !NoBlocker.isNoBlockerText(blocker) && ThreadAttention.reportWaitReason(blocker) == null

    /** `threadBackgroundWait`: live background work on a thread whose own turn has ended, unless something outranks it. */
    fun backgroundWait(thread: StatusShell): String? {
        val tasks = thread.raw.pendingBackgroundTasks
        if (tasks.isEmpty() || thread.archived || thread.deleted || thread.settled || thread.runtimeActive || thread.runtimeFailed ||
            thread.held > 0 || thread.raw.hasActionableProposedPlan ||
            (!thread.blocker?.trim().isNullOrEmpty() && !NoBlocker.isNoBlockerText(thread.blocker!!) && !reportsToParentAgent(thread) &&
                ThreadAttention.reportWaitReason(thread.blocker!!) == null)
        ) {
            return null
        }
        if (tasks.all { it.kind == BackgroundTaskKind.Command }) return "Background command running"
        return if (tasks.all { it.kind == BackgroundTaskKind.Subagent }) "Waiting for subagents" else "Waiting for background work"
    }

    /** `threadDependencyWait`: what a thread waits on other than the person. A failed run waits on nothing. */
    fun dependencyWait(thread: StatusShell): String? {
        if (thread.archived || thread.deleted || thread.settled) return null
        if (thread.runtimeFailed) return null
        backgroundWait(thread)?.let { return it }
        if (StatusRules.isTerminalSubagent(thread)) return null
        if (thread.runtime?.status == "waiting") {
            val work = thread.raw.activeWork
            return if (!work?.waitThreadId.isNullOrEmpty()) {
                "Waiting for subagents"
            } else {
                ThreadAttention.reportWaitReason(work?.label ?: "") ?: "Waiting for background work"
            }
        }
        if (thread.runtimeActive || reportsToParentAgent(thread)) return null
        if (opensBlocker(thread.blocker)) return null
        return thread.raw.reportedWait ?: ThreadAttention.reportWaitReason(thread.blocker ?: "")
    }

    private fun baseCardId(id: String): String {
        var base = id
        while (base.startsWith(REOPEN_PREFIX)) base = base.removePrefix(REOPEN_PREFIX)
        return base
    }

    /** `isPersonOnlyPendingUserInput`: a secret request or a card only a person may accept (payment, send, delete, route). */
    private fun isPersonOnly(pending: PendingRuntimeRequestSummary): Boolean {
        if (pending.unreadablePage == true) return false
        val base = baseCardId(pending.id)
        return pending.secretRequest == true || base.startsWith("turn-item:secret-request:") || personOnlyCardPrefixes.any { base.startsWith(it) }
    }

    /** `isLeadHandledPendingRequest`: an ordinary question on a nested subagent is its lead's to settle. */
    fun isLeadHandled(pending: PendingRuntimeRequestSummary?): Boolean =
        pending != null && pending.kind == RuntimeRequestKind.UserInput && !isPersonOnly(pending)

    enum class QuestionWait { Lead, Settled }

    /** `subagentQuestionWait`: who an open question on a worker's own subagent waits on; null when the person must answer. */
    fun questionWait(asker: StatusShell, lead: StatusShell?, coordinatorThreadId: String?): QuestionWait? {
        val pending = asker.raw.pendingRuntimeRequest
        if (pending == null || !isLeadHandled(pending) || !reportsToParentAgent(asker, coordinatorThreadId)) return null
        if (StatusRules.awaitingPerson(asker) != AwaitingPerson.Answer) return null
        val leadAlive = lead != null && !lead.archived && !lead.deleted
        if (pending.unreadablePage == true || asker.isAdvisor) {
            return if (asker.runtimeActive || (leadAlive && lead!!.runtimeActive)) QuestionWait.Lead else QuestionWait.Settled
        }
        if (!leadAlive) return null
        if (coordinatorThreadId != null && lead!!.id == coordinatorThreadId) return null
        if (asker.runtimeActive || lead!!.runtimeActive) return QuestionWait.Lead
        val askerEnded = asker.latestRun?.completedAt.millis()
        val leadRun = lead.latestRun
        val leadStarted = (leadRun?.startedAt ?: leadRun?.requestedAt).millis()
        return if (askerEnded != null && leadStarted != null && leadStarted > askerEnded && leadRun?.status == "completed") QuestionWait.Settled else null
    }

    /** One thing a thread asks the person, with when it was asked when that is known. */
    data class Request(val reason: String, val createdAtMs: Long?)

    /** `AttentionObservation`, reduced to what deciding the person's actions reads. */
    data class Observation(
        val excluded: Boolean,
        val settled: Boolean,
        val settledAtMs: Long?,
        val requests: List<Request>,
    ) {
        /** `classifyProjectActions` is not empty: a fresh request can reopen a resolved conversation, legacy flags cannot. */
        val hasActions: Boolean
            get() = !excluded && requests.any { !settled || (settledAtMs != null && it.createdAtMs != null && it.createdAtMs > settledAtMs) }
    }

    /** `usageLimitStop`: a turn a usage limit stopped, raised only by the machine that runs it and never for a subagent. */
    private fun usageLimitStop(thread: StatusShell, coordinatorThreadId: String?): Request? {
        val runtime = thread.runtime ?: return null
        if (runtime.status != "failed" || runtime.lastErrorClass != "usage_limit") return null
        val execution = thread.raw.executionMachineId
        if (thread.raw.executionState == ExecutionState.Fenced || (execution != null && execution != thread.environmentId)) return null
        if (reportsToParentAgent(thread, coordinatorThreadId)) return null
        return Request("limit", (runtime.lastErrorAt ?: thread.latestRun?.completedAt).millis())
    }

    /** `observeProjectThread`: what one thread asks the person. A held queue is not a request. */
    fun observe(thread: StatusShell, questionGoesToLead: Boolean, coordinatorThreadId: String?): Observation {
        val reportsToAgent = reportsToParentAgent(thread, coordinatorThreadId)
        val pending = thread.raw.pendingRuntimeRequest
        val suppressed = pending != null && reportsToAgent && (pending.unreadablePage == true || (thread.isAdvisor && isLeadHandled(pending)))
        val person = if (pending == null || questionGoesToLead || suppressed) null else StatusRules.awaitingPerson(thread)
        val requests = mutableListOf<Request>()
        if (person != null && pending != null) {
            // Reopening is not a fresh ask; the card keeps the time it was first asked.
            val createdAt = if (pending.id.startsWith(REOPENED_REQUEST_PREFIX)) parseMillis(pending.reopenedFromAskedAt) else pending.createdAt.toEpochMilli()
            requests += Request(person.name, createdAt)
        }
        if (thread.raw.hasActionableProposedPlan && !reportsToAgent) requests += Request("plan", null)
        val blocker = thread.blocker
        if (!blocker?.trim().isNullOrEmpty() && !NoBlocker.isNoBlockerText(blocker!!) && !reportsToAgent &&
            ThreadAttention.reportWaitReason(blocker) == null && !thread.runtimeActive && person == null
        ) {
            requests += Request("message", null)
        }
        val limit = usageLimitStop(thread, coordinatorThreadId)
        if (limit != null && person == null) requests += limit
        return Observation(
            excluded = thread.archived || thread.deleted,
            settled = thread.settled,
            settledAtMs = thread.raw.settledAt.millis(),
            requests = requests,
        )
    }

    /** `inheritRootSettlement`: resolving a conversation settles its subagents' asks made before it. */
    fun inheritRootSettlement(observation: Observation, threadId: String, root: StatusShell): Observation {
        if (root.id == threadId || !root.settled) return observation
        val rootSettledAt = root.raw.settledAt.millis()
        return observation.copy(
            settled = true,
            settledAtMs = if (observation.settled && observation.settledAtMs != null && rootSettledAt != null) {
                maxOf(observation.settledAtMs, rootSettledAt)
            } else {
                rootSettledAt
            },
        )
    }

    /** What a root collects from itself and the subagents folded into it (`AttentionRoot`). */
    class Root(val thread: StatusShell, val coordinatorThreadId: String?) {
        var asks: Boolean = false
        val waits = mutableListOf<String>()
    }

    /**
     * `aggregateProjectAttention` over one machine's shells, for the parts a thread's state reads:
     * whether the root or a subagent under it asks the person, and the waits they report. [roots]
     * are keyed by thread id; [coordinatorOf] names each root's project coordinator.
     */
    fun aggregate(shells: List<StatusShell>, roots: Map<String, Root>, live: Boolean) {
        val unique = HashMap<String, StatusShell?>()
        for (shell in shells) unique[shell.id] = if (unique.containsKey(shell.id)) null else shell
        for (thread in shells) {
            if (thread.archived || thread.deleted) continue
            var current = thread
            var visited: MutableSet<String>? = null
            var root = roots[current.id]
            while (root == null && (current.isSubagentLineage || current.parentThreadId != null || current.raw.forkedFromRunThreadId != null)) {
                val seen = visited ?: mutableSetOf<String>().also { visited = it }
                if (!seen.add(current.id)) break
                val parentId = leadThreadId(current) ?: break
                val parent = unique[parentId] ?: break
                if (parent.archived || parent.deleted) break
                current = parent
                root = roots[current.id]
            }
            if (root == null || (!roots.containsKey(thread.id) && !thread.isSubagentLineage)) continue
            val lead = leadThreadId(thread)?.let { unique[it] }
            val question = questionWait(thread, lead, root.coordinatorThreadId)
            val observation = inheritRootSettlement(observe(thread, question != null, root.coordinatorThreadId), thread.id, root.thread)
            if (!live) continue
            if (observation.hasActions) root.asks = true
            // A root whose own run failed reads as failed, even with a subagent still waiting.
            val wait = if (observation.settled || root.thread.runtimeFailed) {
                null
            } else if (question == QuestionWait.Lead) {
                SUBAGENT_QUESTION_WAIT
            } else {
                dependencyWait(thread)
            }
            if (!wait.isNullOrEmpty() && wait !in root.waits) root.waits += wait
        }
    }

    /** `attentionLeadThreadId`: the thread an attention row's thread reports to. */
    fun leadThreadId(thread: StatusShell): String? = thread.parentThreadId ?: thread.raw.forkedFromRunThreadId
}
