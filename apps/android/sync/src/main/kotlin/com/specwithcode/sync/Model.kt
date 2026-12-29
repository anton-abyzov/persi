package com.specwithcode.sync

import com.specwithcode.wire.AccessRequestCopy
import com.specwithcode.wire.ModelOption
import com.specwithcode.wire.ModelSelection
import java.text.BreakIterator
import java.time.Instant
import java.util.Locale

// The UI contract. Compose screens read `AppModel` and `ChatSession` only; they never see
// wire types, sockets or reducers. An `AppEngine` fills the model: `LiveEngine` will talk to
// real machines, `FixtureEngine` serves sample data for previews, tests and screenshots.

// MARK: - References

data class ProjectRef(val environmentId: String, val projectId: String)

data class ThreadRef(val environmentId: String, val threadId: String)

/** Where a message goes. Persi and projects talk to their coordinator. */
sealed interface ChatTarget {
    val environmentId: String

    data class Aide(val project: ProjectRef) : ChatTarget {
        override val environmentId: String get() = project.environmentId
    }

    data class Project(val project: ProjectRef) : ChatTarget {
        override val environmentId: String get() = project.environmentId
    }

    data class Thread(val thread: ThreadRef) : ChatTarget {
        override val environmentId: String get() = thread.environmentId
    }
}

// MARK: - Machines

enum class MachineStatus(val label: String) {
    Offline("Offline"),
    Connecting("Connecting"),
    Connected("Online"),
    Reconnecting("Reconnecting"),
    NeedsRepair("Connect again"),
    Unsupported("Update needed"),
    ;

    val isOnline: Boolean get() = this == Connected
}

data class MachineSummary(
    /** The machine's environment id. */
    val id: String,
    val label: String,
    val status: MachineStatus,
    /** e.g. "macOS · arm64" */
    val platform: String? = null,
    val serverVersion: String? = null,
    /** Base URL the app currently uses, e.g. https://m4.tailnet.ts.net */
    val address: String? = null,
    /** Days until the pairing token expires, when known. */
    val tokenDaysLeft: Int? = null,
    /** Online, but the machine's projects and threads are not live right now. */
    val isStale: Boolean = false,
    /** Reached through Persi Connect, the signed-in account. */
    val viaConnect: Boolean = false,
    /** The live connection goes through Persi Connect, even if the computer also has a direct pairing. */
    val connectedViaConnect: Boolean = false,
    /** The account signed out; signing in again reconnects it. */
    val needsSignIn: Boolean = false,
    /** When Persi Connect last checked an offline computer. */
    val checkedAt: Instant? = null,
    /** The user's nickname for it, else its short name: what rows and notices show. */
    val displayName: String = MachineNickname.shortName(label),
    /** Paired with a link or QR code, so it has a pairing that expires. */
    val hasDirectPairing: Boolean = !viaConnect,
    /** This phone has paused the connection without forgetting its credentials. */
    val isDisconnected: Boolean = false,
    /** The computer refuses sign-ins from this network for a while after too many failed attempts. */
    val isRefusingSignIns: Boolean = false,
    /** Why the machine's Team rules refuse this phone right now, in the machine's words. */
    val teamRulesRefusal: String? = null,
    /** Set when the computer asked for this device to be approved again, in the computer's words. */
    val reapprovalNotice: String? = null,
    /** Why the last connection attempt failed, while the machine is not connected. */
    val lastErrorMessage: String? = null,
    /** The machine's Team rules; null without rules. */
    val teamRules: TeamRulesInfo? = null,
    /** The pairing may change the machine's settings and projects. */
    val canOperate: Boolean = true,
    /** The code the owner types on this machine to let this phone in, while it waits (1327). */
    val deviceApprovalCode: String? = null,
    /** False when the machine waiting with [deviceApprovalCode] did not answer the last attempt. */
    val approvalReachable: Boolean = true,
    /** The colour rows and chats show beside its name: the one picked for it, else its default. */
    val color: com.specwithcode.wire.MachineColor? = null,
    /** Not connected yet, inside the connecting grace: offline here only means "no socket yet". */
    val isSettling: Boolean = false,
    /** When the machine's thread list last finished catching up on this connection; null while offline. */
    val caughtUpAt: Instant? = null,
)

