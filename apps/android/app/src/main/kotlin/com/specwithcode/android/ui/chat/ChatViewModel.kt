package com.specwithcode.android.ui.chat

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.specwithcode.sync.AccessAnswer
import com.specwithcode.sync.AccessRequestRow
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.ApprovalDecision
import com.specwithcode.sync.ChatSession
import com.specwithcode.sync.ChatState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CanonicalState
import com.specwithcode.sync.CoordinatorButtonLabel
import com.specwithcode.sync.CoordinatorPickStore
import com.specwithcode.sync.CoordinatorSwitcher
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectSettingsDraft
import com.specwithcode.sync.SyncError
import com.specwithcode.sync.TeamRulesNotice
import com.specwithcode.sync.machinesAwaitingApproval
import com.specwithcode.sync.thisPhoneLine
import com.specwithcode.sync.linkedAlternatives
import com.specwithcode.android.app.InMemorySettingsStore
import com.specwithcode.android.app.RecentModels
import com.specwithcode.sync.ComposerModel
import com.specwithcode.sync.IncrementRead
import com.specwithcode.sync.IncrementProgress
import com.specwithcode.sync.IncrementRules
import com.specwithcode.sync.ModelChoice
import com.specwithcode.sync.ModelDraft
import com.specwithcode.sync.RuntimeModeChoice
import com.specwithcode.sync.ThreadSummary
import com.specwithcode.sync.WithheldOutput
import com.specwithcode.wire.ModelOption
import com.specwithcode.android.app.TimelineDetailPrefs
import com.specwithcode.android.app.TimelineDetailState
import com.specwithcode.sync.OutgoingImage
import com.specwithcode.sync.ProjectReplyStyle
import com.specwithcode.sync.ReplyStyle
import com.specwithcode.sync.ThreadAction
import com.specwithcode.sync.TimelineDetail
import com.specwithcode.sync.TranscriptFolding
import com.specwithcode.sync.TranscriptAttachment
import com.specwithcode.sync.TranscriptRow
import com.specwithcode.android.app.ChatDraft
import com.specwithcode.android.app.ComposerDrafts
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.Job
import kotlin.coroutines.cancellation.CancellationException
import com.specwithcode.android.ui.components.markdown.MarkdownThreadLink
import com.specwithcode.sync.continuePersonalConversation
import com.specwithcode.sync.previewPersonalConversation
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.openThreadLink

/** What the chat screen draws. */
data class ChatUi(
    val chat: ChatState,
    val draft: String = "",
    /** The last field edit [draft] includes, so the field can tell a stale draft from a newer one. */
    val draftEdit: Long = 0,
    /** Approval and access requests with an answer on its way. */
    val busyRequests: Set<String> = emptySet(),
    /** The last action that failed, shown above the composer. */
    val error: String? = null,
    val sending: Boolean = false,
    /** The rows drawn: [chat]'s rows folded to [detail]. */
    val rows: List<TranscriptRow> = chat.rows,
    /** The Show level this chat uses: its own, else this phone's default. */
    val detail: TimelineDetail = TimelineDetail.Default,
    /** This chat has its own Show level ("This thread"). */
    val ownDetail: Boolean = false,
    /** The level every other thread shows. */
    val defaultDetail: TimelineDetail = TimelineDetail.Default,
    /** How the project's agents reply; null when the chat has no project or its machine has not said. */
    val replyStyle: ProjectReplyStyle? = null,
    /** A reply style change is on its way. */
    val savingReplyStyle: Boolean = false,
    /** The model chip and picker; null for a coordinator or Persi chat. */
    val composer: ComposerModel? = null,
    /** Models picked on this phone, newest first. */
    val recentModelIds: List<String> = emptyList(),
    /** The bound SpecWeave increment, for the pill; null until read or when none is bound. */
    val increment: IncrementProgress? = null,
    /** Withheld tool output asked for, by row id. */
    val withheld: Map<String, WithheldView> = emptyMap(),
    /** Photos waiting to be sent, above the composer. */
    val photos: List<OutgoingImage> = emptyList(),
    /** Photos still being prepared; Send waits for them. */
    val preparingPhotos: Int = 0,
    val dictation: SpeechDictation.Phase = SpeechDictation.Phase.Idle,
    /** Why dictation stopped or could not start. */
    val dictationError: String? = null,
    /** Dictation is off because the microphone permission was refused: the notice offers Settings. */
    val microphoneDenied: Boolean = false,
    /** The chat this is; null only in previews. */
    val target: ChatTarget? = null,
    /** A coordinator model change is being saved. */
    val savingModel: Boolean = false,
    /** The machine waiting to allow this phone, by name, when this chat's machine is one. */
    val approvalMachine: String? = null,
    /** This chat's machine as the machine list shows it; null when it is not paired. */
    val machineSummary: MachineSummary? = null,
    /** Another machine's copy of this project whose coordinator is reachable, for "Continue on …". */
    val reachable: ProjectMember? = null,
    /** "<chosen> is offline, Persi is answering from <answering>" for a linked Persi's stand-in. */
    val standInLine: String? = null,
    /** Machines waiting for their owner to allow this phone, for the approval wait. */
    val waitingMachines: List<MachineSummary> = emptyList(),
    /** "This phone: <name> · <id>" under an approval code. */
    val thisPhoneLine: String? = null,
    /** Agents at work under this chat: a coordinator's threads, a thread's subagents. */
    val workingAgents: Int = 0,
    /** Sends on their way out, and for a moment after, so their reply can start. */
    val sendsInFlight: Int = 0,
) {
    /** What Team rules say about this chat, with the way down when the phone can take it. */
    val teamRulesNotice: TeamRulesNotice? get() = chat.teamRulesNotice

    /** The notice above the composer about this chat's machine. */
    val connectionNotice: ConnectionNotice?
        get() = target?.let { ChatConnection.notice(it, chat, machineSummary, reachable, standInLine) }

    /** The coordinator button beside the composer, for a coordinator or Persi chat. */
    val coordinatorLabel: CoordinatorButtonLabel? get() = if (target is ChatTarget.Thread || target == null) null else CoordinatorButtonLabel.of(chat)

    /** Whether something keeps this chat on the seat it shows: words or photos waiting, a send going out, a reply running. */
    val seatHold: PersiRouting.SeatHold
        get() = PersiRouting.SeatHold(
            draft = draft,
            attachments = photos.size,
            sendsInFlight = sendsInFlight + if (sending) 1 else 0,
            photoBatches = preparingPhotos,
            running = showsRunning,
            queued = chat.queuedCount,
        )

    /** Whether the model chip shows above the composer. */
    val showsModelOptions: Boolean get() = composer?.showsOptions(chat.sendBlockedReason != null) == true && chat.machineOnline

    /** Why sending is off, in the line above the field. Typing and the mic stay on, so the draft is kept. */
    val composerLine: String?
        get() = ComposerRules.line(
            savingModel = savingModel,
            machineOnline = chat.machineOnline,
            sendBlockedReason = chat.sendBlockedReason,
            preparingPhotos = preparingPhotos > 0,
            settling = chat.machineSettling,
            approvalMachine = approvalMachine,
        )

    /** Text or pictures wait in the composer, including photos still being prepared. */
    val hasDraft: Boolean get() = draft.isNotBlank() || photos.isNotEmpty() || preparingPhotos > 0

    /** Nothing to send: no text and no photo. */
    val isEmpty: Boolean get() = draft.isBlank() && photos.isEmpty()

    /** Send is on when there is text or a photo and nothing blocks it. */
    val canSend: Boolean get() = !isEmpty && composerLine == null && !sending && chat.loadError == null

    /** Attach is off while sending is blocked; the mic never is. */
    val canAttach: Boolean get() = chat.sendBlockedReason == null && chat.loadError == null && !sending

    val isDictating: Boolean get() = dictation != SpeechDictation.Phase.Idle

    /** Content from the cache is not running, whatever its last run said. */
    val showsRunning: Boolean get() = chat.isRunning && !chat.isStale

    /** Stop takes Send's place while a run works and the field is empty; typing brings Send back to queue. */
    val showsStop: Boolean get() = ComposerRules.showsStop(chat.isRunning, chat.isStale, isEmpty)

    /** The predicted next prompt, offered while the field is empty and the chat idle. */
    val suggestion: String?
        get() = chat.promptSuggestion?.takeIf { !chat.isStale && isEmpty && !chat.isRunning && composerLine == null && it.isNotBlank() }

    /** The dismissable notice above the composer: a failed action, then why dictation stopped. */
    val notice: String? get() = error ?: dictationError

    /** The notice is one the person can dismiss. */
    val noticeDismissable: Boolean get() = notice != null

    /** "Change model" beside a usage limit: only while the machine is online and a model can be chosen. */
    val canChangeModel: Boolean
        get() = chat.machineOnline && !savingModel &&
            (chat.canEditCoordinatorModel || (composer?.canChooseModel == true && chat.sendBlockedReason == null))

    val composerHint: String get() = ComposerRules.placeholder(target, showsRunning)

    /** Typing dots under the rows: a run works and nothing streams into the last row yet. */
    val showsTyping: Boolean get() = TranscriptFolding.showsTyping(rows, chat.isRunning, chat.isStale)

    /** Access requests waiting for an answer here, oldest first; the newest is answered above the composer. */
    val pendingAccesses: List<AccessRequestRow>
        get() = chat.rows.mapNotNull { (it.kind as? TranscriptRow.Kind.Access)?.request?.takeIf { r -> r.awaitsAnswerHere } }
}

