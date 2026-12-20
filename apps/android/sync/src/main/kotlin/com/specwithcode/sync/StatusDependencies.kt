package com.specwithcode.sync

// What a listed thread's children and dependencies are doing: `threadDelegationState` in
// packages/client-runtime/src/state/threadDelegation.ts and `buildThreadDependencyGraph` in
// threadStatusEngine.ts. A thread's state reads only how many children work, how many stalled,
// and whether any dependency node is active, so labels, chains and timelines are left out; the
// walk that decides which nodes exist and their status is kept step for step.

/** A machine's shells, indexed once for every listed thread's questions. */
internal class StatusIndex(shells: List<StatusShell>, val coordinatorIds: Set<String>, val unreachable: Set<String>) {
    /** Shells not deleted, by id. */
    val byId: Map<String, StatusShell> = shells.filter { !it.deleted }.associateBy { it.id }

    /** Nested subagents (not deleted) by their parent's id: the threads shown inside a thread. */
    val children: Map<String, List<StatusShell>> = shells
        .filter { !it.deleted && isNestedSubagent(it, coordinatorIds) }
        .groupBy { it.parentThreadId!! }

    fun childrenOf(id: String): List<StatusShell> = children[id] ?: emptyList()

    companion object {
        /**
         * `isNestedSubagentThread`: some other thread's subagent, never listed as a thread. A
         * coordinator's own worker is a thread; an advisor child stays inside its caller.
         */
        fun isNestedSubagent(thread: StatusShell, coordinatorIds: Set<String>): Boolean {
            val parent = thread.parentThreadId
            if (thread.isAdvisor && parent != null) return true
            if (!thread.isSubagentLineage || parent == null) return false
            return !parent.startsWith(StatusRules.COORDINATOR_PREFIX) && parent !in coordinatorIds
        }
    }
}

/**
 * How many of a thread's direct children work, and which stalled (`ThreadDelegationState`, without
 * names or unread results). The stalled ids date a lead listed under Failed for them ([FailureTime]).
 */
internal data class Delegation(val working: Int, val stalledIds: List<String>) {
    val stalled: Int get() = stalledIds.size

    companion object {
        val NONE = Delegation(0, emptyList())
    }
}

internal object StatusDelegation {
    private const val MAX_DEPTH = 16
    private val RESULT_RUNS = setOf("completed", "failed")

    private enum class Own { Working, Stalled, Person, Unknown, Idle }

    private fun own(thread: StatusShell, parent: StatusShell, index: StatusIndex, nowMs: Long): Own {
        val status = StatusRules.subagentExecutionStatus(thread, parent, index.unreachable)
        if (status == "unknown") return Own.Unknown
        if (thread.runtimeActive && StatusRules.isWorkActive(status)) {
            // A run blocked on the person waits on them, not on its work.
            if (StatusRules.awaitingPerson(thread) != null) return Own.Person
            return if (StatusRules.runStalled(thread, nowMs)) Own.Stalled else Own.Working
        }
        return if (StatusRules.lostWork(thread) != null) Own.Stalled else Own.Idle
    }

    /** Resolved, archived or deleted: the person dealt with it, so it raises nothing. */
    private fun putAway(thread: StatusShell) = thread.archived || thread.deleted || thread.settled

    /** `threadDelegationState` for [parent], counting its direct children that work or stalled. */
    fun of(parent: StatusShell, index: StatusIndex, nowMs: Long): Delegation {
        if (parent.environmentId in index.unreachable) return Delegation.NONE
        val seen = mutableSetOf(parent.id)
        // What the subtree below a thread holds: work at work, or a stall.
        fun below(thread: StatusShell, depth: Int): Pair<Boolean, Boolean> {
            var working = false
            var stalled = false
            if (depth > MAX_DEPTH) return working to stalled
            for (child in index.childrenOf(thread.id)) {
                if (!seen.add(child.id)) continue
                val own = own(child, thread, index, nowMs)
                val (deeperWorking, deeperStalled) = below(child, depth + 1)
                working = working || own == Own.Working || deeperWorking
                stalled = stalled || (own == Own.Stalled && !putAway(child)) || deeperStalled
            }
            return working to stalled
        }
        var working = 0
        val stalled = mutableListOf<String>()
        for (child in index.childrenOf(parent.id)) {
            if (!seen.add(child.id)) continue
            val own = own(child, parent, index, nowMs)
            val (deeperWorking, deeperStalled) = below(child, 1)
            when {
                own == Own.Working || deeperWorking -> working += 1
                putAway(child) || own == Own.Unknown -> Unit
                own == Own.Stalled || deeperStalled -> stalled += child.id
                // A child that finished unread leaves the parent Finished either way, so it is not counted.
                else -> Unit
            }
        }
        return Delegation(working, stalled)
    }
}

