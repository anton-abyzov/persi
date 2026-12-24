package com.specwithcode.wire

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.serializer
import java.time.Instant

// Thread rows and the thread record.

object LenientLinkedPullRequest : LenientSerializer<LinkedPullRequest>(LinkedPullRequest.serializer())
object LenientJsonList : LenientSerializer<List<JsonElement>>(serializer())
object LenientThreadOrigin : LenientSerializer<ThreadOriginSummary>(ThreadOriginSummary.serializer())
object LenientPlanProgress : LenientSerializer<ThreadPlanProgress>(ThreadPlanProgress.serializer())
object LenientProviderGoal : LenientSerializer<ProviderGoal>(ProviderGoal.serializer())
object LenientTitleRegeneration : LenientSerializer<TitleRegeneration>(TitleRegeneration.serializer())
object LenientRollbackFailure : LenientSerializer<RollbackFailure>(RollbackFailure.serializer())
object LenientExecutionState : LenientSerializer<ExecutionState>(ExecutionState.serializer())
object LenientThreadMoveLink : LenientSerializer<ThreadMoveLink>(ThreadMoveLink.serializer())
object LossyBackgroundTasks : LossyListSerializer<PendingBackgroundTask>(PendingBackgroundTask.serializer())
object LenientLifecycleSummary : LenientSerializer<LifecycleSummary>(LifecycleSummary.serializer())
object LenientPullRequestLinks : LenientSerializer<List<ThreadPullRequestLink>>(LossyPullRequestLinks)
object LossyPullRequestLinks : LossyListSerializer<ThreadPullRequestLink>(ThreadPullRequestLink.serializer())
/** Empty when missing or not a list, so a malformed status hint never loses the shell. */
object LostWorkIds : LenientListSerializer<String>(String.serializer())
object SentInstant : SentSerializer<Instant>(InstantSerializer)
object SentActiveWork : SentSerializer<ActiveWork>(ActiveWork.serializer())