/** Something the chat screen shows once: a toast, or leaving a thread that is gone. */
sealed interface ChatEvent {
    data class Toast(val text: String) : ChatEvent
    data object Leave : ChatEvent
}

/** The composer's rules, kept apart from Compose so they can be tested. Ported from the iPhone `ChatView` and `ComposerBar`. */
internal object ComposerRules {
    /**
     * The line above the field, in the iPhone's order: a model being saved, then (online) why
     * sending is blocked or that photos are still being prepared, then a machine still on its
     * first attempt, then a machine waiting to allow this phone, else an unavailable machine.
     */
    fun line(
        savingModel: Boolean,
        machineOnline: Boolean,
        sendBlockedReason: String?,
        preparingPhotos: Boolean,
        settling: Boolean,
        approvalMachine: String?,
    ): String? = when {
        savingModel -> "Saving model…"
        machineOnline -> sendBlockedReason ?: if (preparingPhotos) "Preparing photos…" else null
        settling -> "Connecting…"
        approvalMachine != null -> "Waiting for $approvalMachine to allow this phone. Your draft is kept."
        else -> "Machine unavailable. Your draft is kept."
    }

    fun showsStop(running: Boolean, stale: Boolean, empty: Boolean): Boolean = running && !stale && empty

    /**
     * The mic stands where Send does while there is nothing to send and no Stop, as the iPhone's
     * `micIsMain`. A dictation that began there keeps it ([held]), even if a reply starts or words
     * arrive meanwhile, so the button that stops it never moves under the finger.
     */
    fun micIsMain(hasMic: Boolean, held: Boolean, empty: Boolean, showsStop: Boolean): Boolean =
        hasMic && (held || (empty && !showsStop))

    /** Whether the mic keeps the main slot as dictation starts or stops: only one begun there. */
    fun micHeld(listening: Boolean, micIsMain: Boolean): Boolean = listening && micIsMain

    /**
     * "Queue a message…" while a run works; otherwise what this kind of chat is for, as the
     * iPhone's `ChatView.placeholder`. A coordinator in the column beside a thread, with more than
     * one machine to choose from, says whose it is; a thread beside the sidebar names where it works.
     */
    fun placeholder(
        target: ChatTarget?,
        running: Boolean,
        besideCoordinator: Boolean = false,
        coordinatorChoices: Int = 0,
        machine: String = "",
        sidebarVisible: Boolean = false,
    ): String = when {
        running -> "Queue a message…"
        target is ChatTarget.Aide -> "Ask Persi anything…"
        target is ChatTarget.Project ->
            if (besideCoordinator && coordinatorChoices > 1 && machine.isNotEmpty()) "Message the coordinator on $machine…" else "Message the coordinator…"
        target is ChatTarget.Thread && sidebarVisible && machine.isNotEmpty() -> "Work on $machine"
        else -> "Message…"
    }