// MARK: - Projects

sealed interface ProjectIcon {
    /** A Lucide icon name (e.g. "concierge-bell") and a color name or hex. */
    data class Symbol(val name: String, val color: String?) : ProjectIcon
    data class Emoji(val emoji: String) : ProjectIcon
    data class Monogram(val text: String, val color: String?) : ProjectIcon
    data object None : ProjectIcon
}

enum class ProjectKind { Code, Personal }

data class ProjectSummary(
    /** The project's own row; for a project on several machines, the member whose coordinator is active. */
    val ref: ProjectRef,
    val title: String,
    val icon: ProjectIcon = ProjectIcon.None,
    val kind: ProjectKind = ProjectKind.Code,
    val machineLabel: String,
    val machineOnline: Boolean,
    val isPinned: Boolean = false,
    val paused: Boolean = false,
    val archived: Boolean = false,
    /** Made by a check or agent for itself; listed under "Automated". */
    val isAutomated: Boolean = false,
    /** Threads of this project whose canonical state is Working ([ThreadActivityCounts]). */
    val workingCount: Int = 0,
    /** Threads of this project whose canonical state is Waiting: not idle and not working. */
    val waitingCount: Int = 0,
    val hasUnread: Boolean = false,
    /** Each machine's copy of a project linked across machines, coordinator first. Empty for one machine. */
    val members: List<ProjectMember> = emptyList(),
    /** Other machines the linked project names, from this copy's own member list (`linkedMachineIds` on the web). */
    val linkedMachineIds: List<String> = emptyList(),
    /** The machine that now runs this copy's coordinator, when it was handed off elsewhere. */
    val coordinatorElsewhereId: String? = null,
    /** Its machine is still on its first attempt, inside the connecting grace: not shown as offline. */
    val machineSettling: Boolean = false,
    /**
     * Persi's seat only: its machine is not connected and the attempt that would say whether it
     * is reachable has not ended. True through the connecting grace and after it, and all the
     * time the app is in the background. The seat is kept until then (1989).
     */
    val machineAwaiting: Boolean = false,
    /** The linked project its copies share; null for an unlinked project. */
    val logicalProjectId: String? = null,
    /**
     * Each copy's place in its repository (`groupingKey` lowercased, a newline, the folder inside
     * the checkout). Navigation hints only: a matching remote never makes two projects members.
     */
    val repositoryPlaces: Map<ProjectRef, String> = emptyMap(),
    /** An assistant that is not part of the linked Persi listed beside it, so its row says which machine it is on. */
    val aideNotJoined: Boolean = false,
    /** The colour of the row's machine: the one picked for it, else its default. */
    val machineColor: com.specwithcode.wire.MachineColor? = null,
) {
    val id: ProjectRef get() = ref

    /** True for this project's row or any machine's copy of it. */
    fun contains(other: ProjectRef): Boolean = ref == other || members.any { it.ref == other }

    /** Its machine is unreachable and past its first attempt, so rows say offline. */
    val showsMachineOffline: Boolean get() = !machineOnline && !machineSettling
}

/** One machine's copy of a project linked across machines. */
data class ProjectMember(
    val ref: ProjectRef,
    val machineLabel: String,
    val machineOnline: Boolean,
    val lastSeenAt: Instant? = null,
    /** This copy's coordinator is the project's active coordinator. */
    val isCoordinator: Boolean = false,
    /** Linked to the project's other copies, so a thread can move here. */
    val isLinked: Boolean = true,
    /** The copy's folder on its machine, normalized. */
    val folder: String? = null,
    /** Only the linked roster names this copy: its machine's projects have never loaded. */
    val isUnreached: Boolean = false,
    /** The machine is still on its first attempt, inside the connecting grace. */
    val machineSettling: Boolean = false,
    /** A seat of Persi only; see [ProjectSummary.machineAwaiting]. */
    val machineAwaiting: Boolean = false,
    /** The colour of the copy's machine, when known. */
    val machineColor: com.specwithcode.wire.MachineColor? = null,
) {
    /** Its machine is unreachable and past its first attempt, so it reads offline. */
    val showsMachineOffline: Boolean get() = !machineOnline && !machineSettling
}