/** A thread as the shell stream sends it: enough for lists, badges and routing. */
@Serializable
data class ThreadShell(
    val createdBy: ActorKind = ActorKind.User,
    val creationSource: CreationSource = CreationSource.Web,
    val id: String,
    val projectId: String,
    val title: String = "",
    val providerInstanceId: String,
    val modelSelection: ModelSelection,
    val modelIdentity: ThreadModelIdentity? = null,
    val runtimeMode: RuntimeMode,
    val interactionMode: InteractionMode = InteractionMode.Default,
    val branch: String? = null,
    val worktreePath: String? = null,
    @Serializable(with = LenientLinkedPullRequest::class) val linkedPullRequest: LinkedPullRequest? = null,
    /**
     * Pull request links with their snapshots and watches. Null when the server predates them;
     * a link this build cannot read is dropped.
     */
    @Serializable(with = LenientPullRequestLinks::class) val pullRequests: List<ThreadPullRequestLink>? = null,
    @Serializable(with = LenientLinkedPullRequest::class) val branchPullRequest: LinkedPullRequest? = null,
    val lineage: ThreadLineage,
    /** Where the thread was forked from, kept raw. */
    val forkedFrom: JsonElement? = null,
    val activeProviderThreadId: String? = null,
    val historyOrigin: String? = null,
    /** Where the thread came from; holds the ceiling it brought from another machine. */
    @Serializable(with = LenientThreadOrigin::class) val origin: ThreadOriginSummary? = null,
    val latestRunId: String? = null,
    val latestRunRequestedAt: WireInstant? = null,
    val latestRunStartedAt: WireInstant? = null,
    /** Null when the server left the key out, which differs from a run still open (a sent null). */
    @SerialName("latestRunCompletedAt") @Serializable(with = SentInstant::class) val sentLatestRunCompletedAt: Sent<Instant>? = null,
    val activeRunId: String? = null,
    /** When the work of the activity-owning run started. */
    val activityRunStartedAt: WireInstant? = null,
    val activityRunStatus: RunStatus? = null,
    /**
     * The active run's newest unfinished command, tool or subagent. Null when the server
     * predates the field; a sent null means nothing is in flight.
     */
    @SerialName("activeWork") @Serializable(with = SentActiveWork::class) val sentActiveWork: Sent<ActiveWork>? = null,
    /** The running turn's latest provider activity; absent from older servers. Queued messages do not move it. */
    @Serializable(with = LenientInstant::class) val activeRunActivityAt: Instant? = null,
    val status: ThreadStatus,
    val lastError: String? = null,
    val lastErrorClass: ProviderFailureClass? = null,
    /** Free-form ISO string. */
    val usageLimitResetAt: String? = null,
    val pendingRuntimeRequest: PendingRuntimeRequestSummary? = null,
    val latestVisibleMessage: LatestVisibleMessageSummary? = null,
    val latestUserMessageAt: WireInstant? = null,
    val latestUserAuthoredMessageAt: WireInstant? = null,
    val hasActionableProposedPlan: Boolean = false,
    @Serializable(with = LenientPlanProgress::class) val planProgress: ThreadPlanProgress? = null,
    val reportedBlocker: String? = null,
    @Serializable(with = LenientString::class) val reportedWait: String? = null,
    @Serializable(with = LossyBackgroundTasks::class) val pendingBackgroundTasks: List<PendingBackgroundTask> = emptyList(),
    @Serializable(with = LossyStringList::class) val providerInstanceHistory: List<String> = emptyList(),
    @Serializable(with = LenientProviderGoal::class) val goal: ProviderGoal? = null,
    val heldQueuedCount: Int? = null,
    /** Background work the latest run lost to a restart, with no run since; empty when none or from older servers. */
    @Serializable(with = LostWorkIds::class) val lostBackgroundWork: List<String> = emptyList(),
    /** A provider-native subagent's own record (`running`, `completed`, ...); absent on other threads and older servers. */
    @Serializable(with = LenientString::class) val nativeSubagentStatus: String? = null,
    @Serializable(with = LenientInstant::class) val nativeSubagentCompletedAt: Instant? = null,
    /** The persisted delivery receipt, summarised; evaluated against the clock on the phone. */
    @Serializable(with = LenientLifecycleSummary::class) val lifecycleSummary: LifecycleSummary? = null,
    val itemCount: Int = 0,
    val visibleItemCount: Int = 0,
    val createdAt: WireInstant,
    val updatedAt: WireInstant,
    val archivedAt: WireInstant? = null,
    val settledOverride: SettledOverride? = null,
    val settledAt: WireInstant? = null,
    val unsettledAt: WireInstant? = null,
    val snoozedUntil: WireInstant? = null,
    val snoozedAt: WireInstant? = null,
    /** Usage-limit recovery choices, kept raw. */
    val limitRecovery: JsonElement? = null,
    val pinnedAt: WireInstant? = null,
    val autoSettleDisabledAt: WireInstant? = null,
    val pinOrderKey: String? = null,
    val activeOrderKey: String? = null,
    /** Absent on servers without visited tracking. */
    val lastVisitedAt: WireInstant? = null,
    @Serializable(with = LenientTitleRegeneration::class) val titleRegeneration: TitleRegeneration? = null,
    val deletedAt: WireInstant? = null,
    /** The machine the thread lives on. Absent on servers without handoff mode. */
    @Serializable(with = LenientString::class) val ownerMachineId: String? = null,
    /** The machine it runs on now; the owner unless it was handed off. */
    @Serializable(with = LenientString::class) val executionMachineId: String? = null,
    @Serializable(with = LenientString::class) val executionMachineLabel: String? = null,
    @Serializable(with = LenientExecutionState::class) val executionState: ExecutionState? = null,
    /** When the execution machine last answered; set with [ExecutionState.Unknown]. */
    @Serializable(with = LenientInstant::class) val executionLastSeenAt: Instant? = null,
    /** Set on a copy that continued elsewhere (handoff) or moved to another project. */
    @Serializable(with = LenientThreadMoveLink::class) val movedTo: ThreadMoveLink? = null,
    /** "advisor" on a child that exists only to advise its parent. Kept raw. */
    @Serializable(with = LenientString::class) val purpose: String? = null,
) {
    val isPinned: Boolean get() = pinnedAt != null
    val isArchived: Boolean get() = archivedAt != null

    val latestRunCompletedAt: Instant? get() = sentLatestRunCompletedAt?.value

    val activeWork: ActiveWork? get() = sentActiveWork?.value

    /** The thread this one was forked from at a run, from the raw `forkedFrom`. */
    val forkedFromRunThreadId: String?
        get() = forkedFrom?.takeIf { it["type"].stringValue == "run" }?.get("threadId")?.stringValue

    /** Resolved by the user or the settlement sweep, and not reopened. */
    val isSettled: Boolean
        get() = when (settledOverride) {
            SettledOverride.Settled -> true
            SettledOverride.Active -> false
            else -> settledAt != null
        }

    /** A run in flight or a request waiting on the user. */
    val isWorking: Boolean get() = status.isWorking || pendingRuntimeRequest != null

    /** The latest run finished after the last visit. A missing visit counts as read. */
    val isUnread: Boolean
        get() {
            val completed = latestRunCompletedAt ?: return false
            val visited = lastVisitedAt ?: return false
            return completed > visited
        }

    /** A spawned subagent's thread rather than one the user started. */
    val isSubagent: Boolean get() = lineage.relationshipToParent == LineageRelationship.Subagent

    /** A child that only advises its parent; never listed as a thread. */
    val isAdvisorThread: Boolean get() = purpose == "advisor"

    /** True for a coordinator thread with the default `project-coordinator:` id. */
    val isCoordinatorThread: Boolean get() = id.startsWith("project-coordinator:")
}