    /**
     * The local banner for a failed send: none when the chat already shows the failure as its
     * last error, as the iPhone shows one error banner. A send refused before it began has no
     * last error, so its reason shows here.
     */
    fun sendFailureNotice(sessionError: String?, failure: String): String? = if (sessionError != null) null else failure

    /** A reader scrolled up keeps their place when sending with the keyboard up. */
    fun followsSend(nearBottom: Boolean, composerFocused: Boolean): Boolean = nearBottom || !composerFocused

    /**
     * What a key pressed in the field does, as the iPhone's `ComposerBar`. Only a hardware
     * keyboard reports key presses there: its Enter sends and Shift+Enter adds a line. Ctrl+Enter,
     * or Meta+Enter on ChromeOS and Mac keyboards, is the iPhone's Command+Return and sends too.
     * Any other chord is left to the field. Escape takes focus out of the field. A key a software
     * keyboard sends ([soft]) is left to the field, so its Enter adds a line.
     */
    /**
     * Whether a key came from an on-screen keyboard or another virtual source rather than a
     * physical keyboard. An input method or an accessibility service may send its own Enter
     * without [android.view.KeyEvent.FLAG_SOFT_KEYBOARD]; it still comes from the virtual keyboard
     * device, or from a device Android calls virtual ([deviceIsVirtual]; null when Android does
     * not know the device). Only a physical keyboard's Enter sends, as on the iPhone.
     */
    fun isSoftKey(flags: Int, deviceId: Int, deviceIsVirtual: Boolean?): Boolean =
        (flags and android.view.KeyEvent.FLAG_SOFT_KEYBOARD) != 0 ||
            deviceId == android.view.KeyCharacterMap.VIRTUAL_KEYBOARD ||
            deviceIsVirtual != false

    fun keyAction(key: ComposerKey, shift: Boolean, ctrl: Boolean, alt: Boolean, meta: Boolean, soft: Boolean = false): ComposerKeyAction {
        if (soft) return ComposerKeyAction.None
        return when (key) {
            ComposerKey.Escape -> ComposerKeyAction.LeaveField
            ComposerKey.Enter -> {
                val command = ctrl != meta
                val chord = shift || alt || ctrl || meta
                if (!chord || (command && !shift && !alt)) ComposerKeyAction.Send else ComposerKeyAction.None
            }
            ComposerKey.Other -> ComposerKeyAction.None
        }
    }
}

/** The keys the composer's field answers itself. */
enum class ComposerKey { Enter, Escape, Other }

/** What a key in the composer's field does: send (when there is something to send), leave the field, or nothing. */
enum class ComposerKeyAction { Send, LeaveField, None }

/** A withheld tool output the person asked to see. */
sealed interface WithheldView {
    data object Loading : WithheldView
    data class Loaded(val text: String) : WithheldView
    data class Failed(val message: String) : WithheldView
}

/**
 * One open conversation. Opens its [ChatSession] for as long as the screen lives and turns
 * composer and card actions into engine calls.
 */
/** A machine checked for "Continue on another machine": what would be copied, and the draft then. */
data class PersonalSelection(
    val machine: ProjectMember,
    val preview: com.specwithcode.sync.PersonalContinuationPreview,
    val draft: com.specwithcode.sync.PersonalConversationDraft,
)

/** The continuation sheet's step: a checked machine, the work in progress, a problem, or the topic it made. */
data class PersonalStep(
    val selection: PersonalSelection? = null,
    val progress: String? = null,
    val problem: String? = null,
    /** The new topic and a toast; the sheet opens it once. */
    val done: Pair<ThreadRef, String?>? = null,
)