// MARK: - Threads

data class ThreadSummary(
    val ref: ThreadRef,
    val projectRef: ProjectRef? = null,
    val projectTitle: String? = null,
    val title: String,
    /** What the thread is doing, in the desktop's canonical words; its group follows from it. */
    val state: CanonicalState,
    /** Latest status line or message preview. */
    val preview: String? = null,
    val updatedAt: Instant,
    /** When the current run started, for "2m" style elapsed labels. */
    val workStartedAt: Instant? = null,
    val isPinned: Boolean = false,
    val isUnread: Boolean = false,
    val machineLabel: String,
    val machineOnline: Boolean,
    val planProgress: PlanProgress? = null,
    /** Where the thread lives and runs, and whether its state is unknown. */
    val placement: ThreadPlacement = ThreadPlacement(owner = MachineNickname.shortName(machineLabel)),
    val activityAt: Instant = updatedAt,
    val identity: ThreadIdentity = ThreadIdentity.Unknown,
    /** What it waits on other than the person ("Waiting for CI"), as detail under its state. */
    val waitReason: String? = null,
    /** It waits for the person to allow access to apps, devices, machines or folders. */
    val asksForAccess: Boolean = false,
    /** The model and options the thread runs on; null for a summary not built from a machine's shell. */
    val modelSelection: ModelSelection? = null,
    /** How much it may do on its own; null when the machine sent a mode this build does not know. */
    val runtimeMode: RuntimeModeChoice? = null,
    /** When its latest run started, so a model sent from the phone knows when the thread has caught up. */
    val latestRunStartedAt: Instant? = null,
    /**
     * When a failed thread failed: its latest run's end, never earlier than [activityAt]. Null
     * when that is unknown or the thread has not failed; such a failure is never folded as old.
     */
    val failedAt: Instant? = null,
    /** When the current step started, for the step timer; set while it works and waits on nothing else. */
    val stepStartedAt: Instant? = null,
    /** Started by its project's coordinator; listed under the project but not among the latest threads. */
    val isCoordinatorWorker: Boolean = false,
    /** Its machine is still on its first attempt, inside the connecting grace: not shown as offline. */
    val machineSettling: Boolean = false,
) {
    val id: ThreadRef get() = ref

    /** The section of a project's thread list it sits in. */
    val group: CanonicalGroup get() = state.group

    /** Waiting on the person. Counts, badges and Home's Needs you list read only this. */
    val needsAttention: Boolean get() = state == CanonicalState.NeedsYou

    /**
     * Resolved exactly when the canonical state is. A settled time alone is "Finished, not
     * resolved", and a thread that asks after Resolve is Needs you, so neither is hidden, nor
     * offered Reopen. Hiding, grouping, counting and Resolve or Reopen all read only this.
     */
    val isResolved: Boolean get() = state == CanonicalState.Resolved

    /** The drawer leaves it out of its project's rows: resolved by its canonical state and not pinned. */
    val hiddenInDrawer: Boolean get() = isResolved && !isPinned

    /** What the row's Resolve or Reopen action does: Reopen only for a resolved thread. */
    val resolveAction: ThreadAction get() = if (isResolved) ThreadAction.Unresolve else ThreadAction.Resolve

    /** Its machine is unreachable, so its activity is the last known one. */
    val isUnknown: Boolean get() = placement.unknown != null
}

data class PlanProgress(val completed: Int, val total: Int)