/** The thread record carried by `thread.*` events and `ThreadProjection.thread`. */
@Serializable
data class AppThread(
    val createdBy: ActorKind = ActorKind.User,
    val creationSource: CreationSource = CreationSource.Web,
    val id: String,
    val projectId: String,
    val title: String = "",
    val providerInstanceId: String,
    val modelSelection: ModelSelection,
    val runtimeMode: RuntimeMode,
    val interactionMode: InteractionMode = InteractionMode.Default,
    val branch: String? = null,
    val worktreePath: String? = null,
    @Serializable(with = LenientLinkedPullRequest::class) val linkedPullRequest: LinkedPullRequest? = null,
    @Serializable(with = LenientJsonList::class) val pullRequests: List<JsonElement>? = null,
    @Serializable(with = LenientLinkedPullRequest::class) val branchPullRequest: LinkedPullRequest? = null,
    val activeProviderThreadId: String? = null,
    val historyOrigin: String? = null,
    val lineage: ThreadLineage,
    val forkedFrom: JsonElement? = null,
    val createdAt: WireInstant,
    val updatedAt: WireInstant,
    val archivedAt: WireInstant? = null,
    val settledOverride: SettledOverride? = null,
    val settledAt: WireInstant? = null,
    /** Why the thread was resolved. */
    val settledNote: String? = null,
    val unsettledAt: WireInstant? = null,
    val snoozedUntil: WireInstant? = null,
    val snoozedAt: WireInstant? = null,
    val limitRecovery: JsonElement? = null,
    val pinnedAt: WireInstant? = null,
    val autoSettleDisabledAt: WireInstant? = null,
    val pinOrderKey: String? = null,
    val activeOrderKey: String? = null,
    val lastVisitedAt: WireInstant? = null,
    @Serializable(with = LenientTitleRegeneration::class) val titleRegeneration: TitleRegeneration? = null,
    val rollbackRequestId: String? = null,
    @Serializable(with = LenientRollbackFailure::class) val rollbackFailure: RollbackFailure? = null,
    val deletedAt: WireInstant? = null,
    val movedTo: ThreadMoveLink? = null,
) {
    val isPinned: Boolean get() = pinnedAt != null
    val isArchived: Boolean get() = archivedAt != null

    val isSettled: Boolean
        get() = when (settledOverride) {
            SettledOverride.Settled -> true
            SettledOverride.Active -> false
            else -> settledAt != null
        }
}

/** Whether the machine a thread runs on is answering for it. */
@Serializable
enum class ExecutionState {
    /** The execution machine holds the lease; the thread may be idle between turns. */
    @SerialName("running") Running,

