package com.specwithcode.sync

/**
 * Where the phone lands, what it restores and which of a linked Persi's seats a chat shows.
 * The pure rules of the iPhone's `AppRouter` (Router.swift), so the app only keeps the
 * navigation state and asks these functions what to do with it.
 */
object PersiRouting {
    /** How long a send counts as holding its chat after it went out, so its reply can start. */
    const val SEND_SETTLE_MILLIS = 3_000L

    fun backOnToast(machine: String): String = "Persi is back on $machine"

    /** The label of the action that opens another machine's copy while this one is offline. */
    fun continueOnCoordinator(machine: String): String = "Continue on $machine's coordinator"

    // Landing

    /** Persi when it exists, otherwise the first of the person's own projects. */
    fun defaultLanding(aide: ProjectSummary?, projects: List<ProjectSummary>): ChatTarget? {
        if (aide != null && !aide.archived) return ChatTarget.Aide(aide.ref)
        val first = projects.firstOrNull { !it.archived && !it.isAutomated } ?: return null
        // Only an automatic landing may prefer a linked project. A named checkout, restored
        // chat or thread always keeps its own destination.
        val linked = first.linkedAlternatives(first.ref, projects)
        val preferred = linked.singleOrNull()
        if (preferred != null && !first.isPinned && preferred.members.any { it.isCoordinator }) return ChatTarget.Project(preferred.ref)
        return ChatTarget.Project(first.ref)
    }

    fun isValid(target: ChatTarget, state: AppState): Boolean = when (target) {
        is ChatTarget.Aide -> state.project(target.project)?.let { state.isAideSeat(target.project) && !it.archived } ?: false
        is ChatTarget.Project -> state.projects.any { it.contains(target.project) && !it.archived }
        is ChatTarget.Thread -> state.machine(target.thread.environmentId) != null
    }

    /**
     * A linked Persi's open chat stays on the seat it shows while that machine is reachable, so
     * it never changes machines under someone typing; once the machine is offline it moves to
     * the seat the phone talks to.
     */
    fun onShownSeat(target: ChatTarget, state: AppState): ChatTarget {
        if (target !is ChatTarget.Aide) return target
        val row = state.project(target.project) ?: return target
        return ChatTarget.Aide(row.aideSeat(target.project))
    }

    /** Persi opened afresh (a cold start, its row, a new chat) is on the seat the phone talks to. */
    fun onTalkSeat(target: ChatTarget, state: AppState): ChatTarget {
        if (target !is ChatTarget.Aide) return target
        val row = state.project(target.project) ?: return target
        if (row.kind != ProjectKind.Personal) return target
        return ChatTarget.Aide(row.ref)
    }

    /**
     * The chat to show at the root right now. [root] is the chat the person opened, null for
     * the default landing; [pendingRestore] the saved chat a cold start still waits for;
     * [remembered] turns a project row into the machine picked for it ([remembered]).
     */
    fun landing(root: ChatTarget?, pendingRestore: LastOpened?, state: AppState, remembered: (ChatTarget) -> ChatTarget = { it }): ChatTarget? {
        if (root != null && isValid(root, state)) return onShownSeat(root, state)
        // A saved chat shows as soon as it is in, whatever else is still loading; until then
        // the screen shows loading, not Persi.
        if (pendingRestore != null && state.isLoading) {
            val saved = pendingRestore.root
            if (saved is ChatTarget.Thread) return if (state.thread(saved.thread) != null) saved else null
            return if (isValid(saved, state)) onTalkSeat(saved, state) else null
        }
        return defaultLanding(state.aide, state.projects)?.let(remembered)
    }

    /**
     * A project opened by its row shows the machine picked last time, as on the desktop; a copy
     * opened by name stays that copy.
     */
    fun remembered(target: ChatTarget, state: AppState, defaultCoordinator: (ProjectSummary) -> ProjectRef?): ChatTarget {
        if (target !is ChatTarget.Project) return target
        val project = state.project(target.project) ?: return target
        if (project.ref != target.project) return target
        return defaultCoordinator(project)?.let { ChatTarget.Project(it) } ?: target
    }

    /**
     * The machine a project's row opens on this phone. A linked Persi's choice lives with the seat
     * the phone talks to, so the row, a restore and a new chat all follow it.
     */
    fun defaultCoordinator(project: ProjectSummary, state: AppState, picks: CoordinatorPickStore): ProjectRef? {
        if (project.isLinkedAide) {
            val ref = project.logicalProjectId?.let { state.aideSeatPicks[it] } ?: return null
            return ref.takeIf { project.contains(ref) }
        }
        return picks.pick(project)
    }

