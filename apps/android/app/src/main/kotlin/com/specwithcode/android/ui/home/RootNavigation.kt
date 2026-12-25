package com.specwithcode.android.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.NavHostController
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.toRoute
import com.specwithcode.android.ChatRoute
import com.specwithcode.android.HomeRoute
import com.specwithcode.android.app.ChatDraft
import com.specwithcode.android.app.ComposerDrafts
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.PhonePreferences
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.TranscriptRow
import com.specwithcode.sync.UserMessageState
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch

/** The chat an entry shows, or null for any other screen. */
fun NavBackStackEntry.chatTarget(): ChatTarget? = if (destination.hasRoute<ChatRoute>()) toRoute<ChatRoute>().target() else null

/**
 * The screen on top as navigation sees it: its chat, the chat under it, whether Home is the only
 * screen, and whether the screen on top sits directly over Home ([overHome]).
 */
data class NavPlace(val current: ChatTarget?, val previous: ChatTarget?, val onHome: Boolean, val homeOnly: Boolean, val known: Boolean, val overHome: Boolean = false) {
    /** The chat at the root: the chat under a thread, else the chat on top. */
    val root: ChatTarget? get() = current?.let { RootPlace.of(it, previous).root }

    val place: RootPlace? get() = current?.let { RootPlace.of(it, previous) }
}

@Composable
fun rememberNavPlace(nav: NavHostController): NavPlace {
    val entry by nav.currentBackStackEntryAsState()
    val top = entry
    val previous = nav.previousBackStackEntry
    val onHome = top?.destination?.hasRoute<HomeRoute>() == true
    return NavPlace(top?.chatTarget(), previous?.chatTarget(), onHome, onHome && previous == null, top != null, previous?.destination?.hasRoute<HomeRoute>() == true)
}

/**
 * The router for one session: the live engine's choices on this phone ([preferences] is the
 * phone's file), sample data's in memory (the session's own, which outlives a rotation). Kept
 * through a rotation, so a cold start that already landed does not land again.
 */
@Composable
fun rememberRootRouter(session: Any, isSample: Boolean, preferences: PhonePreferences): RootRouter =
    rememberSaveable(session, saver = RootRouter.saver(preferences, live = !isSample)) { RootRouter(preferences, live = !isSample) }

/**
 * What the router does on its own as the model and navigation change, as the iPhone's
 * `AppScreens` tasks and `AideSeatWatcher`: the cold start's landing and restore, saving the
 * place for the next launch, and keeping a linked Persi's chat on the right seat while the app
 * is in front, with "Persi is back on <machine>" when it returns.
 */
@Composable
fun RootEffects(
    nav: NavHostController,
    router: RootRouter,
    model: AppModel,
    state: AppState,
    place: NavPlace,
    drafts: ComposerDrafts,
    /** Sends still going out of each chat, the ones covered by another screen too. */
    sends: com.specwithcode.android.app.SendsInFlight,
    /** A link the app was opened with is still to be handled: it wins over the landing. */
    deepLinkWaiting: Boolean,
) {
    val latest by rememberUpdatedState(state)
    // The cold start: Persi, or the chat and thread saved last time, over Home.
    LaunchedEffect(state, place.homeOnly, place.known, deepLinkWaiting, router.homeDrawerOpen) {
        if (!router.landingPending || !place.known || deepLinkWaiting) return@LaunchedEffect
        val step = router.coldStart(state, place.homeOnly)
        if (step is LandingStep.Go) {
            nav.navigate(ChatRoute.of(step.open))
            step.push?.let { nav.navigate(ChatRoute.of(ChatTarget.Thread(it))) }
        }
    }
    // The place for the next launch; nothing while the cold start waits.
    LaunchedEffect(place.current, place.previous, place.onHome, router.landingPending, router.pendingRestore) {
        when {
            place.current != null -> router.save(place.place, latest)
            place.homeOnly -> router.save(null, latest)
        }
    }
    // Automatic for a linked Persi opens the seat it picks once the engine has published it. A
    // sheet choice, so the draft stays on the seat it was typed on.
    LaunchedEffect(state, router.awaitingSeat, place.current) {
        val next = router.awaitedSeat(place.current, state) as? SwitcherNav.Open ?: return@LaunchedEffect
        nav.navigate(ChatRoute.of(next.target)) { popUpTo<ChatRoute> { inclusive = true } }
    }
    // Opening another thread ends "All projects" and "Coordinator only"; a hidden column stays
    // hidden, as on the iPhone, until "Show sidebar".
    LaunchedEffect(place.current) {
        if (place.current is ChatTarget.Thread) router.threadOpened()
    }

    // A linked Persi's seat. Settles only while the app is in front.
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val active = lifecycle.isAtLeast(Lifecycle.State.RESUMED)
    val draftMap by drafts.state.collectAsStateWithLifecycle()
    val sendMap by sends.state.collectAsStateWithLifecycle()
    val shownSession = (place.current as? ChatTarget.Aide)?.let { model.cachedSession(it) }
    val shown by (shownSession?.state ?: flowOf(null)).collectAsStateWithLifecycle(null)
    val sending = shown?.rows?.count { (it.kind as? TranscriptRow.Kind.User)?.state == UserMessageState.Sending } ?: 0
    // The seat pinned beside an open thread is not on top, but a reply running there holds it:
    // watch its chat too, so a reply starting or ending there settles again.
    val besideSession = router.chosenBeside?.let { model.cachedSession(ChatTarget.Aide(it)) }
    val besideChat by (besideSession?.state ?: flowOf(null)).collectAsStateWithLifecycle(null)
    val besideBusy = besideChat?.let { it.isRunning || it.queuedCount > 0 } == true
    // A send holds the seat a little after it went out, so its reply can start.
    var settling by remember { mutableStateOf(false) }
    var lastSending by remember { mutableIntStateOf(0) }
    LaunchedEffect(sending) {
        val ended = lastSending > 0 && sending == 0
        lastSending = sending
        if (ended) {
            settling = true
            delay(PersiRouting.SEND_SETTLE_MILLIS)
            settling = false
        }
    }
    fun holds(seat: ProjectRef): Boolean {
        val target = ChatTarget.Aide(seat)
        val draft = draftMap[target] ?: ChatDraft()
        val chat = model.cachedSession(target)?.value
        // Sends counted by the chats themselves, which keep going while another screen covers them.
        val inFlight = (sendMap[target] ?: 0) + if (target == place.current) sending + (if (settling) 1 else 0) else 0
        // The chat on screen knows more (photos still being prepared): its own report holds too.
        if (router.chatHolds(target)) return true
        return PersiRouting.SeatHold(
            draft = draft.text,
            attachments = draft.photos.size,
            sendsInFlight = inFlight,
            running = chat?.isRunning == true,
            queued = chat?.queuedCount ?: 0,
        ).holds
    }
    // A hold ending settles again. A held return never stops the rest: a chat on a machine that
    // went offline still moves to the seat that answers.
    val held = router.returnIsHeld(place.current, state, ::holds)
    val toasts = rememberCoroutineScope()
    LaunchedEffect(active, state.aideSeats, state.aideSeatPicks, state.isLoading, place.current, held, besideBusy) {
        val settle = router.settleInFront(active, place.current, place.current is ChatTarget.Thread, state, ::holds) ?: return@LaunchedEffect
        val root = settle.root ?: return@LaunchedEffect
        // Not the person's navigation: the chat changes seats in place.
        nav.navigate(ChatRoute.of(root)) { popUpTo<ChatRoute> { inclusive = true } }
        settle.toast?.let { text -> toasts.launch { router.toast.showSnackbar(text) } }
    }
}