internal object StatusDependencyGraph {
    private const val MAX_DEPENDENCY_DEPTH = 8

    private enum class Node { Working, Waiting, NeedsYou, Failed, Stalled, Stopped, Paused, Planned, Completed, Unknown }

    private fun Node.active() = this == Node.Working || this == Node.Waiting || this == Node.NeedsYou

    private data class Pushed(val key: String, val status: Node, val parentKey: String)

    /** `classifyDependencyShellStatus`: a dependency's own status as a node in another thread's chain. */
    private fun nodeStatus(thread: StatusShell, parent: StatusShell?, index: StatusIndex, nowMs: Long, coordinatorThreadId: String? = null): Node {
        if (thread.environmentId in index.unreachable) return Node.Unknown
        if (thread.archived || thread.settled) return Node.Completed
        val sub = StatusRules.subagentExecutionStatus(thread, parent, index.unreachable)
        if (sub == "unknown") return Node.Unknown
        val question = StatusAttention.questionWait(thread, parent, coordinatorThreadId)
        if (StatusRules.awaitingPerson(thread) != null && question != StatusAttention.QuestionWait.Settled) {
            if (question == StatusAttention.QuestionWait.Lead ||
                (!thread.runtimeFailed && !StatusRules.isStopped(thread) && sub != "failed" && sub != "cancelled" && sub != "interrupted")
            ) {
                return Node.NeedsYou
            }
        }
        if (thread.runtimeFailed || sub == "failed") return Node.Failed
        if (StatusRules.isHeldIdle(thread)) return Node.Stopped
        if (thread.runtimeActive && StatusRules.isWorkActive(sub)) {
            if (StatusRules.runStalled(thread, nowMs)) return Node.Stalled
            return if (thread.runtime?.status == "waiting" || StatusRules.isWaitingOnPeerTool(thread)) Node.Waiting else Node.Working
        }
        if (StatusRules.lostWork(thread) != null) return Node.Stalled
        if (StatusRules.isStopped(thread) || thread.held > 0 || sub == "cancelled" || sub == "interrupted") return Node.Stopped
        if (StatusAttention.dependencyWait(thread) != null || StatusRules.activeWatchedPullRequests(thread).isNotEmpty()) return Node.Waiting
        when (val lifecycle = Lifecycle.evaluate(thread, nowMs)) {
            is LifecycleVerdict.Obligation -> return when (lifecycle.kind) {
                LifecycleVerdict.Obligation.Kind.NeedsYou -> Node.NeedsYou
                LifecycleVerdict.Obligation.Kind.Stopped -> Node.Stopped
                LifecycleVerdict.Obligation.Kind.Unknown -> Node.Unknown
                LifecycleVerdict.Obligation.Kind.Waiting -> Node.Waiting
            }
            is LifecycleVerdict.Expired, is LifecycleVerdict.Superseded -> return Node.Unknown
            is LifecycleVerdict.WaitingGate -> return Node.Waiting
            else -> Unit
        }
        if (StatusRules.isPaused(thread, nowMs)) return Node.Paused
        if (thread.latestRun == null && (thread.runtime == null || thread.runtime.status == "idle") && thread.raw.nativeSubagentStatus != "completed") {
            return Node.Planned
        }
        return Node.Completed
    }