    /** Whether a machine may be made the default: one of the row's copies that the phone has reached. */
    fun canChooseCoordinator(project: ProjectSummary, ref: ProjectRef): Boolean = project.members.any { it.ref == ref && !it.isUnreached }

    /** The live Persi seat the root chat belongs to: the seat itself or one of its threads. */
    fun openAideSeat(landing: ChatTarget?, state: AppState): ProjectRef? {
        val ref = when (landing) {
            is ChatTarget.Aide -> landing.project
            is ChatTarget.Thread -> state.thread(landing.thread)?.projectRef
            else -> null
        } ?: return null
        if (!state.isAideSeat(ref) || state.project(ref)?.archived != false) return null
        return ref
    }

    /**
     * What a new chat opens: Persi with its composer focused, or the composer of the current
     * project when there is no Persi. Null closes the drawer and opens nothing.
     */
    fun newChatTarget(landing: ChatTarget?, state: AppState): ChatTarget? {
        val seat = openAideSeat(landing, state)
        // With a machine's Persi, or one of its threads, open, a new chat stays with that
        // Persi: on its machine, or for a linked one on the seat the phone talks to.
        if (seat != null) return ChatTarget.Aide(state.project(seat)?.ref ?: seat)
        val aide = state.aide
        if (aide != null && !aide.archived) return ChatTarget.Aide(aide.ref)
        if (landing != null && landing !is ChatTarget.Thread) return landing
        return state.projects.firstOrNull { !it.archived && !it.isAutomated }?.let { ChatTarget.Project(it.ref) }
    }

    /**
     * Persi's chat for a row: the seat viewed beside a thread, else the seat already at the root
     * when it is one of the row's and still reachable, else the seat the phone talks to.
     */
    fun aideChat(row: ProjectSummary, chosen: ProjectRef?, root: ChatTarget?): ChatTarget {
        if (chosen != null && row.contains(chosen)) return ChatTarget.Aide(row.aideSeat(chosen))
        if (root is ChatTarget.Aide && row.contains(root.project)) return ChatTarget.Aide(row.aideSeat(root.project))
        return ChatTarget.Aide(row.ref)
    }

    /**
     * The coordinator a thread belongs with: Persi for Persi's threads; otherwise the machine
     * picked in the switcher, the copy at the root, the phone's default, the project's active
     * coordinator, or the thread's own machine. A group's leading copy is not used: it follows
     * activity, so the chat could change machines under someone typing.
     */
    fun coordinatorOfThread(
        ref: ThreadRef,
        state: AppState,
        chosen: ProjectRef?,
        root: ChatTarget?,
        defaultCoordinator: (ProjectSummary) -> ProjectRef?,
    ): ChatTarget? {
        val projectRef = state.thread(ref)?.projectRef ?: return null
        val project = state.project(projectRef) ?: return null
        if (project.archived) return null
        if (state.isAideSeat(project.ref)) return aideChat(project, chosen, root)
        if (chosen != null && project.contains(chosen)) return ChatTarget.Project(chosen)
        if (root is ChatTarget.Project && project.contains(root.project)) return ChatTarget.Project(root.project)
        defaultCoordinator(project)?.let { return ChatTarget.Project(it) }
        project.members.firstOrNull { it.isCoordinator }?.let { return ChatTarget.Project(it.ref) }
        return ChatTarget.Project(projectRef)
    }

    /** Another machine's copy of this project whose coordinator is reachable, for "Continue on <machine>'s coordinator". */
    fun reachableOrchestrator(target: ChatTarget, state: AppState): ProjectMember? {
        if (target !is ChatTarget.Project) return null
        return state.project(target.project)?.members?.firstOrNull { it.ref != target.project && it.machineOnline }
    }

    // Restore

    enum class RestoreState { Ready, Waiting, Gone }

    /**
     * Whether a thread is still on its machine, by the machine's whole list ([listed], from
     * `AppEngine.threadLinkMachines`), so a subagent or coordinator no drawer list shows counts.
     * Null while that cannot be said yet: the machine's live list has not arrived.
     */
    fun threadExists(ref: ThreadRef, state: AppState, listed: List<ThreadLinkResolver.Machine>?): Boolean? {
        if (state.thread(ref) != null) return true
        if (state.machine(ref.environmentId) == null) return if (state.isLoading) null else false
        val machines = listed ?: state.machines.map { machine ->
            ThreadLinkResolver.Machine(
                machine.id,
                (state.threadsByProject.values.flatten() + state.recentThreads)
                    .filter { it.ref.environmentId == machine.id }
                    .map { ThreadLinkResolver.Thread(it.ref.threadId, it.title, false) },
            )
        }
        val thread = machines.firstOrNull { it.environmentId == ref.environmentId }?.threads?.firstOrNull { it.id == ref.threadId }
        if (thread != null) return !thread.isDeleted
        return if (ref.environmentId in state.unloadedShells) null else false
    }