    /** This copy was handed off and takes no new turns. */
    @SerialName("fenced") Fenced,

    /** The execution machine is unreachable; never read it as idle. */
    @SerialName("unknown") Unknown,
}

/** Where a thread went: another project, or another machine through handoff. */
@Serializable
data class ThreadMoveLink(
    val threadId: String,
    val projectId: String,
    /** "handoff" or "project"; absent on a project move from older servers. */
    val kind: String? = null,
    /** The machine that continued it; absent when it is the same machine. */
    val environmentId: String? = null,
    val machineLabel: String? = null,
) {
    val isHandoff: Boolean get() = kind == "handoff"
}

@Serializable
data class ThreadLineage(
    val parentThreadId: String? = null,
    val relationshipToParent: LineageRelationship? = null,
    val rootThreadId: String,
)

@Serializable
data class LinkedPullRequest(val projectId: String, val repository: String, val number: Int, val url: String)

object LenientPendingAccess : LenientSerializer<PendingAccessSummary>(PendingAccessSummary.serializer())

@Serializable
data class PendingRuntimeRequestSummary(
    val id: String,
    val kind: RuntimeRequestKind,
    val createdAt: WireInstant,
    /** What an access request card asks for. Older servers leave it out; a summary this build cannot read is dropped. */
    @Serializable(with = LenientPendingAccess::class) val access: PendingAccessSummary? = null,
    /** When a card an update reopened was first asked. */
    @Serializable(with = LenientString::class) val reopenedFromAskedAt: String? = null,
    /** A payment probe that only reports a page it could not read; never a real checkout card. */
    @Serializable(with = LenientBool::class) val unreadablePage: Boolean? = null,
    /** Stands in for a pending secret request. */
    @Serializable(with = LenientBool::class) val secretRequest: Boolean? = null,
) {
    /** The pending request is an access request card waiting for an answer. */
    val isAccessRequest: Boolean
        get() = access != null || (kind == RuntimeRequestKind.Permission && id.startsWith("turn-item:access-request:"))
}

@Serializable
data class LatestVisibleMessageSummary(val id: String, val role: MessageRole, val text: String, val updatedAt: WireInstant)

/** A todo-list summary for rows: "3/5", the current step and the next. */
@Serializable
data class ThreadPlanProgress(val completed: Int, val total: Int, val current: String? = null, val next: String? = null)

@Serializable
data class ActiveWork(
    val label: String,
    val startedAt: WireInstant,
    /** The thread a wait is on. */
    val waitThreadId: String? = null,
    /** `command`, `tool`, `subagent`, `thread` or `task`; absent from older servers, kept open. */
    @Serializable(with = LenientString::class) val kind: String? = null,
) {
    /**
     * The step in plain words: "Running a command". The label is a command line or a prompt,
     * never shown on a row. Mirrors the shared `activeWorkPhrase`: an older machine's fixed
     * labels still name their kind, and a kind this build does not know falls back to them.
     */
    val phrase: String
        get() = when (kind?.takeIf { it in activeWorkKinds } ?: activeWorkFixedLabels[label]) {
            "command" -> "Running a command"
            "subagent" -> "Waiting on a subagent"
            "thread" -> "Waiting on another thread"
            "task" -> "Waiting on a delegated task"
            else -> "Using a tool"
        }
}

private val activeWorkKinds = setOf("command", "tool", "subagent", "thread", "task")

/** The labels older machines sent in place of a kind. */
private val activeWorkFixedLabels = mapOf(
    "another thread" to "thread",
    "a delegated task" to "task",
    "a subagent" to "subagent",
    "a tool" to "tool",
)

/**
 * Provider background work that can outlive the turn, such as a dev server or a subagent.
 * Rosters without a kind load as `background_task`.
 */
@Serializable
data class PendingBackgroundTask(
    val taskId: String,
    val description: String? = null,
    val kind: BackgroundTaskKind = BackgroundTaskKind.BackgroundTask,
    /** For `subagent`: the subagent's own thread. */
    val childThreadId: String? = null,
    /** For `workflow`: the current phase. */
    val progress: String? = null,
) {
    val id: String get() = taskId
}