    /**
     * Whether [root]'s cycle-safe dependency walk finds any active node (`activeCount > 0` in
     * `buildThreadDependencyGraph`): a subagent, peer thread, background task, pull request
     * watch, recorded obligation or reported wait that still holds it.
     */
    fun hasActive(root: StatusShell, index: StatusIndex, nowMs: Long): Boolean {
        if (root.environmentId in index.unreachable) return false
        val rootKey = root.id
        val nodes = mutableListOf<Pushed>()
        val visited = mutableSetOf(rootKey)

        fun walk(current: StatusShell, parentNodeKey: String, depth: Int) {
            if (depth > MAX_DEPENDENCY_DEPTH) return
            val currentKey = current.id
            val represented = mutableSetOf<String>()

            // 1. An explicit wait on a peer thread.
            StatusRules.waitTargetId(current)?.let { waitId ->
                val target = index.byId[waitId]
                val targetKey = target?.id ?: waitId
                represented += waitId
                if (visited.add(targetKey)) {
                    val status = if (target != null) nodeStatus(target, null, index, nowMs) else Node.Waiting
                    val nodeKey = "wait:$targetKey"
                    nodes += Pushed(nodeKey, status, parentNodeKey)
                    if (target != null) walk(target, nodeKey, depth + 1)
                }
            }

            // 2. Direct nested subagents.
            for (child in index.childrenOf(currentKey)) {
                represented += child.id
                if (!visited.add(child.id)) continue
                val coordinator = if (current.id in index.coordinatorIds) current.id else null
                val status = nodeStatus(child, current, index, nowMs, coordinator)
                val nodeKey = "subagent:${child.id}"
                nodes += Pushed(nodeKey, status, parentNodeKey)
                walk(child, nodeKey, depth + 1)
            }

            // 3. Pending background tasks, except a subagent already listed as a child.
            if (!current.archived && !current.settled && !current.runtimeFailed && !StatusRules.isHeldIdle(current)) {
                for (task in current.raw.pendingBackgroundTasks) {
                    val child = task.childThreadId
                    if (task.kind == com.specwithcode.wire.BackgroundTaskKind.Subagent && !child.isNullOrEmpty() && child in represented) continue
                    nodes += Pushed("task:$currentKey:${task.taskId}", Node.Working, parentNodeKey)
                }
            }

            // 4. Active pull request watches.
            for (link in StatusRules.activeWatchedPullRequests(current)) {
                nodes += Pushed("pr:$currentKey:${link.host ?: ""}:${link.repository ?: link.url ?: ""}:${link.number}", Node.Waiting, parentNodeKey)
            }

            // 4b. Recorded obligations and pending gates, following the threads they name.
            if (!current.archived && !current.deleted && !current.settled && !StatusRules.isStopped(current) &&
                !StatusRules.isHeldIdle(current) && !current.runtimeFailed && !current.runtimeActive
            ) {
                when (val lifecycle = Lifecycle.evaluate(current, nowMs)) {
                    is LifecycleVerdict.Obligation -> if (lifecycle.kind == LifecycleVerdict.Obligation.Kind.Waiting ||
                        lifecycle.kind == LifecycleVerdict.Obligation.Kind.NeedsYou
                    ) {
                        lifecycle.obligations.forEachIndexed { idx, obligation ->
                            if (obligation.kind == "stopped" || obligation.kind == "unknown" || obligation.needsUserOutput) return@forEachIndexed
                            val refs = Lifecycle.threadRefs(obligation.owner) + Lifecycle.threadRefs(obligation.nextEvent)
                            val direct = index.byId[obligation.owner.trim()]
                            val matchedRef = direct?.id ?: refs.firstOrNull { index.byId[it] != null } ?: refs.firstOrNull()
                            val target = direct ?: matchedRef?.let { index.byId[it] }
                            if (target != null) {
                                val targetKey = target.id
                                val raw = nodeStatus(target, null, index, nowMs)
                                if (raw.active()) {
                                    if (visited.add(targetKey)) {
                                        val nodeKey = "obligation-thread:$currentKey:$idx:$targetKey"
                                        nodes += Pushed(nodeKey, raw, parentNodeKey)
                                        walk(target, nodeKey, depth + 1)
                                    }
                                } else {
                                    // The obligation stays open while the peer keeps its own inactive status.
                                    val obligationKey = "obligation-ext:$currentKey:$idx"
                                    nodes += Pushed(obligationKey, Node.Waiting, parentNodeKey)
                                    if (visited.add(targetKey)) {
                                        val targetNodeKey = "obligation-thread:$currentKey:$idx:$targetKey"
                                        nodes += Pushed(targetNodeKey, raw, obligationKey)
                                        walk(target, targetNodeKey, depth + 2)
                                    }
                                }
                            } else if (matchedRef != null) {
                                nodes += Pushed("obligation-ref:$currentKey:$idx:$matchedRef", Node.Waiting, parentNodeKey)
                            } else {
                                nodes += Pushed("obligation-ext:$currentKey:$idx", Node.Waiting, parentNodeKey)
                            }
                        }
                    }
                    is LifecycleVerdict.WaitingGate -> nodes += Pushed("gate:$currentKey:${lifecycle.gate.gate}", Node.Waiting, parentNodeKey)
                    else -> Unit
                }
            }

            // 5. An explicit reported wait, when nothing active below already explains it.
            if (!current.archived && !current.deleted && !current.settled && !StatusRules.isStopped(current) &&
                !StatusRules.isHeldIdle(current) && !current.runtimeFailed && !current.runtimeActive && !StatusRules.isTerminalSubagent(current)
            ) {
                val blocker = current.blocker
                val reported = current.raw.reportedWait?.trim()?.takeIf { it.isNotEmpty() }
                    ?: (if (!blocker.isNullOrEmpty() && !NoBlocker.isNoBlockerText(blocker)) ThreadAttention.reportWaitReason(blocker) else null)
                if (reported != null && nodes.all { it.parentKey != parentNodeKey || !it.status.active() }) {
                    nodes += Pushed("wait-note:$currentKey", Node.Waiting, parentNodeKey)
                }
            }
        }

        walk(root, rootKey, 1)
        // Promoting a completed hop above an active one never makes activity from nothing,
        // so any active node is the whole answer.
        return nodes.any { it.status.active() }
    }
}