    /** A saved project or Persi waits for loading to end; a saved thread, for its machine to say whether it is still there. */
    fun restoreState(target: ChatTarget, state: AppState, exists: (ThreadRef) -> Boolean?): RestoreState {
        if (target is ChatTarget.Thread) {
            return when (exists(target.thread)) {
                true -> RestoreState.Ready
                false -> RestoreState.Gone
                null -> if (state.isLoading) RestoreState.Waiting else RestoreState.Ready
            }
        }
        if (isValid(target, state)) return RestoreState.Ready
        return if (state.isLoading) RestoreState.Waiting else RestoreState.Gone
    }

    /** What one restore attempt does ([restoreStep]). */
    sealed interface RestoreStep {
        /** Nothing can be said yet: keep the saved chat and try again when the model changes. */
        data object Wait : RestoreStep

        /**
         * The restore is over. [open] goes to the root (as navigation that is not the person's),
         * then [push] on top of it; then [store] says what happens to the saved place.
         */
        data class Done(val open: ChatTarget? = null, val push: ThreadRef? = null, val store: StoreAction = StoreAction.SavePlace) : RestoreStep
    }

    enum class StoreAction {
        /** Save the place now shown ([lastOpenedToSave]). */
        SavePlace,

        /** The saved chat is gone: clear it. */
        Forget,

        /** Its machine's list has not arrived: keep it for the next launch. */
        Keep,
    }

    /**
     * Opens the saved chat as soon as the model can back it, then the thread on top of it once
     * that thread's machine can say whether it is still there. A chat or thread that is gone is
     * forgotten, so the default landing shows; one whose machine's list has not arrived is kept
     * for the next launch. The person opening the drawer or a sheet meanwhile ends the restore
     * and leaves the saved place as it is.
     */
    fun restoreStep(saved: LastOpened, root: ChatTarget?, state: AppState, drawerOrSheetOpen: Boolean, exists: (ThreadRef) -> Boolean?): RestoreStep {
        if (drawerOrSheetOpen) return RestoreStep.Done(store = StoreAction.Keep)
        var open: ChatTarget? = null
        val talk = onTalkSeat(saved.root, state)
        if (root != talk) {
            when (restoreState(saved.root, state, exists)) {
                RestoreState.Waiting -> return RestoreStep.Wait
                RestoreState.Gone -> {
                    val machine = saved.root.environmentId
                    val forget = state.machine(machine) == null || machine !in state.unloadedShells
                    return RestoreStep.Done(store = if (forget) StoreAction.Forget else StoreAction.Keep)
                }
                RestoreState.Ready -> open = talk
            }
        }
        var push: ThreadRef? = null
        val thread = saved.thread
        if (thread != null && saved.root != ChatTarget.Thread(thread)) {
            when (exists(thread)) {
                null -> if (state.isLoading) return RestoreStep.Wait else push = thread
                false -> Unit
                true -> push = thread
            }
        }
        return RestoreStep.Done(open, push)
    }

    /**
     * What to save as the last place: the root chat and the thread on top of it. With no root, a
     * thread on top is saved over the default landing it was opened from; the default landing
     * alone saves null, since a cold start lands there anyway. Save nothing while a restore
     * still waits, so it is never lost to a half-loaded screen.
     */
    fun lastOpenedToSave(root: ChatTarget?, threadOnTop: ThreadRef?, state: AppState): LastOpened? {
        if (root != null) return LastOpened(root, threadOnTop)
        threadOnTop ?: return null
        val landing = defaultLanding(state.aide, state.projects)
        return landing?.let { LastOpened(it, threadOnTop) } ?: LastOpened(ChatTarget.Thread(threadOnTop), null)
    }

    // A linked Persi's seat

    /**
     * Someone is in the middle of something on a seat: text or pictures wait in its composer, a
     * send is on its way out (for [SEND_SETTLE_MILLIS] after), pictures are still being read, or
     * a reply is running or queued there.
     */
    data class SeatHold(
        val draft: String? = null,
        val attachments: Int = 0,
        val sendsInFlight: Int = 0,
        val photoBatches: Int = 0,
        val running: Boolean = false,
        val queued: Int = 0,
    ) {
        val holds: Boolean get() = draft?.any { !it.isWhitespace() } == true || attachments > 0 || sendsInFlight > 0 || photoBatches > 0 || running || queued > 0
    }