class ChatViewModel(
    private val model: AppModel,
    val target: ChatTarget,
    /** The Show levels; tests pass their own, the app passes the one Settings uses. */
    private val detailPrefs: TimelineDetailPrefs = TimelineDetailPrefs(InMemorySettingsStore()),
    /** Models picked on this phone; the app passes the one it saves. */
    private val recentModels: RecentModels = RecentModels(InMemorySettingsStore()),
    /** The recognizer behind the mic; the app passes Android's, tests a fake. */
    speech: () -> SpeechEngine = { UnavailableSpeechEngine },
    /** The mic's language from Settings, read at each start; "" follows the phone. */
    private val dictationLanguage: () -> String = { "" },
    /** Every chat's unsent words, photos and model picks; the app passes the one that outlives this screen. */
    private val drafts: ComposerDrafts = ComposerDrafts(),
    /** Each project's "Default on this phone" coordinator; the app passes the one it keeps. */
    private val coordinatorPicks: CoordinatorPickStore = CoordinatorPickStore(),
    /** Every chat's sends still going out; the app passes the one its Persi seat watcher reads. */
    private val sendsInFlight: com.specwithcode.android.app.SendsInFlight = com.specwithcode.android.app.SendsInFlight(),
) : ViewModel() {
    private val session: ChatSession = model.session(target)
    private val local = MutableStateFlow(Local())

    /** Where this chat's own Show level is saved. */
    val detailKey: String = TimelineDetailPrefs.key(target)

    private data class Local(
        val busy: Set<String> = emptySet(),
        val error: String? = null,
        val sending: Boolean = false,
        /** Fold rows the person opened. View state only. */
        val expandedFolds: Set<String> = emptySet(),
        val savingReplyStyle: Boolean = false,
        val increment: IncrementProgress? = null,
        val withheld: Map<String, WithheldView> = emptyMap(),
        val preparingPhotos: Int = 0,
        val savingModel: Boolean = false,
        val sendsInFlight: Int = 0,
    )

    /** This chat's draft, which belongs to [drafts] and outlives the screen. */
    private val draft: ChatDraft get() = drafts[target]

    private fun updateDraft(change: (ChatDraft) -> ChatDraft) = drafts.update(target, change)

    private val events = Channel<ChatEvent>(Channel.BUFFERED)

    /** Toasts and leaving, each shown once. */
    val chatEvents: Flow<ChatEvent> = events.receiveAsFlow()

    private val dictation = SpeechDictation(viewModelScope, makeEngine = speech)

    /** Run before the mic starts: the screen sets it to end a Talk turn that listens. */
    var beforeMicrophone: () -> Unit = {}
    private val draftForDictation = DictationDraft({ draft.text }, { text -> updateDraft { it.copy(text = text) } })
    private val dictationState = combine(dictation.phase, dictation.error) { phase, error -> phase to error }

    /** The thread this chat shows and its machine's models; null for a coordinator or Persi chat. */
    private data class ThreadModels(val thread: ThreadSummary?, val choices: List<ModelChoice>)

    private val threadRef = (target as? ChatTarget.Thread)?.thread

    private fun threadModels(state: com.specwithcode.sync.AppState): ThreadModels? =
        threadRef?.let { ThreadModels(state.thread(it), state.modelChoices[it.environmentId].orEmpty()) }

    /** What the chat reads from the app state besides its session: its machine, the copies beside it and Persi's seat. */
    private data class Machine(
        val approval: String? = null,
        val summary: MachineSummary? = null,
        val reachable: ProjectMember? = null,
        val standIn: String? = null,
        val waiting: List<MachineSummary> = emptyList(),
        val thisPhone: String? = null,
        val working: Int = 0,
    )

    private data class Extras(val style: ProjectReplyStyle?, val models: ThreadModels?, val recent: List<String>, val machine: Machine)

    private val replyStyle = model.state.map { it.projectOf(target)?.let(it::replyStyle) }.distinctUntilChanged()

    private fun machine(state: com.specwithcode.sync.AppState): Machine {
        val summary = state.machine(target.environmentId)
        val approval = summary?.takeIf { it.deviceApprovalCode != null && !it.isDisconnected }?.displayName
        val working = when (val t = target) {
            is ChatTarget.Thread -> 0
            else -> state.threads((t as? ChatTarget.Aide)?.project ?: (t as ChatTarget.Project).project)
                .count { it.state == CanonicalState.Working || it.state == CanonicalState.Waiting }
        }
        return Machine(
            approval = approval,
            summary = summary,
            reachable = PersiRouting.reachableOrchestrator(target, state),
            standIn = state.aideStandInLine(target),
            waiting = machinesAwaitingApproval(state.machines),
            thisPhone = thisPhoneLine(state.thisPhoneName, state.thisPhoneShortId),
            working = working,
        )
    }

    private val extras = combine(
        replyStyle,
        model.state.map(::threadModels).distinctUntilChanged(),
        recentModels.ids,
        model.state.map(::machine).distinctUntilChanged(),
        ::Extras,
    )

    private val localAndDraft = combine(local, drafts.state.map { it[target] ?: ChatDraft() }.distinctUntilChanged()) { l, d -> l to d }

    val ui: StateFlow<ChatUi> = combine(session.state, localAndDraft, detailPrefs.state, extras, dictationState) { chat, ld, details, extras, speech ->
        build(chat, ld.first, ld.second, details, extras, speech)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, current())

    private fun build(
        chat: ChatState,
        l: Local,
        d: ChatDraft,
        details: TimelineDetailState,
        extras: Extras,
        speech: Pair<SpeechDictation.Phase, String?> = dictation.phase.value to dictation.error.value,
    ): ChatUi {
        val style = extras.style
        val detail = details.level(detailKey)
        // Content from the cache is not running, whatever its last run said.
        val running = chat.isRunning && !chat.isStale
        return ChatUi(
            chat = chat,
            draft = d.text,
            draftEdit = d.edit,
            busyRequests = l.busy,
            error = l.error,
            sending = l.sending,
            rows = TranscriptFolding.conversation(chat.rows, detail, running, l.expandedFolds, target = target),
            detail = detail,
            ownDetail = details.hasOwn(detailKey),
            defaultDetail = details.default,
            replyStyle = style,
            savingReplyStyle = l.savingReplyStyle,
            composer = extras.models?.let { ComposerModel(it.thread, it.choices, d.modelDraft) },
            recentModelIds = extras.recent,
            increment = l.increment,
            withheld = l.withheld,
            photos = d.photos,
            preparingPhotos = l.preparingPhotos,
            dictation = speech.first,
            dictationError = speech.second,
            microphoneDenied = speech.second != null && dictation.deniedMicrophone,
            target = target,
            savingModel = l.savingModel,
            approvalMachine = extras.machine.approval,
            machineSummary = extras.machine.summary,
            reachable = extras.machine.reachable,
            standInLine = extras.machine.standIn,
            waitingMachines = extras.machine.waiting,
            thisPhoneLine = extras.machine.thisPhone,
            workingAgents = if (target is ChatTarget.Thread) chat.rows.count { it.isRunningSubagent } else extras.machine.working,
            sendsInFlight = l.sendsInFlight,
        )
    }

    /** The state right now, without waiting for [ui] to catch up. */
    private fun current(): ChatUi = build(
        session.value,
        local.value,
        draft,
        detailPrefs.value,
        Extras(model.value.projectOf(target)?.let(model.value::replyStyle), threadModels(model.value), recentModels.ids.value, machine(model.value)),
    )

    /** Signs a URL for one of this chat's attachments on its machine; null when it can't be reached. */
    val attachmentSource: suspend (TranscriptAttachment) -> String? = { model.engine.attachmentURL(it, target.environmentId) }

    /** Opens a fold row, or closes it when open. */
    fun toggleFold(id: String) = local.update {
        it.copy(expandedFolds = if (id in it.expandedFolds) it.expandedFolds - id else it.expandedFolds + id)
    }

    /**
     * Picks a Show level. With "This thread" chosen it becomes this chat's own level; with
     * "Every thread" it becomes the default and this chat follows it.
     */
    fun setDetail(detail: TimelineDetail) {
        if (detailPrefs.value.hasOwn(detailKey)) detailPrefs.setThread(detailKey, detail) else detailPrefs.setDefault(detail)
    }

    /** "This thread" pins the level shown now to this chat; "Every thread" drops its own level. */
    fun setDetailForThisThread(thisThread: Boolean) {
        if (thisThread) detailPrefs.setThread(detailKey, detailPrefs.value.level(detailKey)) else detailPrefs.setThread(detailKey, null)
    }

    /** Changes how the project's agents reply, on its machine. A refusal shows above the composer. */
    fun setReplyStyle(style: ReplyStyle) {
        val shown = current().replyStyle ?: return
        if (shown.style == style && shown.isProjectOwn) return
        if (local.value.savingReplyStyle) return
        if (!shown.canChange) {
            local.update { it.copy(error = shown.readOnlyReason ?: "How agents reply can't be changed from this phone.") }
            return
        }
        local.update { it.copy(savingReplyStyle = true, error = null) }
        viewModelScope.launch {
            try {
                model.engine.setReplyStyle(style, shown.project)
                local.update { it.copy(savingReplyStyle = false) }
            } catch (error: Exception) {
                local.update { it.copy(savingReplyStyle = false, error = error.readable()) }
            }
        }
    }

    init {
        model.openSession(session)
        addCloseable { model.closeSession(session) }
        addCloseable { dictation.stop() }
        // The pill rereads as runs start and stop and as the machine comes and goes.
        if (IncrementRules.showsIncrement(target)) {
            viewModelScope.launch {
                session.state.map { it.isRunning to it.machineOnline }.distinctUntilChanged().collectLatest { (_, online) ->
                    if (online) refreshIncrement()
                }
            }
        }
    }

    /** Reads the bound increment for the pill. A failure leaves the last one shown; the sheet says why. */
    private suspend fun refreshIncrement() {
        val read = try {
            model.engine.incrementProgress(target)
        } catch (error: Exception) {
            if (error is kotlinx.coroutines.CancellationException) throw error
            return
        }
        local.update { it.copy(increment = (read as? IncrementRead.Bound)?.progress) }
    }

    /** The engine, for sheets that read and act on their own (handoff, increment). */
    val engine get() = model.engine

    /** Sample data: a handoff only simulates its continuation. */
    val isSample: Boolean get() = model.engine is com.specwithcode.sync.FixtureEngine

    /** A Persi thread stays on its machine, so it offers no handoff. */
    fun isPersonal(): Boolean {
        val ref = threadRef ?: return false
        val state = model.value
        return state.thread(ref)?.projectRef?.let(state::project)?.kind == com.specwithcode.sync.ProjectKind.Personal
    }

    // Model and options

    private fun composer(): ComposerModel? = current().composer

    /** Picks the model the next message runs on. */
    fun setModel(choice: ModelChoice) {
        val composer = composer() ?: return
        recentModels.remember(choice.id)
        updateDraft { it.copy(modelDraft = ComposerModel(composer.thread, composer.choices, it.modelDraft).settingModel(choice)) }
    }

    /** Sets one of the next model's options, sent with the next message. */
    fun setOption(id: String, value: ModelOption.Value) {
        val composer = composer() ?: return
        updateDraft { it.copy(modelDraft = ComposerModel(composer.thread, composer.choices, it.modelDraft).settingOption(id, value)) }
    }

    /** Drops the unsent pick; the next message runs on the model under it. */
    fun dropModelPick() = updateDraft { it.copy(modelDraft = it.modelDraft.copy(pick = null, options = emptyList())) }

    /** Changes the thread's access (runtime mode) on its machine. */
    fun setAccess(mode: RuntimeModeChoice) {
        val composer = composer() ?: return
        if (composer.thread?.runtimeMode == mode) return
        perform(ThreadAction.SetRuntimeMode(mode))
    }

    // Withheld output

    /** Fetches a tool output the machine left out of the transcript. */
    fun loadWithheld(rowId: String, output: WithheldOutput) {
        if (local.value.withheld[rowId] == WithheldView.Loading) return
        local.update { it.copy(withheld = it.withheld + (rowId to WithheldView.Loading)) }
        viewModelScope.launch {
            val view = try {
                WithheldView.Loaded(model.engine.withheldOutput(target, output))
            } catch (error: Exception) {
                if (error is kotlinx.coroutines.CancellationException) throw error
                WithheldView.Failed(error.readable())
            }
            local.update { it.copy(withheld = it.withheld + (rowId to view)) }
        }
    }

    /** The person typed [text]; [edit] numbers the field's edits so the field can skip drafts older than its own. */
    fun setDraft(text: String, edit: Long = -1) {
        updateDraft { it.copy(text = text, edit = if (edit >= 0) edit else it.edit) }
        if (local.value.error != null) local.update { it.copy(error = null) }
    }

    fun dismissError() {
        local.update { it.copy(error = null) }
        dictation.clearError()
    }

    /** Puts away the failed action's banner, leaving why dictation stopped. */
    fun dismissActionError() = local.update { it.copy(error = null) }

    /** Puts away why dictation stopped, leaving a failed action's banner. */
    fun dismissDictationError() = dictation.clearError()

    /** Puts away the failed send's line above the composer. */
    fun dismissLastError() = session.update { it.copy(lastError = null) }

    /** Stops the mic, as leaving the chat or covering it with another screen does. */
    fun stopDictation() = dictation.stop()

    /** "Add to draft" from a recorded memo: the words go after the draft on a new line, unsent. */
    fun appendToDraft(words: String) {
        if (words.isBlank()) return
        updateDraft { it.copy(text = if (it.text.isEmpty()) words else it.text + "\n" + words) }
    }

    /**
     * The "Recorded memo" sheet's flow for this chat (1810): the memo goes to this chat's
     * machine for analysis, and the reviewed request is sent here as a plain message.
     */
    fun recordedMemo(onDevice: com.specwithcode.android.app.voice.MemoTranscriber): com.specwithcode.sync.RecordedMemoFlow =
        com.specwithcode.sync.RecordedMemoFlow(
            remote = { data, mime, consent -> model.engine.analyzeRecording(data, mime, target, consent) },
            onDevice = { data, mime -> onDevice.transcribe(data, mime) },
            send = { words -> model.engine.send(words, target = target) },
        )

    private val memoSheet = kotlinx.coroutines.flow.MutableStateFlow<com.specwithcode.sync.RecordedMemoFlow?>(null)

    /** The open memo sheet's flow, kept across a rotation so a recording returned by the camera app still lands. */
    val memo: kotlinx.coroutines.flow.StateFlow<com.specwithcode.sync.RecordedMemoFlow?> = memoSheet

    /** Opens the memo sheet; [onDevice] must not hold an activity, since the flow outlives one. */
    fun openMemo(onDevice: com.specwithcode.android.app.voice.MemoTranscriber) {
        memoSheet.value = recordedMemo(onDevice)
    }

    fun closeMemo() {
        memoSheet.value = null
    }

    /** Shows [message] above the composer, as a failed action does. */
    fun showError(message: String) = local.update { it.copy(error = message) }

    /**
     * Prepares picked or captured photos, each with its 1-based position among the photos
     * waiting, and adds them in order. [failed] counts photos that could not even be opened.
     */
    fun addPhotos(loaders: List<suspend (index: Int) -> OutgoingImage>, failed: Int = 0) {
        if (failed > 0) {
            local.update { it.copy(error = if (failed == 1) "A photo could not be loaded. Try again." else "$failed photos could not be loaded. Try again.") }
        }
        if (loaders.isEmpty()) return
        val first = draft.photos.size + local.value.preparingPhotos
        local.update { it.copy(preparingPhotos = it.preparingPhotos + loaders.size) }
        viewModelScope.launch {
            for ((offset, load) in loaders.withIndex()) {
                val result = runCatching { load(first + offset + 1) }
                result.getOrNull()?.let { photo -> updateDraft { it.copy(photos = it.photos + photo) } }
                local.update { state ->
                    state.copy(
                        preparingPhotos = (state.preparingPhotos - 1).coerceAtLeast(0),
                        error = result.exceptionOrNull()?.let { e -> if (e is kotlinx.coroutines.CancellationException) state.error else e.readable() } ?: state.error,
                    )
                }
                result.exceptionOrNull()?.let { if (it is kotlinx.coroutines.CancellationException) throw it }
            }
        }
    }

    fun removePhoto(id: String) = updateDraft { state -> state.copy(photos = state.photos.filterNot { it.id == id }) }

    /** Starts or stops the mic. [cursor] is where the words go, in UTF-16 offsets; null puts them at the end. */
    fun toggleDictation(cursor: Int?) {
        local.update { it.copy(error = null) }
        if (dictation.phase.value == SpeechDictation.Phase.Idle) beforeMicrophone()
        dictation.toggle(language = dictationLanguage(), draft = draftForDictation, cursor = cursor)
    }

    /** The microphone permission was refused. */
    fun dictationDenied() = dictation.denied()

    private var sendCount = 0L

    /**
     * Sends the draft, the photos, and the model and options picked here. On failure all of them
     * come back so nothing chosen is lost.
     */
    fun send() {
        val current = current()
        if (!current.canSend) return
        dictation.stop()
        val text = current.draft.trim()
        val images = draft.photos
        val sendId = ++sendCount
        val outgoing = current.composer?.sending(sendId)
        updateDraft { it.copy(text = "", photos = emptyList(), modelDraft = outgoing?.draft ?: it.modelDraft) }
        local.update { it.copy(sending = true, error = null, sendsInFlight = it.sendsInFlight + 1) }
        sendsInFlight.begin(target)
        session.update { it.copy(lastError = null) }
        viewModelScope.launch {
            // The send holds a linked Persi's seat until a moment after it went out, so its reply can start there.
            try {
                sendOut(text, images, outgoing, sendId)
            } finally {
                try {
                    kotlinx.coroutines.delay(PersiRouting.SEND_SETTLE_MILLIS)
                } finally {
                    local.update { it.copy(sendsInFlight = (it.sendsInFlight - 1).coerceAtLeast(0)) }
                    sendsInFlight.end(target)
                }
            }
        }
    }

    private suspend fun sendOut(text: String, images: List<OutgoingImage>, outgoing: ComposerModel.Send?, sendId: Long) {
        kotlinx.coroutines.coroutineScope {
            try {
                if (outgoing?.selection != null) {
                    model.engine.send(text, images, target, outgoing.selection)
                } else {
                    model.engine.send(text, images, target)
                }
                local.update { it.copy(sending = false) }
            } catch (error: Exception) {
                updateDraft {
                    it.copy(
                        text = when {
                            it.text.isEmpty() -> text
                            text.isEmpty() -> it.text
                            else -> "$text\n${it.text}"
                        },
                        // Photos added while the upload ran stay, after the ones that failed to send.
                        photos = images + it.photos,
                        modelDraft = outgoing?.let { sent -> ComposerModel.restoring(it.modelDraft, sent, sendCount == sendId) } ?: it.modelDraft,
                    )
                }
                // A send that failed after it began is already the chat's one error banner.
                val shown = ComposerRules.sendFailureNotice(session.value.lastError, error.readable())
                local.update { it.copy(sending = false, error = shown) }
            }
        }
    }

    fun stop() = run { model.engine.stop(target) }

    fun respond(requestId: String, decision: ApprovalDecision) = busy(requestId) {
        model.engine.respond(requestId, target, decision)
    }

    fun answerAccess(request: AccessRequestRow, answer: AccessAnswer) = busy(request.itemId) {
        model.engine.answerAccess(request, target, answer)
    }

    /**
     * Pin, resolve, rename, archive, delete or change the runtime mode of this thread. Archive and
     * Delete leave the chat once done; Mark unread and Resolve say so in a toast.
     */
    fun perform(action: ThreadAction) {
        val thread = (target as? ChatTarget.Thread)?.thread ?: return
        run {
            model.engine.perform(action, thread)
            ChatRules.after(action)?.let { events.trySend(it) }
        }
    }

    /** Lowers the thread's access to what Team rules allow. */
    fun lowerMode(notice: TeamRulesNotice) {
        val thread = notice.thread ?: return
        val mode = notice.switchTo ?: return
        viewModelScope.launch {
            try {
                model.engine.perform(ThreadAction.SetRuntimeMode(mode), thread)
            } catch (error: Exception) {
                if (error is kotlinx.coroutines.CancellationException) throw error
                session.update { it.copy(lastError = error.readable()) }
            }
        }
    }

    /**
     * Writes the drafts now, as the chat leaves the screen. Drafts of machines no longer paired
     * go, but only once the machine list has loaded.
     */
    fun flushDrafts() {
        val state = model.value
        drafts.flush(if (state.isLoading) null else state.machines.map { it.id }.toSet())
    }

    fun reload() = model.engine.reload(session)

    /** Tries this chat's machine again now. */
    fun reconnect() = model.engine.reconnect(target.environmentId)

    /** Asks the machine for the next older page once every held row is shown. */
    fun loadEarlier() = model.engine.loadEarlier(session)

    /** The project a coordinator or Persi chat talks to; null for a thread. */
    val coordinatorProject: com.specwithcode.sync.ProjectRef? get() = when (val t = target) {
        is ChatTarget.Aide -> t.project
        is ChatTarget.Project -> t.project
        is ChatTarget.Thread -> null
    }

    // The coordinator sheet

    private val mutableCoordinatorEdit = MutableStateFlow(CoordinatorEdit())

    /** The coordinator sheet's model edit: the settings read from the machine and what is picked but not saved. */
    val coordinatorEdit: StateFlow<CoordinatorEdit> = mutableCoordinatorEdit

    /** The coordinator's model may be edited here: its machine is online and lets this phone operate it. */
    val coordinatorEditable: Boolean get() = session.value.machineOnline && session.value.canEditCoordinatorModel

    /** The sheet opened: start over, and read the coordinator's settings when they can be edited. */
    fun openCoordinatorEdit() {
        mutableCoordinatorEdit.value = CoordinatorEdit()
        if (coordinatorEditable) loadCoordinator()
    }

    /** Reads the coordinator's settings from its machine. A reload keeps the model picked here until it is saved or cancelled. */
    fun loadCoordinator() {
        val project = coordinatorProject ?: return
        if (mutableCoordinatorEdit.value.loading) return
        mutableCoordinatorEdit.update { it.copy(loading = true) }
        viewModelScope.launch {
            try {
                val latest = model.engine.reloadCoordinatorSettings(project)
                mutableCoordinatorEdit.update { it.copy(draft = latest.restoreCoordinatorEdit(it.draft?.pickedCoordinatorSelection), problem = null, needsReload = false, loading = false) }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                mutableCoordinatorEdit.update { it.copy(problem = error.readable(), loading = false) }
            }
        }
    }

    /** Stages another coordinator model; nothing is saved until Save. */
    fun pickCoordinatorModel(choice: ModelChoice) = mutableCoordinatorEdit.update { edit -> edit.copy(draft = edit.draft?.pickCoordinatorModel(choice)) }

    /** Stages one of the coordinator model's options. */
    fun setCoordinatorOption(id: String, value: ModelOption.Value) = mutableCoordinatorEdit.update { edit -> edit.copy(draft = edit.draft?.setCoordinatorOption(id, value)) }

    private val mutableCoordinatorSaves = MutableStateFlow(0)

    /**
     * How many coordinator saves went through. The sheet closes when it moves past the count it
     * opened with, so a save that ends after a rotation closes the sheet on screen then, not a
     * sheet of the screen that is gone.
     */
    val coordinatorSaves: StateFlow<Int> = mutableCoordinatorSaves

    /**
     * Saves the staged model and options against the revision read. A project changed elsewhere
     * meanwhile asks for a reload that keeps the edit. Success counts in [coordinatorSaves].
     */
    fun saveCoordinator() {
        val project = coordinatorProject ?: return
        val edit = mutableCoordinatorEdit.value
        val draft = edit.draft ?: return
        if (!edit.canSave(coordinatorEditable, local.value.savingModel)) return
        local.update { it.copy(savingModel = true) }
        viewModelScope.launch {
            try {
                model.engine.saveCoordinatorModel(draft, project)
                val name = draft.selectedChoice?.name ?: draft.pickedCoordinatorSelection?.model
                session.update { it.copy(coordinatorModel = name) }
                mutableCoordinatorEdit.value = CoordinatorEdit()
                mutableCoordinatorSaves.update { it + 1 }
            } catch (conflict: SyncError.ProjectConflict) {
                mutableCoordinatorEdit.update { it.copy(needsReload = true, problem = CoordinatorButtonLabel.CONFLICT) }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                mutableCoordinatorEdit.update { it.copy(problem = error.readable()) }
            } finally {
                local.update { it.copy(savingModel = false) }
            }
        }
    }

    /** The sheet closed without saving: the staged model goes. */
    fun closeCoordinatorEdit() {
        mutableCoordinatorEdit.value = CoordinatorEdit()
    }

    /** The machine list in the coordinator sheet, or null where there is nothing to switch. */
    fun switcherContent(state: com.specwithcode.sync.AppState): CoordinatorSwitcher.Content? {
        val current = coordinatorProject ?: return null
        val row = state.project(current) ?: return null
        if (!CoordinatorDestinations.showsSwitcher(row)) return null
        val content = CoordinatorSwitcher.content(
            project = row,
            current = current,
            projects = state.projects,
            preferred = PersiRouting.defaultCoordinator(row, state, coordinatorPicks),
            approvalCode = { state.machine(it)?.deviceApprovalCode },
            machineName = { state.machine(it)?.displayName },
            defaultOf = { PersiRouting.defaultCoordinator(it, state, coordinatorPicks) },
        )
        return content.takeIf { it.showsMembers || it.linked.isNotEmpty() }
    }

    /**
     * Carries out a choice in the coordinator sheet or a "Continue on" button: saves a default
     * or Persi's machine where the choice is one, and says where to go next.
     */
    fun coordinatorDestination(destination: CoordinatorDestination): CoordinatorDestinations.Go? {
        val current = coordinatorProject ?: (destination as? CoordinatorDestination.View)?.ref ?: return null
        return CoordinatorDestinations.resolve(destination, current, model.value, coordinatorPicks, reread = { model.value }) { ref, link -> model.engine.chooseAideSeat(ref, link) }
    }

    // Continue a personal conversation on another machine

    /** The machines this Persi conversation can continue on. */
    fun personalDestinations(): List<ProjectMember> = com.specwithcode.sync.PersonalContinuation.destinations(model.value, target)

    /** Why the conversation cannot be copied right now, or null. */
    fun personalUnavailable(source: String): String? = PersonalContinuationRules.unavailable(current(), source)

    /** The draft as it is now, checked for what cannot go to another machine. */
    fun personalDraft(chat: ChatTarget = target): com.specwithcode.sync.PersonalConversationDraft {
        val draft = drafts[chat]
        return com.specwithcode.sync.PersonalConversationDraft(draft.text, draft.photos, preparingPhotos = chat == target && local.value.preparingPhotos > 0)
    }

    suspend fun previewPersonal(destination: ProjectRef): com.specwithcode.sync.PersonalContinuationPreview =
        model.previewPersonalConversation(target, destination)

    /**
     * Copies the conversation to a new topic on [destination] and, when nothing changed meanwhile,
     * the draft too. Returns the new topic and a toast when the draft stayed here.
     */
    suspend fun continuePersonal(
        destination: ProjectMember,
        preview: com.specwithcode.sync.PersonalContinuationPreview,
        draft: com.specwithcode.sync.PersonalConversationDraft,
        source: String,
    ): Pair<ThreadRef, String?> {
        if (!PersonalContinuationRules.sameDraft(personalDraft(), draft)) {
            throw SyncError.SendBlocked("Your draft changed. Check the new draft before continuing.")
        }
        val receipt = model.continuePersonalConversation(target, destination.ref, preview)
        val next = receipt.ref
        val nextChat = ChatTarget.Thread(next)
        if (draft.isEmpty) return next to null
        if (receipt.reused) return next to "Existing topic reopened. Your original draft stayed in this chat."
        return try {
            val waiting = drafts[nextChat]
            if (waiting.modelDraft.pick != null || waiting.modelDraft.options.isNotEmpty()) throw SyncError.SendBlocked("")
            val copied = draft.copyIfUnchanged(personalDraft(), personalDraft(nextChat))
            drafts.update(nextChat) { it.copy(text = copied.text, photos = copied.photos) }
            next to null
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            next to "Topic created. The original draft stayed on $source because a draft changed."
        }
    }

    private val mutablePersonal = MutableStateFlow(PersonalStep())

    /** Where the "Continue on another machine" sheet is. Kept here, so a rotation keeps a preview and a copy in flight. */
    val personal: StateFlow<PersonalStep> = mutablePersonal

    private fun runPersonal(message: String, action: suspend () -> Unit) {
        if (mutablePersonal.value.progress != null) return
        mutablePersonal.update { it.copy(problem = null, progress = message) }
        viewModelScope.launch {
            try {
                action()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                mutablePersonal.update { it.copy(selection = null, problem = error.readable()) }
            } finally {
                mutablePersonal.update { it.copy(progress = null) }
            }
        }
    }

    /** Checks what would go to [peer], for the confirmation. */
    fun checkPersonal(peer: ProjectMember) = runPersonal("Checking ${peer.machineLabel}…") {
        val draft = personalDraft()
        val preview = previewPersonal(peer.ref)
        mutablePersonal.update { it.copy(selection = PersonalSelection(peer, preview, draft)) }
    }

    /** Copies to the machine checked last; [PersonalStep.done] then names the new topic. */
    fun confirmPersonal(source: String) {
        val chosen = mutablePersonal.value.selection ?: return
        runPersonal("Copying to ${chosen.machine.machineLabel}…") {
            val done = continuePersonal(chosen.machine, chosen.preview, chosen.draft, source)
            mutablePersonal.update { it.copy(done = done) }
        }
    }

    fun personalBack() = mutablePersonal.update { it.copy(selection = null) }

    /** The sheet closed or opened the new topic. A copy in flight keeps going and its sheet stays. */
    fun closePersonal() {
        val step = mutablePersonal.value
        if (step.progress == null || step.done != null) mutablePersonal.value = PersonalStep()
    }

    /** A URL this chat's machine signs for a picture a reply names by absolute path. */
    suspend fun hostFileURL(path: String, thumbnail: Boolean): String? = model.engine.hostFileURL(path, thumbnail, target)

    private var openingLink: Job? = null

    /**
     * Opens a `studio://thread/...` link from a reply: the thread it names on its machine, then by
     * title or the tapped link's [label]. A link that cannot open shows why above the composer.
     * A new tap replaces one still resolving.
     */
    fun openThreadLink(url: String, label: String?, onOpen: (ThreadRef) -> Unit) {
        val route = MarkdownThreadLink.route(url)
        if (route == null) {
            local.update { it.copy(error = "This thread link is invalid.") }
            return
        }
        openingLink?.cancel()
        openingLink = viewModelScope.launch {
            try {
                val ref = model.openThreadLink(route.threadId, route.environmentId, route.threadIds, route.title, label, origin = target.environmentId)
                onOpen(ref)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                local.update { it.copy(error = error.readable()) }
            }
        }
    }

    private fun run(block: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                block()
            } catch (error: Exception) {
                local.update { it.copy(error = error.readable()) }
            }
        }
    }

    private fun busy(id: String, block: suspend () -> Unit) {
        if (id in local.value.busy) return
        local.update { it.copy(busy = it.busy + id, error = null) }
        viewModelScope.launch {
            try {
                block()
                local.update { it.copy(busy = it.busy - id) }
            } catch (error: Exception) {
                local.update { it.copy(busy = it.busy - id, error = error.readable()) }
            }
        }
    }
}

internal fun Throwable.readable(): String = message?.takeIf { it.isNotBlank() } ?: "Something went wrong. Try again."