/**
 * How many threads work and how many wait, by canonical state: the one count every project row
 * and the drawer read. A waiting thread counts as waiting, never as working or idle.
 */
data class ThreadActivityCounts(val working: Int, val waiting: Int) {
    companion object {
        fun of(threads: List<ThreadSummary>): ThreadActivityCounts = ThreadActivityCounts(
            working = threads.count { it.state == CanonicalState.Working },
            waiting = threads.count { it.state == CanonicalState.Waiting },
        )
    }
}

/**
 * How many of [threads] need the person: exactly the rows a project's Needs you group shows for
 * the same threads. A failed run or a held queue adds nothing; a question or approval adds one.
 */
fun needsYouCount(threads: List<ThreadSummary>): Int = threads.count { it.group == CanonicalGroup.NeedsYou }

sealed interface ThreadAction {
    data object Pin : ThreadAction
    data object Unpin : ThreadAction
    data object Resolve : ThreadAction
    data object Unresolve : ThreadAction
    data object Archive : ThreadAction
    data object Delete : ThreadAction
    data object MarkUnread : ThreadAction
    data class Rename(val title: String) : ThreadAction

    /** Takes effect on the next turn, without stopping work in progress. */
    data class SetRuntimeMode(val mode: RuntimeModeChoice) : ThreadAction
}

// MARK: - Transcript

data class TodoStep(val id: String, val text: String, val status: Status) {
    enum class Status { Pending, Running, Completed }
}

enum class ToolStatus { Running, Completed, Failed }

/** Where a message you sent stands. */
enum class UserMessageState {
    /** The machine has it and its run started or finished. */
    Sent,

    /** On its way to the machine. */
    Sending,

    /** Waits for the active run to finish. */
    Queued,

    /** Queued behind a stop or a restart; it runs once the queue is resumed. */
    Held,
}

data class TranscriptRow(
    val id: String,
    val kind: Kind,
    /** Preserve the wire provenance of server messages without changing Everything. */
    val receipt: String? = null,
    val receiptFailure: String? = null,
    val agentAttention: String? = null,
    val workerMessage: Boolean = false,
    /** The person's words when the stored text carried a routing header or a voice note; the row already shows them. */
    val routedWords: String? = null,
    /** A standalone progress reply ("Checking the worker status…"). Results only hides it in a coordinator. */
    val progress: Boolean = false,
    /** Why [receipt] exists, when it must always show as its notice rather than as a message. */
    val receiptSource: ReceiptSource? = null,
    /** A person's message: its id on the machine, or this phone's id while it is still on its way. */
    val messageId: String? = null,
    /**
     * The run the row belongs to on the machine; null for a row not drawn from the timeline. A
     * message steered into a running run carries that run's id.
     */
    val runId: String? = null,
) {
    /** A notification summary or a server wake prompt is transport, never a message bubble. */
    enum class ReceiptSource { Notification, Wake }

    sealed interface Kind {
        data class User(
            val text: String,
            val state: UserMessageState = UserMessageState.Sent,
            val attachments: List<TranscriptAttachment> = emptyList(),
        ) : Kind
        data class Assistant(val markdown: String, val streaming: Boolean) : Kind

        /** [seconds] is how long a settled thought took; null when it was not measured. */
        data class Reasoning(val text: String, val streaming: Boolean, val seconds: Int? = null) : Kind

        /**
         * A command, file change, search or other tool call. [withheld] is set when the machine
         * left its output out; `orchestration.getTurnItem` fetches it on demand.
         */
        data class Tool(
            val title: String,
            val detail: String?,
            val symbol: String,
            val status: ToolStatus,
            val withheld: WithheldOutput? = null,
        ) : Kind
        data class Plan(val steps: List<TodoStep>) : Kind
        data class ProposedPlan(val markdown: String) : Kind

        /** [kind] is the wire request kind; [options] are the provider's choices, empty for accept and decline. */
        data class Approval(
            val requestId: String,
            val prompt: String,
            val resolved: Boolean,
            val kind: String? = null,
            val options: List<ApprovalChoice> = emptyList(),
        ) : Kind
        data class Question(val requestId: String, val prompt: String, val resolved: Boolean) : Kind

        /** The agent asks to use apps, devices, machines or folders. One answer covers them all. */
        data class Access(val request: AccessRequestRow) : Kind
        data class Subagent(val title: String, val child: ThreadRef?, val isRunning: Boolean = false) : Kind
        /** [isUsageLimit] and [resetAt] (an ISO string) come from the provider failure; see [CoordinatorRecovery.limitMessage]. */
        data class Error(val message: String, val isUsageLimit: Boolean = false, val resetAt: String? = null) : Kind
        data class Notice(val text: String) : Kind

        /** A turn's folded steps: "Worked · Ran 3 commands". */
        data class Fold(val label: String, val summary: String?, val failures: Int, val expanded: Boolean, val running: Boolean) : Kind
    }

    /** A subagent still at work. */
    val isRunningSubagent: Boolean get() = (kind as? Kind.Subagent)?.isRunning == true
}

