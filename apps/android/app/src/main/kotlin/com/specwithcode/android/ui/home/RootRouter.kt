package com.specwithcode.android.ui.home

import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.setValue
import com.specwithcode.android.app.CoordinatorBesideSetting
import com.specwithcode.android.app.SidebarCollapsedSetting
import com.specwithcode.android.ui.chat.CoordinatorDestination
import com.specwithcode.android.ui.chat.CoordinatorDestinations
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CoordinatorPickStore
import com.specwithcode.sync.LastOpened
import com.specwithcode.sync.LastOpenedStore
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.PhonePreferences
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.aideSeat

/**
 * Where the phone is, in the iPhone router's terms: the chat at the root and the thread opened
 * over it. On Android the root chat sits on top of Home, so it is read from the screen on top
 * and the one under it.
 */
data class RootPlace(val root: ChatTarget, val threadOnTop: ThreadRef? = null) {
    companion object {
        /**
         * [current] is the chat on top, [previous] the chat under it (null when that is Home or
         * another screen). A thread over a chat is that chat's thread; any other chat is the root.
         */
        fun of(current: ChatTarget, previous: ChatTarget?): RootPlace {
            if (previous != null && current is ChatTarget.Thread && previous != current) return RootPlace(previous, current.thread)
            return RootPlace(current)
        }
    }
}

/**
 * What the wide layout shows: the column with the coordinator, the screen beside it, or both.
 * [Detail] is the column hidden, beside a coordinator or not ([RootRouter.sidebarCollapsed]).
 */
enum class WidePanes {
    Both, Column, Detail;

    companion object {
        /**
         * The panes menu's choices, as the iPhone's `PaneSwitch`: the detail is "Threads" when the
         * screen beside the column lists the coordinator's threads, else "Thread".
         */
        fun labels(threadsBeside: Boolean): List<Pair<WidePanes, String>> {
            val detail = if (threadsBeside) "Threads" else "Thread"
            return listOf(Column to "Coordinator only", Both to "Coordinator and ${detail.lowercase()}", Detail to "$detail only")
        }
    }
}

/** Where a switcher tap leads once its choice is kept. */
sealed interface SwitcherNav {
    /** Replace the chat on screen with [target]. */
    data class Open(val target: ChatTarget) : SwitcherNav

    data class Machine(val environmentId: String) : SwitcherNav

    /** The choice changed what the column beside the thread shows; the screen stays. */
    data object Stay : SwitcherNav
}

/** One step of the cold start ([RootRouter.coldStart]). */
sealed interface LandingStep {
    /** The model cannot back the landing yet. */
    data object Wait : LandingStep

    /** Open [open] over Home, then [push] over it. */
    data class Go(val open: ChatTarget, val push: ThreadRef? = null) : LandingStep

    /** Nothing to open: Home shows its own state. */
    data object Stay : LandingStep
}

/**
 * The phone's navigation choices that outlive a screen, as the iPhone's `AppRouter`: the landing
 * and the last opened chat after a cold start, the coordinator picked for each project, Persi's
 * seat beside a thread, the one-shot composer focus of a new chat and the wide layout's column.
 * The rules come from [PersiRouting]; this keeps the state they read. [live] is false for
 * sample data, which neither lands nor restores and saves nothing.
 */
