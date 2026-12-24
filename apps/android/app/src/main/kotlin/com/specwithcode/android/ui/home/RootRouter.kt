package com.specwithcode.android.ui.home

import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.specwithcode.android.app.CoordinatorBesideSetting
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
import com.specwithcode.sync.isLinkedAide
import com.specwithcode.sync.linkedAlternatives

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

/** What the wide layout shows: the column with the coordinator, the screen beside it, or both. */
enum class WidePanes { Both, Column, Detail }

/** A tap in the coordinator switcher, as the iPhone's `CoordinatorDestination`. */
sealed interface CoordinatorDestination {
    /** Show that machine; for a linked Persi, also make it this phone's choice. */
    data class View(val ref: ProjectRef) : CoordinatorDestination

    /** Make the machine the default on this phone and show it. */
    data class MakeDefault(val ref: ProjectRef) : CoordinatorDestination

    /** Back to automatic; the machine in use stays. */
    data object Automatic : CoordinatorDestination

    /** A machine not reached yet: its page, with its connection. */
    data class Connection(val environmentId: String) : CoordinatorDestination

    /** A separate linked project in the same repository. */
    data class Linked(val ref: ProjectRef) : CoordinatorDestination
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
class RootRouter(val preferences: PhonePreferences, val live: Boolean) {
    val picks = CoordinatorPickStore(preferences)
    private val lastOpened = LastOpenedStore(preferences)

    /** The chat a cold start reopens, until it is shown or given up. */
    var pendingRestore by mutableStateOf(if (live) lastOpened.load() else null)
        private set

    /** The cold start has not landed yet. */
    var landingPending by mutableStateOf(live)
        private set

    /** The chat whose composer takes focus once, after "New chat". Never set by a plain open. */
    var pendingFocus by mutableStateOf<ChatTarget?>(null)

    /** The machine viewed beside the open thread, picked in the column's switcher or pinned for Persi. */
    var chosenBeside by mutableStateOf<ProjectRef?>(null)

    var coordinatorBeside by mutableStateOf(CoordinatorBesideSetting.read(preferences))
        private set

    /** The column shows every project instead of the coordinator ("All projects"). */
    var showAllProjects by mutableStateOf(false)

    var panes by mutableStateOf(WidePanes.Both)

    /** "Persi is back on Studio" and the like, over every screen. */
    val toast = SnackbarHostState()

    fun keepCoordinatorBeside(on: Boolean) {
        coordinatorBeside = on
        CoordinatorBesideSetting.write(preferences, on)
    }

    fun defaultCoordinator(project: ProjectSummary, state: AppState): ProjectRef? = PersiRouting.defaultCoordinator(project, state, picks)

    /**
     * What a row, a search result or a new chat opens: a project on the machine picked for it,
     * Persi on the seat the phone talks to. A copy opened by name stays that copy.
     */
    fun opening(target: ChatTarget, state: AppState): ChatTarget =
        PersiRouting.onTalkSeat(PersiRouting.remembered(target, state) { defaultCoordinator(it, state) }, state)

    /** "New chat": Persi on the seat the phone talks to, else the current project; its composer takes focus once. */
    fun newChat(root: ChatTarget?, state: AppState): ChatTarget? {
        val target = PersiRouting.newChatTarget(root, state) ?: return null
        return opening(target, state).also { pendingFocus = it }
    }

    /** Whether [target]'s composer should take focus now; [focusTaken] ends it. */
    fun focuses(target: ChatTarget): Boolean = pendingFocus == target

    fun focusTaken(target: ChatTarget) {
        if (pendingFocus == target) pendingFocus = null
    }