enum class ApprovalDecision { Approve, ApproveForSession, ApproveAlways, Deny, Cancel }

/** An access request card: what the agent asks to use and where the answer stands. */
data class AccessRequestRow(
    /** The thread that holds the turn item; the answer is addressed to it. */
    val threadId: String,
    val itemId: String,
    val title: String,
    val reason: String,
    val subjects: List<Subject>,
    val state: State,
    /** Inherited from the thread this one was forked from: it is answered there. */
    val isInherited: Boolean = false,
) {
    enum class State { Pending, AllowedInThread, AllowedOnMachine, Denied, Ended }

    data class Subject(
        /** `app`, `device`, `machine` or `folder`; kept open for newer servers. */
        val kind: String,
        val key: String,
        val label: String,
        val detail: String,
        val hostLabel: String? = null,
        /** `ios` or `android`, for a device. */
        val platform: String? = null,
        /** The subject's own PNG icon, when the server sent one. */
        val iconPng: ByteArray? = null,
    ) {
        val id: String get() = key

        override fun equals(other: Any?): Boolean = other is Subject && other.kind == kind && other.key == key &&
            other.label == label && other.detail == detail && other.hostLabel == hostLabel && other.platform == platform &&
            (other.iconPng?.contentEquals(iconPng) ?: (iconPng == null))

        override fun hashCode(): Int = listOf(kind, key, label, detail, hostLabel, platform).hashCode()
    }

    val isPending: Boolean get() = state == State.Pending

    /** Waiting for an answer in this chat; an inherited request waits in the original thread. */
    val awaitsAnswerHere: Boolean get() = isPending && !isInherited

    /** False for a sign-in card: its Allow needs the live view, which this app does not have. */
    val canAllowHere: Boolean get() = !AccessRequestCopy.isSignIn(copyNames)

    private val copyNames: List<AccessRequestCopy.SubjectName> get() = subjects.map { AccessRequestCopy.SubjectName(it.kind, it.label) }

    /** "Claude wants to use Notes"; "The agent wants ..." without a name. */
    fun headline(agent: String?): String = AccessRequestCopy.headline(agent, copyNames)

    /** What Allow lets the agent do, in one line. */
    val note: String get() = AccessRequestCopy.note(copyNames)

    /** The pill on a subject's chip. */
    fun tag(subject: Subject): String = AccessRequestCopy.subjectTag(AccessRequestCopy.SubjectName(subject.kind, subject.label))
}

/** How long an Allow on an access request lasts. */
enum class AccessScope { Thread, Machine }

/** The answer to an access request card. */
sealed interface AccessAnswer {
    data class Allow(val scope: AccessScope) : AccessAnswer
    data object Deny : AccessAnswer
}

/** One choice a provider offers on an approval, with its own label. */
data class ApprovalChoice(val decision: ApprovalDecision, val label: String, val warning: String? = null)