@Stable
class RootRouter(
    val preferences: PhonePreferences,
    val live: Boolean,
    /** The time now, in milliseconds; tests move it. */
    private val clock: () -> Long = System::currentTimeMillis,
) {
    val picks = CoordinatorPickStore(preferences)
    private val lastOpened = LastOpenedStore(preferences)

    /** The chat a cold start reopens, until it is shown or given up. */
    var pendingRestore by mutableStateOf(if (live) lastOpened.load() else null)
        private set

    /** The cold start has not landed yet. */
    var landingPending by mutableStateOf(live)
        private set

    /**
     * Home's drawer is open or opening. Opened while the cold start waits, the person is choosing
     * something else: the saved chat is not restored over it, as the iPhone's `applyRestore`.
     */
    var homeDrawerOpen by mutableStateOf(false)

    /** A request for one chat's composer to take focus, why ("New chat", a thread's "Thread in …" line), and when it was made. */
    data class FocusRequest(
        val target: ChatTarget,
        val madeAtMillis: Long,
        val reason: com.specwithcode.android.ui.chat.ComposerFocusReason = com.specwithcode.android.ui.chat.ComposerFocusReason.NewChat,
    )

    /** The chat whose composer may take focus once, after "New chat" or a thread's line. Never set by a plain open. */
    var pendingFocus by mutableStateOf<FocusRequest?>(null)
        private set

    /** The machine viewed beside the open thread, picked in the column's switcher or pinned for Persi. */
    var chosenBeside by mutableStateOf<ProjectRef?>(null)

    var coordinatorBeside by mutableStateOf(CoordinatorBesideSetting.read(preferences))
        private set

    /** The column shows every project instead of the coordinator ("All projects"). */
    var showAllProjects by mutableStateOf(false)

    /**
     * The person hid the wide layout's column, as the iPhone's `isSidebarCollapsed`: "Hide sidebar"
     * in the column's header, or "Thread only" beside a coordinator. Remembered across launches in
     * [preferences], so it also outlives a rotation; "Show sidebar" in the screen's chrome ends it.
     * Opening a thread leaves it as it is.
     */
    var sidebarCollapsed by mutableStateOf(SidebarCollapsedSetting.read(preferences))
        private set

    /** The coordinator took the whole width ("Coordinator only"), until a thread opens. */
    private var detailCollapsed by mutableStateOf(false)

    /** The pane choice, over [sidebarCollapsed] and "Coordinator only", as the iPhone's `widePanes`. */
    var panes: WidePanes
        get() = if (sidebarCollapsed) WidePanes.Detail else if (detailCollapsed) WidePanes.Column else WidePanes.Both
        set(value) {
            collapseSidebar(value == WidePanes.Detail)
            detailCollapsed = value == WidePanes.Column
        }

    /** Hides ([collapsed]) or brings back the wide column. Hiding it ends "Coordinator only". */
    fun collapseSidebar(collapsed: Boolean = true) {
        if (collapsed) detailCollapsed = false
        if (sidebarCollapsed == collapsed) return
        sidebarCollapsed = collapsed
        SidebarCollapsedSetting.write(preferences, collapsed)
    }

    /** "Show sidebar": the column comes back beside the screen. */
    fun showSidebar() = collapseSidebar(false)

    /** Another thread opened: back from "All projects", and the screen beside the coordinator shows again. */
    fun threadOpened() {
        showAllProjects = false
        detailCollapsed = false
    }

    /** "Persi is back on Studio" and the like, over every screen. */
    val toast = SnackbarHostState()

    /**
     * Persi chats on screen that hold their seat (a draft, photos, a send, a reply), by the chat
     * that reports it: the same chat can be open twice on a wide screen, in the column and beside
     * it, and one closing must not clear the other's hold.
     */
    private val seatHolds = mutableStateMapOf<ChatTarget, Set<Any>>()

    /** [reporter] is the chat on screen saying whether it holds [target]'s seat. */
    fun holdSeat(target: ChatTarget, reporter: Any, held: Boolean) {
        val holders = seatHolds[target].orEmpty()
        val next = if (held) holders + reporter else holders - reporter
        if (next.isEmpty()) seatHolds.remove(target) else seatHolds[target] = next
    }

    /** Whether any chat on screen for [target] says it holds its seat. */
    fun chatHolds(target: ChatTarget): Boolean = seatHolds[target]?.isNotEmpty() == true

    /**
     * What survives a rotation or the process being stopped in the background: whether the cold
     * start already landed (so Home is not left again for Persi), the column's choices and
     * Persi's seat beside a thread. The rest, the hidden column too, is read again from [preferences].
     */
    private fun snapshot(): ArrayList<Any?> = arrayListOf(
        landingPending, pendingRestore == null, showAllProjects, if (detailCollapsed) WidePanes.Column.name else WidePanes.Both.name,
        chosenBeside?.environmentId, chosenBeside?.projectId,
        keptUntilMoved?.let { LastOpenedStore.encode(LastOpened(it, null)) },
    )

    private fun restore(saved: List<Any?>) {
        landingPending = saved.getOrNull(0) as? Boolean ?: landingPending
        if (saved.getOrNull(1) == true) pendingRestore = null
        showAllProjects = saved.getOrNull(2) as? Boolean ?: false
        // The hidden column is the phone's preference, read when the router was made.
        detailCollapsed = !sidebarCollapsed && saved.getOrNull(3) == WidePanes.Column.name
        val environment = saved.getOrNull(4) as? String
        val project = saved.getOrNull(5) as? String
        chosenBeside = if (environment != null && project != null) ProjectRef(environment, project) else null
        keptUntilMoved = (saved.getOrNull(6) as? String)?.let { LastOpenedStore.decode(it)?.root }
    }

    companion object {
        fun saver(preferences: PhonePreferences, live: Boolean): Saver<RootRouter, ArrayList<Any?>> = Saver(
            save = { it.snapshot() },
            restore = { saved -> RootRouter(preferences, live).apply { restore(saved) } },
        )
    }

    fun keepCoordinatorBeside(on: Boolean) {
        coordinatorBeside = on
        CoordinatorBesideSetting.write(preferences, on)
    }

    fun defaultCoordinator(project: ProjectSummary, state: AppState): ProjectRef? = PersiRouting.defaultCoordinator(project, state, picks)

    /**
     * What a row, a search result or a new chat opens: a project on the machine picked for it,
     * Persi on the seat the phone talks to. A copy opened by name stays that copy.
     */
    fun opening(target: ChatTarget, state: AppState): ChatTarget {
        // A chat opened at the root ends the copy viewed in the column, as the iPhone's `openExact`.
        if (target !is ChatTarget.Thread) chosenBeside = null
        return PersiRouting.onTalkSeat(PersiRouting.remembered(target, state) { defaultCoordinator(it, state) }, state)
    }

    /** "New chat": Persi on the seat the phone talks to, else the current project; its composer takes focus once. */
    fun newChat(root: ChatTarget?, state: AppState): ChatTarget? {
        val target = PersiRouting.newChatTarget(root, state) ?: return null
        return opening(target, state).also { pendingFocus = FocusRequest(it, clock()) }
    }

    /**
     * Whether [target]'s chat should answer a focus request now; [focusTaken] ends it either way.
     * The chat decides with [ComposerFocusPolicy][com.specwithcode.android.ui.chat.ComposerFocusPolicy],
     * since it knows its width and whether the conversation has history.
     */
    fun focuses(target: ChatTarget): Boolean = pendingFocus?.target == target

    /** Whether the request for [target] is still young enough to act on. */
    fun focusIsFresh(target: ChatTarget): Boolean {
        val request = pendingFocus?.takeIf { it.target == target } ?: return false
        return com.specwithcode.android.ui.chat.ComposerFocusPolicy.isFresh(request.madeAtMillis, clock())
    }

    /** Why [target]'s composer is asked to take focus; null when it is not. */
    fun focusReason(target: ChatTarget): com.specwithcode.android.ui.chat.ComposerFocusReason? =
        pendingFocus?.takeIf { it.target == target }?.reason

    /**
     * A thread's "Thread in …" line went back to its [coordinator]. Its composer is only asked:
     * without a hardware keyboard the chat declines, as on the iPhone.
     */
    fun coordinatorLineOpened(coordinator: ChatTarget) {
        pendingFocus = FocusRequest(coordinator, clock(), com.specwithcode.android.ui.chat.ComposerFocusReason.ThreadLine)
    }

    fun focusTaken(target: ChatTarget) {
        if (pendingFocus?.target == target) pendingFocus = null
    }

    /**
     * The drawer opened over the chat, or the person went to another screen: navigation is for
     * reading, so no focus still on its way outlives it, as the iPhone's `dismissKeyboards`.
     */
    fun dismissFocusRequest() {
        pendingFocus = null
    }

    /**
     * The cold start, run while Home is the only screen ([onHomeOnly]): the saved chat once the
     * model backs it, then its thread; otherwise Persi, or the first project. Anything the
     * person opens first ends it and leaves the saved chat for the next launch.
     */
    fun coldStart(state: AppState, onHomeOnly: Boolean, exists: (ThreadRef) -> Boolean? = { PersiRouting.threadExists(it, state, null) }): LandingStep {
        if (!landingPending) return LandingStep.Stay
        // The drawer opened during the wait: nothing lands over it, and the saved place stays on
        // the phone for the next launch, as PersiRouting.restoreStep keeps it.
        if (homeDrawerOpen) {
            landingPending = false
            pendingRestore = null
            return LandingStep.Stay
        }
        if (!onHomeOnly) {
            landingPending = false
            pendingRestore = null
            return LandingStep.Stay
        }
        val remembered = { target: ChatTarget -> opening(target, state) }
        val saved = pendingRestore
        if (saved != null) {
            when (val step = PersiRouting.restoreStep(saved, null, state, false, exists)) {
                PersiRouting.RestoreStep.Wait -> return LandingStep.Wait
                is PersiRouting.RestoreStep.Done -> {
                    pendingRestore = null
                    if (step.store == PersiRouting.StoreAction.Forget) lastOpened.save(null)
                    val open = step.open ?: PersiRouting.landing(null, null, state, remembered)
                    // The default landing is not the person's navigation: a place kept for the
                    // next launch stays saved until they go somewhere else.
                    if (step.store == PersiRouting.StoreAction.Keep && step.open == null) keptUntilMoved = open
                    landingPending = false
                    return if (open == null) LandingStep.Stay else LandingStep.Go(open, step.push)
                }
            }
        }
        val landing = PersiRouting.landing(null, null, state, remembered)
        // Persi known from the cache shows at once; a project waits until every machine answered,
        // so Persi arriving a moment later is not hidden behind it.
        if (landing is ChatTarget.Aide || (landing != null && !state.isLoading)) {
            landingPending = false
            return LandingStep.Go(landing)
        }
        if (state.isLoading) return LandingStep.Wait
        landingPending = false
        return LandingStep.Stay
    }

    /**
     * Whether [target], shown directly over Home ([overHome]), stands for the iPhone's root chat.
     * On the iPhone the landing chat replaces the root, so no Back leads from it to a list of
     * chats: Back leaves the app and its menu opens the drawer. On live data, once the cold start
     * has landed, a coordinator's or Persi's chat over Home is that root, whether the landing or
     * a drawer row put it there. Sample data starts on Home and never lands, so there Home stays
     * the first screen, and a thread over Home always goes back to it.
     */
    fun isRootChat(target: ChatTarget, overHome: Boolean): Boolean =
        live && !landingPending && overHome && target !is ChatTarget.Thread

    /** Where the phone goes once a project is archived from its settings ([afterArchive]). */
    sealed interface AfterArchive {
        /** Back to the screen the settings were opened from. */
        data object Back : AfterArchive

        /** The archived project was the root chat: Home, then [open] over it when there is one. */
        data class Land(val open: ChatTarget?) : AfterArchive
    }

    /**
     * As the iPhone's project settings: archiving the project of the root chat ([under], the chat
     * the settings were opened over) clears the root, so the default landing shows (Persi, or the
     * first project); any other screen is simply returned to.
     */
    fun afterArchive(archived: ProjectRef, under: ChatTarget?, state: AppState): AfterArchive {
        val shown = when (under) {
            is ChatTarget.Project -> under.project
            is ChatTarget.Aide -> under.project
            else -> null
        } ?: return AfterArchive.Back
        val row = state.project(archived)
        val same = shown == archived || (row != null && row.contains(shown))
        if (!same) return AfterArchive.Back
        if (!live) return AfterArchive.Land(null)
        val landing = PersiRouting.landing(null, null, state) { opening(it, state) }
        val landsOnArchived = when (landing) {
            is ChatTarget.Project -> landing.project == archived || row?.contains(landing.project) == true
            is ChatTarget.Aide -> landing.project == archived || row?.contains(landing.project) == true
            else -> false
        }
        return AfterArchive.Land(landing.takeUnless { landsOnArchived })
    }

    /**
     * The default landing shown in place of a saved chat whose machine has not listed its chats
     * yet: that chat stays saved while the phone is still here, on the landing or on Home.
     */
    private var keptUntilMoved by mutableStateOf<ChatTarget?>(null)

    /**
     * Saves where the phone is ([place]; null on Home), never while the cold start still waits.
     * A thread with no chat under it (opened from Home or a notification) stands over the default
     * landing, as on the iPhone, where a thread is always pushed over a root chat.
     */
    fun save(place: RootPlace?, state: AppState) {
        if (!live || landingPending || pendingRestore != null) return
        keptUntilMoved?.let { landed ->
            if (place == null || place == RootPlace(landed)) return
            keptUntilMoved = null
        }
        lastOpened.save(
            place?.let {
                val bareThread = (it.root as? ChatTarget.Thread)?.takeIf { _ -> it.threadOnTop == null }
                if (bareThread != null) PersiRouting.lastOpenedToSave(null, bareThread.thread, state)
                else PersiRouting.lastOpenedToSave(it.root, it.threadOnTop, state)
            },
        )
    }

    /** The saved place, for tests and a relaunch. */
    fun saved(): LastOpened? = lastOpened.load()

    /**
     * Moves a linked Persi's open chat ([current]) to the seat it should show: off a machine gone
     * offline, and back to the machine chosen on this phone once nothing [holds] the chat. Returns
     * the settle when the chat must change. Call only while the app is in front.
     */
    fun settle(current: ChatTarget?, threadOpen: Boolean, state: AppState, holds: (ProjectRef) -> Boolean): PersiRouting.SeatSettle? {
        chosenBeside = PersiRouting.pinAideSeatBesideThread(chosenBeside, besideOf(current, state), threadOpen, state, pendingRestore)
        val root = current as? ChatTarget.Aide
        val landing = root?.let { PersiRouting.landing(it, null, state) }
        val result = PersiRouting.settleAideSeat(root, chosenBeside, landing, state, pendingRestore, holds)
        chosenBeside = result.chosen
        return result.takeIf { root != null && it.root != null && it.root != root }
    }

    /**
     * [settle] while the app is in front ([active]), as the iPhone settles on every change of
     * Persi's seats. [holds] keeps only the move back to the chosen machine waiting.
     */
    fun settleInFront(active: Boolean, current: ChatTarget?, threadOpen: Boolean, state: AppState, holds: (ProjectRef) -> Boolean): PersiRouting.SeatSettle? =
        if (active) settle(current, threadOpen, state, holds) else null

    private fun besideOf(current: ChatTarget?, state: AppState): ChatTarget? {
        val thread = (current as? ChatTarget.Thread)?.thread ?: return null
        return PersiRouting.coordinatorOfThread(thread, state, chosenBeside, null) { defaultCoordinator(it, state) }
    }

    /** Whether a move back to the chosen machine waits on a hold; its end settles again. */
    fun returnIsHeld(current: ChatTarget?, state: AppState, holds: (ProjectRef) -> Boolean): Boolean =
        PersiRouting.aideReturnIsHeld(current, chosenBeside, state, holds)

    /**
     * The coordinator the wide column shows, as the iPhone's `besideCoordinator`: beside the open
     * thread ([current]) its coordinator, and with no thread open the root chat's coordinator
     * ([landingCoordinator]), so it stays put while a thread opens and closes beside it. Null shows
     * the project list. [previous] is the chat the thread was opened over; [overHome] says the
     * chat on top sits directly over Home, so it is the root.
     */
    fun besideCoordinator(current: ChatTarget?, previous: ChatTarget?, state: AppState, overHome: Boolean = false): ChatTarget? {
        if (!coordinatorBeside || showAllProjects) return null
        return threadCoordinator(current, previous, state) ?: landingCoordinator(current, overHome, state)
    }

    /**
     * With no thread open, the coordinator on screen ([current], directly over Home) moves into the
     * column, so the screen beside it holds its threads. The copy viewed in the switcher wins.
     */
    fun landingCoordinator(current: ChatTarget?, overHome: Boolean, state: AppState): ChatTarget? {
        if (!overHome || current == null) return null
        return when (current) {
            is ChatTarget.Thread -> null
            is ChatTarget.Project -> {
                val chosen = chosenBeside
                if (chosen != null && state.project(current.project)?.contains(chosen) == true) ChatTarget.Project(chosen) else current
            }
            is ChatTarget.Aide -> state.project(current.project)?.let { PersiRouting.aideChat(it, chosenBeside, current) } ?: current
        }
    }

    /**
     * The project whose threads the screen beside the column lists while [landingCoordinator] is
     * in the column; null when the screen shows a chat. Persi's threads for Persi.
     */
    fun threadsBeside(current: ChatTarget?, previous: ChatTarget?, state: AppState, overHome: Boolean): ProjectRef? {
        val beside = besideCoordinator(current, previous, state, overHome) ?: return null
        landingCoordinator(current, overHome, state) ?: return null
        val project = when (beside) {
            is ChatTarget.Aide -> beside.project
            is ChatTarget.Project -> beside.project
            is ChatTarget.Thread -> return null
        }
        return state.project(project)?.ref ?: project
    }

    /** The open thread's coordinator, shown in the column or not. */
    fun threadCoordinator(current: ChatTarget?, previous: ChatTarget?, state: AppState): ChatTarget? {
        val thread = (current as? ChatTarget.Thread)?.thread ?: return null
        return PersiRouting.coordinatorOfThread(thread, state, chosenBeside, previous) { defaultCoordinator(it, state) }
    }

    /**
     * What a switcher tap does, from the chat of [from]. The choice is kept as the chat's own
     * sheet keeps it ([CoordinatorDestinations.resolve]); [beside] is true in the wide column,
     * where a machine choice changes the column, not the screen.
     */
    fun open(
        destination: CoordinatorDestination,
        from: ProjectRef,
        beside: Boolean,
        state: AppState,
        engine: AppEngine,
        /** The app's state as it is now, read again after the choice is kept. */
        current: () -> AppState = { state },
    ): SwitcherNav {
        awaitingSeat = null
        return when (val go = CoordinatorDestinations.resolve(destination, from, state, picks, reread = current, chooseSeat = engine::chooseAideSeat)) {
            null -> SwitcherNav.Stay
            is CoordinatorDestinations.Go.Machine -> SwitcherNav.Machine(go.environmentId)
            is CoordinatorDestinations.Go.AwaitSeat -> {
                awaitingSeat = AwaitedSeat(go.link, from, beside)
                SwitcherNav.Stay
            }
            is CoordinatorDestinations.Go.Open -> {
                val shown = when (val target = go.target) {
                    is ChatTarget.Aide -> target.project
                    is ChatTarget.Project -> target.project
                    is ChatTarget.Thread -> null
                }
                // Another linked project replaces the screen even from the column.
                if (beside && shown != null && destination !is CoordinatorDestination.Linked) {
                    chosenBeside = shown
                    SwitcherNav.Stay
                } else {
                    SwitcherNav.Open(go.target)
                }
            }
        }
    }

    /** Automatic chosen for a linked Persi ([link]) from the chat of [from], until the engine publishes it. */
    data class AwaitedSeat(val link: String, val from: ProjectRef, val beside: Boolean)

    /** The Automatic choice still waiting for the engine; [awaitedSeat] ends it. */
    var awaitingSeat by mutableStateOf<AwaitedSeat?>(null)
        private set

    /**
     * Once the engine has published Automatic for a linked Persi, where to go: the seat its row
     * now leads with, in place of [current] (or beside the open thread). Null while it still
     * waits. A chat no longer on screen by then keeps what the person opened instead.
     */
    fun awaitedSeat(current: ChatTarget?, state: AppState): SwitcherNav? {
        val wait = awaitingSeat ?: return null
        if (wait.link in state.aideSeatPicks) return null
        awaitingSeat = null
        val row = state.project(wait.from) ?: return SwitcherNav.Stay
        val seat = row.aideSeat(row.ref)
        if (wait.beside) {
            if (current is ChatTarget.Thread) chosenBeside = seat
            return SwitcherNav.Stay
        }
        if (current !is ChatTarget.Aide || !row.contains(current.project) || current.project == seat) return SwitcherNav.Stay
        return SwitcherNav.Open(ChatTarget.Aide(seat))
    }

    /** Makes [ref] the default on this phone and shows it. A machine not reached yet cannot be one. */
    fun chooseCoordinator(ref: ProjectRef, beside: Boolean, state: AppState, engine: AppEngine): SwitcherNav =
        open(CoordinatorDestination.MakeDefault(ref), ref, beside, state, engine)
}