    /**
     * The chosen machine a chat on [shown] goes back to now: it is connected again and nothing
     * holds the chat on the seat that stood in for it.
     */
    fun aideReturnSeat(row: ProjectSummary, shown: ProjectRef, state: AppState, holds: (ProjectRef) -> Boolean): ProjectRef? {
        val link = row.logicalProjectId ?: return null
        val pick = row.aideReturnSeat(shown, state.aideSeatPicks[link]) ?: return null
        return if (holds(shown)) null else pick
    }

    /** The result of [settleAideSeat]: the new root and chosen seat, and a toast when Persi went back. */
    data class SeatSettle(val root: ChatTarget?, val chosen: ProjectRef?, val toast: String? = null)

    /**
     * Keeps a linked Persi beside an open thread on the seat it shows from the moment the thread
     * opens, so a chosen machine coming back does not change the column under someone typing.
     * [beside] is the coordinator beside the open thread; [threadOpen] whether any thread is on
     * screen. Returns the new chosen seat.
     */
    fun pinAideSeatBesideThread(chosen: ProjectRef?, beside: ChatTarget?, threadOpen: Boolean, state: AppState, pendingRestore: LastOpened?): ProjectRef? {
        if (pendingRestore != null || state.isLoading) return chosen
        if (chosen != null) {
            // The pin ends with the thread it was beside: once no thread is open, or the open one
            // is a project's, Persi opens on the seat it talks to.
            if (state.project(chosen)?.isLinkedAide != true) return chosen
            if (beside is ChatTarget.Project || !threadOpen) return null
            return chosen
        }
        if (beside !is ChatTarget.Aide || state.project(beside.project)?.isLinkedAide != true) return null
        return beside.project
    }

    /**
     * Makes the seat a linked Persi shows the root. The chat stays on its seat while that machine
     * is reachable; once it is offline the chat shows the seat that answers, and it goes back to
     * the machine chosen on this phone when that one is connected again. Call it when Persi's
     * rows change and when a hold on the seat ends, never while the app is in the background,
     * and apply the root without counting it as navigation. [chosen] should already be pinned
     * ([pinAideSeatBesideThread]); [landing] is what `landing` returns for [root].
     */
    fun settleAideSeat(root: ChatTarget?, chosen: ProjectRef?, landing: ChatTarget?, state: AppState, pendingRestore: LastOpened?, holds: (ProjectRef) -> Boolean): SeatSettle {
        var nextChosen = chosen
        if (chosen != null) {
            val row = state.project(chosen)
            if (row != null && row.isLinkedAide) {
                val seat = aideReturnSeat(row, chosen, state, holds) ?: row.aideSeat(chosen)
                if (seat != chosen) nextChosen = seat
            }
        }
        if (pendingRestore != null || state.isLoading || landing !is ChatTarget.Aide) return SeatSettle(root, nextChosen)
        val shown = landing.project
        val row = state.project(shown)
        if (row == null || !row.isLinkedAide) return SeatSettle(root, nextChosen)
        val back = aideReturnSeat(row, shown, state, holds)
        val seat = back ?: shown
        if (root == ChatTarget.Aide(seat)) return SeatSettle(root, nextChosen)
        val machine = back?.let { ref -> row.members.firstOrNull { it.ref == ref }?.machineLabel }?.takeIf { it.isNotEmpty() }
        return SeatSettle(ChatTarget.Aide(seat), nextChosen, machine?.let(::backOnToast))
    }

    /** Whether a move back to the chosen machine is waiting on a hold; its end settles the seat again. */
    fun aideReturnIsHeld(root: ChatTarget?, chosen: ProjectRef?, state: AppState, holds: (ProjectRef) -> Boolean): Boolean {
        val seats = listOfNotNull((root as? ChatTarget.Aide)?.project, chosen)
        return seats.any { shown ->
            val row = state.project(shown) ?: return@any false
            val link = row.logicalProjectId ?: return@any false
            row.aideReturnSeat(shown, state.aideSeatPicks[link]) != null && holds(shown)
        }
    }
}

/**
 * Linked projects in the same repository place as [current], for "Linked project in this
 * repository". Navigation only: these projects keep their own settings, drafts and history.
 */
fun ProjectSummary.linkedAlternatives(current: ProjectRef, projects: List<ProjectSummary>): List<ProjectSummary> {
    if (logicalProjectId != null || isAutomated || archived) return emptyList()
    val place = repositoryPlaces[current] ?: return emptyList()
    return projects.filter { other ->
        other.logicalProjectId != null && !other.isAutomated && !other.archived &&
            other.members.any { it.isLinked && other.repositoryPlaces[it.ref] == place }
    }
}