/** An attachment shown in the transcript. */
data class TranscriptAttachment(
    val id: String,
    val name: String,
    val mimeType: String,
    val isImage: Boolean,
    /** A small local picture while the message is on its way; the machine serves the rest. */
    val preview: ByteArray? = null,
) {
    override fun equals(other: Any?): Boolean = other is TranscriptAttachment && other.id == id && other.name == name &&
        other.mimeType == mimeType && other.isImage == isImage && (other.preview?.contentEquals(preview) ?: (preview == null))

    override fun hashCode(): Int = listOf(id, name, mimeType, isImage).hashCode()
}

/** A picture ready to send, already encoded as JPEG on the phone. */
class OutgoingImage(val id: String, val name: String, val data: ByteArray, val preview: ByteArray) {
    val mimeType: String get() = "image/jpeg"

    val transcriptAttachment: TranscriptAttachment
        get() = TranscriptAttachment(id = id, name = name, mimeType = mimeType, isImage = true, preview = preview)
}

/** The machine's limits on pictures in one turn (`PROVIDER_SEND_TURN_MAX_IMAGE_BYTES` and `..._TOTAL_IMAGE_BYTES`). */
object PhotoLimits {
    const val MAXIMUM_BYTES = 10 * 1024 * 1024
    const val MAXIMUM_TOTAL_BYTES = 22 * 1024 * 1024

    /** At most this many photos are picked at once. */
    const val MAXIMUM_AT_ONCE = 6

    const val TOO_LARGE_TOGETHER = "These photos are too large to send together. Send fewer at once."

    /** Refuses a set of photos the machine would refuse. */
    fun check(images: List<OutgoingImage>) {
        if (images.sumOf { it.data.size.toLong() } > MAXIMUM_TOTAL_BYTES) throw SyncError.SendBlocked(TOO_LARGE_TOGETHER)
    }
}

// MARK: - Settings