    /**
     * The cold start, run while Home is the only screen ([onHomeOnly]): the saved chat once the
     * model backs it, then its thread; otherwise Persi, or the first project. Anything the
     * person opens first ends it and leaves the saved chat for the next launch.
     */
    fun coldStart(state: AppState, onHomeOnly: Boolean, exists: (ThreadRef) -> Boolean? = { PersiRouting.threadExists(it, state, null) }): LandingStep {
        if (!landingPending) return LandingStep.Stay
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

    /** Saves where the phone is ([place]; null on Home), never while the cold start still waits. */
    fun save(place: RootPlace?, state: AppState) {
        if (!live || landingPending || pendingRestore != null) return
        lastOpened.save(place?.let { PersiRouting.lastOpenedToSave(it.root, it.threadOnTop, state) })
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

    private fun besideOf(current: ChatTarget?, state: AppState): ChatTarget? {
        val thread = (current as? ChatTarget.Thread)?.thread ?: return null
        return PersiRouting.coordinatorOfThread(thread, state, chosenBeside, null) { defaultCoordinator(it, state) }
    }

    /** Whether a move back to the chosen machine waits on a hold; its end settles again. */
    fun returnIsHeld(current: ChatTarget?, state: AppState, holds: (ProjectRef) -> Boolean): Boolean =
        PersiRouting.aideReturnIsHeld(current, chosenBeside, state, holds)

    /**
     * The coordinator the wide column shows beside the open thread ([current]); null shows the
     * project list. [previous] is the chat the thread was opened over.
     */
    fun besideCoordinator(current: ChatTarget?, previous: ChatTarget?, state: AppState): ChatTarget? {
        if (!coordinatorBeside || showAllProjects) return null
        return threadCoordinator(current, previous, state)
    }

    /** The open thread's coordinator, shown in the column or not. */
    fun threadCoordinator(current: ChatTarget?, previous: ChatTarget?, state: AppState): ChatTarget? {
        val thread = (current as? ChatTarget.Thread)?.thread ?: return null
        return PersiRouting.coordinatorOfThread(thread, state, chosenBeside, previous) { defaultCoordinator(it, state) }
    }

    /**
     * What a switcher tap does, from the chat of [from]. [beside] is true in the wide column:
     * the choice then changes the column, not the screen.
     */
    fun open(destination: CoordinatorDestination, from: ProjectRef, beside: Boolean, state: AppState, engine: AppEngine): SwitcherNav {
        val row = state.project(from) ?: return SwitcherNav.Stay
        return when (destination) {
            is CoordinatorDestination.View -> {
                if (!row.contains(destination.ref)) return SwitcherNav.Stay
                // A machine tapped for a linked Persi is this phone's choice; a project's coordinator is only viewed.
                if (row.isLinkedAide) chooseCoordinator(destination.ref, beside, state, engine) else viewCoordinator(destination.ref, beside, state)
            }
            is CoordinatorDestination.MakeDefault ->
                if (row.contains(destination.ref)) chooseCoordinator(destination.ref, beside, state, engine) else SwitcherNav.Stay
            CoordinatorDestination.Automatic -> {
                clearCoordinatorDefault(row, engine)
                // A linked Persi's row leads with the seat automatic picks: read it again.
                viewCoordinator(state.project(from)?.ref ?: row.ref, beside, state)
            }
            is CoordinatorDestination.Connection -> SwitcherNav.Machine(destination.environmentId)
            is CoordinatorDestination.Linked -> {
                val other = row.linkedAlternatives(from, state.projects).firstOrNull { it.contains(destination.ref) } ?: return SwitcherNav.Stay
                SwitcherNav.Open(opening(ChatTarget.Project(other.ref), state))
            }
        }
    }

    /** Makes [ref] the default on this phone and shows it. A machine not reached yet cannot be one. */
    fun chooseCoordinator(ref: ProjectRef, beside: Boolean, state: AppState, engine: AppEngine): SwitcherNav {
        val project = state.project(ref) ?: return SwitcherNav.Stay
        if (!PersiRouting.canChooseCoordinator(project, ref)) return SwitcherNav.Stay
        val link = project.logicalProjectId
        if (project.isLinkedAide && link != null) engine.chooseAideSeat(ref, link) else picks.save(ref, project)
        return viewCoordinator(ref, beside, state)
    }

    fun clearCoordinatorDefault(project: ProjectSummary, engine: AppEngine) {
        val link = project.logicalProjectId
        if (project.isLinkedAide && link != null) engine.chooseAideSeat(null, link) else picks.clear(project)
    }

    /** Persi's seats are Persi chats, never projects. An offline seat has no chat: the seat that answers shows. */
    fun viewCoordinator(ref: ProjectRef, beside: Boolean, state: AppState): SwitcherNav {
        val aide = state.isAideSeat(ref)
        val shown = if (aide) state.project(ref)?.aideSeat(ref) ?: ref else ref
        if (beside) {
            chosenBeside = shown
            return SwitcherNav.Stay
        }
        return SwitcherNav.Open(if (aide) ChatTarget.Aide(shown) else ChatTarget.Project(shown))
    }
}