/** A goal set with `/goal` on the provider thread. */
@Serializable
data class ProviderGoal(
    val objective: String,
    /** `active`, `paused`, `blocked`, `usage_limited`, `budget_limited` or `complete`. */
    val status: String,
    val tokensUsed: Int? = null,
    val tokenBudget: Int? = null,
    val timeUsedSeconds: Int? = null,
    val checks: Int? = null,
    val lastCheck: String? = null,
)

/** A title regeneration in flight; cleared when the new title lands. */
@Serializable
data class TitleRegeneration(val requestId: String, val startedAt: WireInstant)

@Serializable
data class RollbackFailure(val requestId: String, val message: String)

/** Optional on older servers; current identity is authoritative when available. */
@Serializable
data class ThreadModelIdentity(
    val current: ModelSelection,
    val preferred: ModelSelection? = null,
    val kind: String? = null,
)

/** A pull request linked to a thread, as the shell lists it. */
@Serializable
data class ThreadPullRequestLink(
    val number: Int,
    @Serializable(with = LenientString::class) val url: String? = null,
    @Serializable(with = LenientString::class) val host: String? = null,
    @Serializable(with = LenientString::class) val repository: String? = null,
    @Serializable(with = LenientString::class) val source: String? = null,
    /** The last synced state; null before the first sync. */
    @Serializable(with = LenientPullRequestSnapshot::class) val snapshot: PullRequestSnapshot? = null,
    /** Set while the thread watches the pull request's checks and review. */
    @Serializable(with = LenientPullRequestWatch::class) val watch: PullRequestWatch? = null,
)

object LenientPullRequestSnapshot : LenientSerializer<PullRequestSnapshot>(PullRequestSnapshot.serializer())
object LenientPullRequestWatch : LenientSerializer<PullRequestWatch>(PullRequestWatch.serializer())

/** `open`, `closed` or `merged`, kept open. */
@Serializable
data class PullRequestSnapshot(val state: String, @Serializable(with = LenientString::class) val title: String? = null)

@Serializable
data class PullRequestWatch(
    @Serializable(with = LenientString::class) val startedAt: String? = null,
    @Serializable(with = LenientBool::class) val passed: Boolean? = null,
    @Serializable(with = LenientBool::class) val conflicting: Boolean? = null,
)

object LossyLifecycleObligations : LossyListSerializer<LifecycleObligation>(LifecycleObligation.serializer())
object LossyLifecycleGates : LossyListSerializer<LifecyclePendingGate>(LifecyclePendingGate.serializer())

/**
 * A thread's persisted delivery receipt, bounded for the shell. Dates stay strings: the phone
 * compares them with its own clock and the latest run, as the desktop does.
 */
@Serializable
data class LifecycleSummary(
    val runId: String,
    val acceptanceRevision: String,
    val requestedAt: String,
    val recordedAt: String,
    val validUntil: String,
    @Serializable(with = LenientString::class) val kind: String? = null,
    val scope: String = "",
    val reportedBy: String = "",
    @Serializable(with = LenientString::class) val threadLifecycleRevision: String? = null,
    @Serializable(with = LossyLifecycleGates::class) val pendingGates: List<LifecyclePendingGate> = emptyList(),
    @Serializable(with = LossyLifecycleObligations::class) val obligations: List<LifecycleObligation> = emptyList(),
    val obligationCount: Int = 0,
    @Serializable(with = LossyLifecycleObligations::class) val goalObligations: List<LifecycleObligation> = emptyList(),
    val goalObligationCount: Int = 0,
    @Serializable(with = LenientBool::class) val scopedDeploymentExempt: Boolean? = null,
)

/** Work a receipt still waits on. `kind` is open: `stopped` and `unknown` are the ones the phone reads. */
@Serializable
data class LifecycleObligation(
    val kind: String,
    val reason: String = "",
    val owner: String = "",
    val nextEvent: String = "",
    val needsUserOutput: Boolean = false,
)

@Serializable
data class LifecyclePendingGate(val gate: String, val reason: String = "")