data class ProjectSettingsDraft(
    val title: String,
    val goal: String,
    val instructions: String,
    val paused: Boolean,
    val archived: Boolean,
    /** Display name of the coordinator model, read only for now. */
    val coordinatorModel: String?,
    /** Optimistic-concurrency revision from the last read. */
    val revision: Int,
    /** A newly chosen icon; null leaves the project's icon as it is. */
    val icon: ProjectIcon? = null,
    /** Models the coordinator may switch to; empty when this phone cannot change it. */
    val coordinatorChoices: List<ModelChoice> = emptyList(),
    /** The coordinator model saved on the machine, when one is set. */
    val savedCoordinator: ModelChoice? = null,
    /** A newly chosen coordinator model; null leaves it as it is. */
    val pickedCoordinator: ModelChoice? = null,
    /** The coordinator model and options saved on the machine, when one is set. */
    val savedCoordinatorSelection: ModelSelection? = null,
    /** With nothing saved: what the coordinator runs on now, its thread's model or the project default. */
    val inheritedCoordinatorSelection: ModelSelection? = null,
    /** A newly chosen coordinator model with its options; null leaves it as it is. */
    val pickedCoordinatorSelection: ModelSelection? = null,
) {
    /** The coordinator model the screen shows as chosen. */
    val selectedCoordinator: ModelChoice? get() = pickedCoordinator ?: selectedChoice ?: savedCoordinator

    /** The selection shown: the pick, else the saved one, else the inherited one. */
    val coordinatorSelection: ModelSelection? get() = pickedCoordinatorSelection ?: savedCoordinatorSelection ?: inheritedCoordinatorSelection

    /** The listed model [coordinatorSelection] names. */
    val selectedChoice: ModelChoice? get() = coordinatorSelection?.let { selection -> coordinatorChoices.firstOrNull { it.matches(selection) } }

    /** Picks another model; picking the saved or inherited one again clears the pick. */
    fun pickCoordinatorModel(choice: ModelChoice): ProjectSettingsDraft {
        if (selectedChoice?.id == choice.id) return this
        val unchanged = (savedCoordinatorSelection ?: inheritedCoordinatorSelection)?.let(choice::matches) == true
        return copy(pickedCoordinatorSelection = if (unchanged) null else choice.selection, pickedCoordinator = if (unchanged) null else choice)
    }

    /**
     * A reload replaces the revision and catalog, but keeps a pending choice until the person
     * saves or cancels. A lost success reply can mean the machine already applied the edit.
     */
    fun restoreCoordinatorEdit(edit: ModelSelection?): ProjectSettingsDraft {
        edit ?: return this
        val landed = ModelChoice.sameSelection(edit, savedCoordinatorSelection ?: inheritedCoordinatorSelection)
        // The plain pick follows, so the screen and a save never fall back to an older model.
        return copy(
            pickedCoordinatorSelection = if (landed) null else edit,
            pickedCoordinator = if (landed) null else coordinatorChoices.firstOrNull { it.matches(edit) },
        )
    }

    /** Sets one of the coordinator model's options, keeping the person's other saved options as they are. */
    fun setCoordinatorOption(id: String, value: com.specwithcode.wire.ModelOption.Value): ProjectSettingsDraft {
        val selection = coordinatorSelection ?: return this
        val traits = selectedChoice?.traits(selection) ?: return this
        return restoreCoordinatorEdit(traits.setting(id, value).selection)
    }

    /**
     * The coordinator model's options as the sheet shows them. Mirrors the coordinator's run
     * selection: effort is capped at high and reads medium until one is chosen, and a thinking
     * switch with no value reads on. Display only; nothing here is written back.
     */
    val coordinatorControls: List<ModelTraits.Control>
        get() {
            val selection = coordinatorSelection ?: return emptyList()
            val traits = selectedChoice?.traits(selection) ?: return emptyList()
            val controls = traits.controls.toMutableList()
            val thinking = controls.indexOfFirst { it.id == "thinking" }
            if (thinking >= 0 && controls[thinking].kind is ModelTraits.Control.Kind.Toggle && selection.option("thinking") == null) {
                controls[thinking] = controls[thinking].copy(kind = ModelTraits.Control.Kind.Toggle(true))
            }
            val index = CoordinatorEffort.index(controls) ?: return controls
            val select = controls[index].kind as? ModelTraits.Control.Kind.Select ?: return controls
            val levels = select.choices.filter { CoordinatorEffort.rank(it) <= 4 }.ifEmpty { select.choices }
            val saved = (selection.option(controls[index].id) as? com.specwithcode.wire.ModelOption.Value.Text)?.value
            val value = if (saved != null) {
                if (levels.any { it.id == saved }) saved else levels.maxByOrNull { CoordinatorEffort.rank(it) }?.id
            } else {
                levels.firstOrNull { CoordinatorEffort.rank(it) == 3 }?.id ?: levels.firstOrNull { it.id == select.current }?.id
            }
            controls[index] = controls[index].copy(kind = ModelTraits.Control.Kind.Select(levels, value))
            return controls
        }

    /** Effort beside the model, the rest below, so long option lists do not push the machine picker off a short sheet. */
    val coordinatorControlGroups: Pair<List<ModelTraits.Control>, List<ModelTraits.Control>>
        get() {
            val controls = coordinatorControls.toMutableList()
            if (controls.size <= 2) return controls to emptyList()
            val effort = CoordinatorEffort.index(controls) ?: return emptyList<ModelTraits.Control>() to controls
            val primary = controls.removeAt(effort)
            return listOf(primary) to controls
        }
}

/** The provider-specific effort ladder in shared/effortLevel.ts. */
internal object CoordinatorEffort {
    private val ids = setOf("effort", "reasoning", "reasoningeffort", "thinking", "thinkinglevel", "thoughtlevel", "variant")

    private fun key(text: String): String = text.lowercase().filter { it.isLetterOrDigit() }

    fun rank(choice: ModelTraits.Choice): Int {
        for (text in listOf(choice.id, choice.label)) {
            when (key(text)) {
                "off", "none", "no", "disabled", "disable", "zero" -> return 0
                "minimal", "min", "minimum", "lowest", "verylow" -> return 1
                "low" -> return 2
                "medium", "med", "mid", "moderate", "normal", "balanced", "standard" -> return 3
                "high" -> return 4
                "xhigh", "extrahigh", "xhi", "veryhigh", "superhigh", "max", "maximum", "highest", "ultra" -> return 5
            }
        }
        return Int.MAX_VALUE
    }

    fun index(controls: List<ModelTraits.Control>): Int? {
        val candidates = controls.indices.filter { i ->
            val kind = controls[i].kind as? ModelTraits.Control.Kind.Select ?: return@filter false
            kind.choices.any { rank(it) != Int.MAX_VALUE }
        }
        return candidates.firstOrNull { key(controls[it].id) in ids }
            ?: candidates.firstOrNull { i -> listOf("effort", "reasoning", "thinking", "thought").any { it in controls[i].label.lowercase() } }
    }
}

enum class AppearancePreference(val label: String) {
    System("System"),
    Light("Light"),
    Dark("Dark"),
}

enum class RuntimeModeChoice(val rawValue: String, val label: String) {
    ApprovalRequired("approval-required", "Ask before changes"),
    AutoAcceptEdits("auto-accept-edits", "Accept edits"),
    Auto("auto", "Auto"),
    FullAccess("full-access", "Full access"),
    ;

    companion object {
        fun fromRaw(raw: String): RuntimeModeChoice? = entries.firstOrNull { it.rawValue == raw }
    }
}

/** How a project's agents write their replies: the server's `responseStyle`. It never hides rows. */
enum class ReplyStyle(val rawValue: String, val label: String, val summary: String) {
    Concise("concise", "Concise", "Lead with the result in a few plain sentences"),
    Detailed("detailed", "Detailed", "Explain the steps behind the result"),
    ;

    companion object {
        fun fromRaw(raw: String?): ReplyStyle? = entries.firstOrNull { it.rawValue == raw }
    }
}

/** One machine's reply styles: its own value and each project's override. */
data class MachineReplyStyles(
    val machineDefault: ReplyStyle,
    /** Project id to the project's own style. */
    val projectOverrides: Map<String, ReplyStyle> = emptyMap(),
    /** The machine takes per-key project changes and this phone may change its settings now. */
    val canChange: Boolean = false,
    /** Why the style cannot be changed from here, when [canChange] is false. */
    val readOnlyReason: String? = null,
)

/** The reply style a project's chats show: the project's own, else the machine's. */
data class ProjectReplyStyle(
    val project: ProjectRef,
    val style: ReplyStyle,
    val isProjectOwn: Boolean,
    val canChange: Boolean,
    val readOnlyReason: String?,
)

/** Settings that live on one machine's server. */
data class MachineSettings(val defaultRuntimeMode: RuntimeModeChoice?, val defaultModel: String?)

// MARK: - New threads

/** Preserve the existing 60 UTF-16 unit budget without cutting through a character. */
internal fun initialThreadTitle(text: String): String {
    val line = text.lineSequence().first().trim()
    val limit = 60
    if (line.length <= limit) return line
    val characters = BreakIterator.getCharacterInstance(Locale.ROOT)
    characters.setText(line)
    val end = characters.preceding(limit + 1)
    return line.substring(0, end).trimEnd() + "…"
}

/** What the new thread screen sends: the project, the first message and how the thread runs. */
data class NewThreadRequest(
    val project: ProjectRef,
    val text: String,
    /** Null uses the machine's default model. */
    val model: ModelChoice? = null,
    val runtimeMode: RuntimeModeChoice = RuntimeModeChoice.ApprovalRequired,
    /** Options chosen for [model], such as reasoning effort; empty keeps the model's defaults. */
    val options: List<ModelOption> = emptyList(),
)
