package com.specwithcode.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import com.specwithcode.android.app.AndroidSpeechEngine
import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.DeepLink
import com.specwithcode.android.push.ForegroundThread
import com.specwithcode.android.push.NotificationPermissionRequest
import com.specwithcode.android.ui.chat.ChatScreen
import com.specwithcode.android.ui.connect.AllowDeviceCard
import com.specwithcode.android.ui.connect.ApprovalCodesBlock
import com.specwithcode.android.ui.connect.ConnectAccountCard
import com.specwithcode.android.ui.connect.ConnectPhonesCard
import com.specwithcode.android.ui.connect.ConnectNoComputers
import com.specwithcode.android.ui.connect.ConnectSignInCard
import com.specwithcode.android.ui.connect.rememberDeviceRequestIds
import com.specwithcode.android.ui.connect.DeviceRequestsStrip
import com.specwithcode.android.ui.connect.rememberApprovalBlockHideStore
import com.specwithcode.android.ui.connect.rememberDeviceRequestsPoller
import com.specwithcode.android.ui.settings.thisPhoneSummary
import com.specwithcode.sync.connectMachineRowSubtitle
import com.specwithcode.sync.machinesAwaitingApproval
import com.specwithcode.sync.thisPhoneLine
import com.specwithcode.android.ui.chat.ChatViewModel
import com.specwithcode.android.ui.devices.DeviceViewerScreen
import com.specwithcode.android.ui.devices.MachineDevicesCard
import com.specwithcode.android.ui.devices.ThreadDeviceButton
import com.specwithcode.android.ui.home.AdaptiveLayout
import com.specwithcode.android.ui.home.HomeScreen
import com.specwithcode.android.ui.home.ProjectOverviewScreen
import com.specwithcode.android.ui.home.ProjectSidebar
import com.specwithcode.android.ui.home.RowActionHost
import com.specwithcode.android.ui.home.SidebarActions
import com.specwithcode.android.ui.home.chatTarget
import com.specwithcode.android.ui.home.rememberSidebarState
import androidx.navigation.compose.currentBackStackEntryAsState
import com.specwithcode.android.ui.linked.LinkedCoordinatorBanner
import com.specwithcode.android.ui.linked.LinkedMachinesPrompt
import com.specwithcode.android.ui.linked.LinkedProjectState
import com.specwithcode.android.ui.machines.AddDeviceScreen
import com.specwithcode.android.ui.machines.MachineDetailScreen
import com.specwithcode.android.ui.machines.MachinesScreen
import com.specwithcode.android.ui.project.ProjectSettingsScreen
import com.specwithcode.android.ui.project.ProjectSettingsViewModel
import com.specwithcode.android.ui.settings.MachineDefaultsCard
import com.specwithcode.android.ui.settings.TeamRulesCard
import com.specwithcode.android.ui.settings.DeviceNameField
import com.specwithcode.android.ui.settings.DictationLanguageCard
import com.specwithcode.android.app.DeviceLabel
import com.specwithcode.android.ui.theme.WeaveSpacing
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.ui.platform.testTag
import com.specwithcode.android.ui.newthread.NewThreadScreen
import com.specwithcode.android.ui.newthread.NewThreadViewModel
import com.specwithcode.android.ui.pairing.PairingScreen
import com.specwithcode.android.ui.pairing.PairingViewModel
import com.specwithcode.android.ui.settings.LicensesScreen
import com.specwithcode.android.ui.settings.SettingsScreen
import com.specwithcode.android.ui.settings.SettingsUi
import com.specwithcode.android.ui.welcome.WelcomeScreen
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

@Serializable data object WelcomeRoute

@Serializable data object HomeRoute

@Serializable data class PairRoute(val machineId: String? = null, val link: String? = null)

@Serializable data object MachinesRoute

/** [kind] is `aide`, `project` or `thread`; [id] is the project or thread id. */
@Serializable data class ChatRoute(val kind: String, val environmentId: String, val id: String) {
    fun target(): ChatTarget = when (kind) {
        "aide" -> ChatTarget.Aide(ProjectRef(environmentId, id))
        "project" -> ChatTarget.Project(ProjectRef(environmentId, id))
        else -> ChatTarget.Thread(ThreadRef(environmentId, id))
    }

    companion object {
        fun of(target: ChatTarget): ChatRoute = when (target) {
            is ChatTarget.Aide -> ChatRoute("aide", target.project.environmentId, target.project.projectId)
            is ChatTarget.Project -> ChatRoute("project", target.project.environmentId, target.project.projectId)
            is ChatTarget.Thread -> ChatRoute("thread", target.thread.environmentId, target.thread.threadId)
        }
    }
}

@Serializable data class NewThreadRoute(val environmentId: String? = null, val projectId: String? = null)

@Serializable data object SettingsRoute

@Serializable data object LicensesRoute

/** [approvalFirst]: opened from Device requests, so "Allow a device" leads the page. */
@Serializable data class MachineRoute(val machineId: String, val approvalFirst: Boolean = false)

@Serializable data object AddDeviceRoute

@Serializable data class ProjectSettingsRoute(val environmentId: String, val projectId: String)

/** A project's threads, grouped by what they need. */
/** A machine's simulator or emulator, by its `DeviceSessionSummary.id`, streamed full screen. */
@Serializable data class DeviceViewerRoute(val machineId: String, val key: String)

@Serializable data class ProjectThreadsRoute(val environmentId: String, val projectId: String)

/** Every screen, driven by the current session's [com.specwithcode.sync.AppModel]. */
@Composable
fun AppNavHost(app: AppViewModel, versionName: String, versionCode: Int, onPushPermission: () -> Unit = {}) {
    val session by app.session.collectAsStateWithLifecycle()
    val prefs by app.prefs.collectAsStateWithLifecycle()
    val signIn by app.signIn.collectAsStateWithLifecycle()
    NotificationPermissionRequest(enabled = signIn.signedIn && !session.isSample, onResult = onPushPermission)
    val details by app.timelineDetail.state.collectAsStateWithLifecycle()
    val phone by app.phone.collectAsStateWithLifecycle()
    // The first screen depends on the saved sign-in and the saved pairings, both read off the main
    // thread after this first composes: wait for them, so a paired phone never shows Welcome first.
    // Chosen once per session ([AppViewModel.startScreens]). Collected without the lifecycle: the
    // updates end once Home or Welcome is chosen, and a restart on resume would choose again.
    val start: Any? = key("start", session) {
        val screens = remember { app.startScreens(session) }
        when (screens.updates.collectAsState(screens.first).value) {
            com.specwithcode.android.app.StartScreen.Home -> HomeRoute
            com.specwithcode.android.app.StartScreen.Welcome -> WelcomeRoute
            com.specwithcode.android.app.StartScreen.Waiting -> null
        }
    }
    if (start == null) {
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background))
        return
    }
    // A new session (sample data on or off) starts navigation over.
    key(session) {
        val model = session.model
        val state by model.state.collectAsStateWithLifecycle()
        val nav = rememberNavController()
        val deepLink by app.pendingDeepLink.collectAsStateWithLifecycle()
        // Landing, the last chat after a cold start, coordinator defaults and Persi's seat.
        val root = com.specwithcode.android.ui.home.rememberRootRouter(session, session.isSample, if (session.isSample) session.samplePreferences else app.phonePreferences)
        val navPlace = com.specwithcode.android.ui.home.rememberNavPlace(nav)
        com.specwithcode.android.ui.home.RootEffects(nav, root, model, state, navPlace, app.composerDrafts, app.sendsInFlight, deepLinkWaiting = deepLink != null)
        val talk = com.specwithcode.android.ui.voice.rememberTalkStarter()
        // The "Ask a question" shortcut's prompt, open until asked or cancelled.
        var askingQuestion by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
        val talkHost = com.specwithcode.android.ui.voice.LocalTalk.current
        if (askingQuestion && talkHost != null) {
            com.specwithcode.android.ui.voice.AskQuestionDialog(onAsk = talkHost::askQuestion, onDismiss = { askingQuestion = false })
        }
        // A Talk link from another app: Talk is ready over whatever screen is open, and only a tap starts it.
        var talkReady by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
        if (talkReady && talk != null) {
            com.specwithcode.android.ui.voice.TalkReadyDialog(
                onTalk = {
                    talkReady = false
                    talk(com.specwithcode.android.ui.voice.TalkRequest.Talk)
                },
                onDismiss = { talkReady = false },
            )
        }
        // Talk needs a microphone. The launcher's Talk shortcut is fixed in the app, so on a device
        // without one it stays, and a Talk link says why nothing listens instead of doing nothing.
        val hasMicrophone = com.specwithcode.android.app.voice.rememberHasMicrophone()
        // Outlives the link's own effect, which ends as soon as the link is handled.
        val toasts = androidx.compose.runtime.rememberCoroutineScope()
        fun talkLink(open: () -> Unit) {
            val link = com.specwithcode.android.app.voice.MicrophoneFeature.talkLink(talkHost?.needsMicrophone ?: true, hasMicrophone)
            if (link == com.specwithcode.android.app.voice.MicrophoneFeature.TalkLink.Start) {
                open()
            } else {
                toasts.launch { root.toast.showSnackbar(com.specwithcode.android.app.voice.MicrophoneFeature.MISSING) }
            }
        }
        LaunchedEffect(deepLink) {
            when (val link = deepLink) {
                // The launcher shortcut's Talk runs over whatever screen is open.
                DeepLink.Talk -> if (talk != null) talkLink { talk(com.specwithcode.android.ui.voice.TalkRequest.Talk) }
                DeepLink.TalkReady -> talkLink { talkReady = true }
                DeepLink.WhatNeedsMe -> talk?.invoke(com.specwithcode.android.ui.voice.TalkRequest.WhatNeedsMe)
                DeepLink.AskQuestion -> askingQuestion = true
                is DeepLink.Pair -> nav.navigate(PairRoute(link = link.link)) { launchSingleTop = true }
                is DeepLink.Thread -> nav.navigate(ChatRoute("thread", link.environmentId, link.threadId)) { launchSingleTop = true }
                // A notification about several threads: home, unless still on the welcome screen.
                DeepLink.Home -> if (nav.currentDestination?.hasRoute<WelcomeRoute>() != true) nav.goHome()
                null -> return@LaunchedEffect
            }
            app.consumeDeepLink()
        }
        // The drawer's open projects and search, shared by the phone's drawer and the wide sidebar.
        val sidebar = rememberSidebarState()
        val host = remember(model) { RowActionHost(model.engine, app.viewModelScope) }
        val entry by nav.currentBackStackEntryAsState()
        val destination = entry?.destination
        // Leaving the account with nothing paired: back to the start ([WelcomeReturn]). Asked again
        // when the account's computers go, which the screens hear of apart from the sign-out, and
        // when the screen on top changes, as a removed computer's screen closes to home meanwhile.
        val welcomeReturn = androidx.compose.runtime.saveable.rememberSaveable(
            saver = androidx.compose.runtime.saveable.listSaver(save = { it.saved() }, restore = { WelcomeReturn.restored(it) }),
        ) { WelcomeReturn() }
        val accountComputers = state.machines.filter { it.viaConnect }.map { it.id }.toSet()
        LaunchedEffect(signIn.signedIn, accountComputers, state.machines.isEmpty(), state.isLoading, entry?.id) {
            val onWelcome = nav.currentDestination?.hasRoute<WelcomeRoute>() == true
            if (signIn.signedIn && onWelcome) nav.goHome()
            val pairing = nav.currentDestination?.hasRoute<PairRoute>() == true
            if (welcomeReturn.leaves(signIn.signedIn, state, session.isSample, onWelcome, pairing, startedAtHome = start == HomeRoute) && nav.currentDestination != null) {
                nav.navigate(WelcomeRoute) { popUpTo(nav.graph.id) { inclusive = true } }
            }
        }
        // Navigation is for reading: going to another screen puts every software keyboard away, also
        // one the coordinator in the column holds, as the iPhone's `dismissKeyboards`.
        val navFocus = androidx.compose.ui.platform.LocalFocusManager.current
        val navHardwareKeyboard = com.specwithcode.android.ui.chat.hardwareKeyboardAttached()
        androidx.compose.runtime.LaunchedEffect(entry?.id) {
            if (com.specwithcode.android.ui.chat.ComposerFocusPolicy.resignsOnNavigation(navHardwareKeyboard)) navFocus.clearFocus()
        }
        val showsSidebar = destination != null && !destination.hasRoute<WelcomeRoute>() && !destination.hasRoute<PairRoute>() && !destination.hasRoute<DeviceViewerRoute>()
        // A sidebar tap replaces what the detail shows, on top of Home.
        // The sidebar replaces the screen beside it. A new thread's unsent words are kept by
        // project in `newThreadDrafts`, so replacing its screen loses nothing. A new thread for
        // another project always gets its own screen.
        fun replaceDetail(route: Any) = nav.navigate(route) {
            popUpTo<HomeRoute>()
            launchSingleTop = route !is NewThreadRoute
        }
        // "New chat": Persi on the seat the phone talks to, its composer focused once.
        fun startNewChat() {
            root.newChat(navPlace.root, model.value)?.let { replaceDetail(ChatRoute.of(it)) }
        }
        val sidebarActions = SidebarActions(
            onOpen = { replaceDetail(ChatRoute.of(root.opening(it, model.value))) },
            onNewThread = { replaceDetail(NewThreadRoute(it.environmentId, it.projectId)) },
            onProjectThreads = { replaceDetail(ProjectThreadsRoute(it.environmentId, it.projectId)) },
            onEditProject = { replaceDetail(ProjectSettingsRoute(it.environmentId, it.projectId)) },
            onNewChat = ::startNewChat,
            onSettings = { nav.navigate(SettingsRoute) },
            onMachine = { nav.navigate(MachineRoute(it)) },
            searchContent = model.engine::searchThreadContent,
            dictationLanguage = { app.phone.value.dictationLanguage },
        )
        // Beside an open thread on a wide screen, the column holds its coordinator.
        // With no thread open, the root chat's coordinator moves into the column and the screen
        // beside it lists that coordinator's threads ([threadsBeside]).
        val threadCoordinator = root.threadCoordinator(navPlace.current, navPlace.previous, state)
        val besideCoordinator = root.besideCoordinator(navPlace.current, navPlace.previous, state, navPlace.overHome)
        val threadsBeside = root.threadsBeside(navPlace.current, navPlace.previous, state, navPlace.overHome)
        // The drawer marks the root chat on screen, as the iPhone's `drawerSelection`: nothing
        // while a thread is open over a chat.
        val drawerSelected = navPlace.current?.takeIf { navPlace.previous == null }
        val appContext = LocalContext.current.applicationContext
        // Only "Continue on <machine>'s coordinator" takes the draft along ([carriesDraft]); a
        // choice in the coordinator sheet leaves it where it was typed, as on the iPhone.
        fun openReplacing(from: ChatTarget, next: ChatTarget, carriesDraft: Boolean) {
            if (carriesDraft) app.composerDrafts.carry(from, next)
            nav.navigate(ChatRoute.of(next)) { popUpTo<ChatRoute> { inclusive = true } }
        }
        // Persi is set up in this build and this is not sample data.
        val connectConfigured = !session.isSample && signIn.methods.isNotEmpty()
        // Where a chat's buttons lead. The coordinator sheet's machine choices go through the
        // router, which keeps them on this phone; in the wide column ([beside]) they change the
        // column, not the screen.
        fun chatLinks(target: ChatTarget, beside: Boolean) = com.specwithcode.android.ui.chat.ChatLinks(
            replace = { next, carries ->
                if (beside) {
                    if (carries) app.composerDrafts.carry(target, next)
                    replaceDetail(ChatRoute.of(next))
                } else {
                    openReplacing(target, next, carries)
                }
            },
            openMachine = { nav.navigate(MachineRoute(it)) },
            openMachines = { nav.navigate(MachinesRoute) },
            openPersiSettings = if (connectConfigured) { { nav.navigate(SettingsRoute) } } else null,
            openOverview = { nav.navigate(ProjectThreadsRoute(it.environmentId, it.projectId)) },
            choose = { destination, from, carries ->
                val chosenBefore = root.chosenBeside
                when (val next = root.open(destination, from, beside, model.value, model.engine) { model.value }) {
                    is com.specwithcode.android.ui.home.SwitcherNav.Open -> if (beside) {
                        if (carries) app.composerDrafts.carry(target, next.target)
                        replaceDetail(ChatRoute.of(next.target))
                    } else {
                        openReplacing(target, next.target, carries)
                    }
                    is com.specwithcode.android.ui.home.SwitcherNav.Machine -> nav.navigate(MachineRoute(next.environmentId))
                    com.specwithcode.android.ui.home.SwitcherNav.Stay -> {
                        // Continued in the column: the draft goes to the coordinator now beside the thread.
                        val chosen = root.chosenBeside
                        if (carries && beside && chosen != null && chosen != chosenBefore) {
                            app.composerDrafts.carry(target, if (target is ChatTarget.Aide) ChatTarget.Aide(chosen) else ChatTarget.Project(chosen))
                        }
                    }
                }
            },
            holdSeat = { reporter, held -> root.holdSeat(target, reporter, held) },
        )
        // "Allow this phone" above every screen but Welcome, Pair and a device; Device requests above home.
        val waitingForApproval = machinesAwaitingApproval(state.machines)
        val showsApproval = showsSidebar && waitingForApproval.isNotEmpty()
        val requests = rememberDeviceRequestsPoller(model.engine, session.isSample)
        val requestIds = rememberDeviceRequestIds(requests, state.machines, active = destination?.hasRoute<HomeRoute>() == true)
        val requestsWaiting by requests.waiting.collectAsStateWithLifecycle()
        val hideStore = rememberApprovalBlockHideStore(session.isSample)
        val machineOnScreen = when {
            destination?.hasRoute<MachineRoute>() == true -> entry?.toRoute<MachineRoute>()?.machineId
            destination?.hasRoute<ChatRoute>() == true -> entry?.toRoute<ChatRoute>()?.environmentId
            else -> null
        }
        val showsRequests = requestsWaiting.isNotEmpty() && requests.shown(requestIds, state.machines).isNotEmpty()
        // A removed computer's screens close: its chat, threads, project settings, new thread
        // or device stream go Home instead of showing what the phone no longer holds.
        fun machineDataOf(shown: androidx.navigation.NavBackStackEntry?): String? {
            val place = shown?.destination ?: return null
            return when {
                place.hasRoute<ChatRoute>() -> shown.toRoute<ChatRoute>().environmentId
                place.hasRoute<ProjectThreadsRoute>() -> shown.toRoute<ProjectThreadsRoute>().environmentId
                place.hasRoute<ProjectSettingsRoute>() -> shown.toRoute<ProjectSettingsRoute>().environmentId
                place.hasRoute<NewThreadRoute>() -> shown.toRoute<NewThreadRoute>().environmentId
                place.hasRoute<DeviceViewerRoute>() -> shown.toRoute<DeviceViewerRoute>().machineId
                else -> null
            }
        }
        val machineData = machineDataOf(entry)
        // Also a screen that was below Settings when its computer left (sign-out, account
        // deletion, this phone removed): it closes when Back brings it to the top.
        val machineIds = state.machines.map { it.id }.toSet()
        var listedMachines by remember { mutableStateOf(machineIds) }
        var removedMachines by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(emptyList<String>()) }
        // The screens below the top when their computer left, by back stack entry: they close
        // when they come up, also if the same computer was signed back in meanwhile.
        var closedEntries by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(emptyList<String>()) }
        // Every screen of a computer that came to the top, newest last, as "entry id <tab> computer":
        // a screen below the top was on top before, so it is here.
        var shownEntries by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(emptyList<String>()) }
        LaunchedEffect(machineIds, entry?.id) {
            val before = listedMachines
            listedMachines = machineIds
            val removed = RemovedMachineScreens.gone(removedMachines.toSet(), before, machineIds)
            removedMachines = removed.toList()
            val top = entry?.id
            if (top != null && machineData != null && shownEntries.none { it.startsWith("$top\t") }) {
                shownEntries = (shownEntries + "$top\t$machineData").takeLast(SHOWN_ENTRIES_KEPT)
            }
            val stack = shownEntries.map { it.substringBefore('\t') to it.substringAfter('\t') }
            val closed = RemovedMachineScreens.closedEntries(closedEntries.toSet(), stack, removed)
            closedEntries = closed.toList()
            // Not over Welcome, where the account's exit has just sent the screens ([WelcomeReturn]).
            val onWelcome = nav.currentDestination?.hasRoute<WelcomeRoute>() == true
            if ((RemovedMachineScreens.leaves(machineData, removed) || entry?.id in closed) && !onWelcome) nav.goHome()
        }
        val banner: (@Composable () -> Unit)? = if (!showsApproval && !showsRequests) null else {
            {
                androidx.compose.foundation.layout.Column {
                    if (showsApproval) {
                        ApprovalCodesBlock(
                            waiting = waitingForApproval,
                            thisPhoneLine = thisPhoneLine(state.thisPhoneName, state.thisPhoneShortId),
                            onStopAsking = { ids -> app.stopAsking(ids) },
                            stillWaiting = { machinesAwaitingApproval(model.value.machines).map { it.id }.toSet() },
                            hideStore = hideStore,
                            thisPhoneShortId = state.thisPhoneShortId,
                            screenShowsCodes = machineOnScreen != null && waitingForApproval.any { it.id == machineOnScreen },
                        )
                    }
                    DeviceRequestsStrip(requests, requestIds, state.machines) { nav.navigate(MachineRoute(it.id, approvalFirst = true)) }
                }
            }
        }
        val sidebarContent: @Composable () -> Unit = {
            com.specwithcode.android.ui.home.NavigationColumn(
                root, state, threadCoordinator, besideCoordinator,
                sidebar = { onHide -> ProjectSidebar(state, sidebar, sidebarActions, host, selected = drawerSelected, machineChips = true, onHide = onHide) },
                coordinator = { target ->
                    val vm = viewModel { ChatViewModel(model, target, app.timelineDetail, app.recentModels, speech = { AndroidSpeechEngine(appContext) }, dictationLanguage = { app.phone.value.dictationLanguage }, drafts = app.composerDrafts, coordinatorPicks = root.picks, sendsInFlight = app.sendsInFlight) }
                    ChatScreen(
                        viewModel = vm,
                        thread = null,
                        onBack = { root.showAllProjects = true },
                        // Over the coordinator's own threads, a thread opens on top of them.
                        onOpenThread = { if (threadsBeside != null) nav.navigate(ChatRoute.of(ChatTarget.Thread(it))) else replaceDetail(ChatRoute.of(ChatTarget.Thread(it))) },
                        state = state,
                        // Beside a thread, a machine picked here changes the column only and the
                        // thread stays. With no thread open the column holds the root chat, so
                        // the pick replaces it, as on the iPhone.
                        links = chatLinks(target, beside = navPlace.current is ChatTarget.Thread),
                        // The title opens the project's settings, and "Connection options" the machine, as in the main chat.
                        onOpenProjectSettings = ((target as? ChatTarget.Project)?.project ?: (target as? ChatTarget.Aide)?.project)?.let { project ->
                            {
                                val opened = LinkedProjectState.settingsTarget(project, model.engine, state)
                                nav.navigate(ProjectSettingsRoute(opened.environmentId, opened.projectId))
                            }
                        },
                        onConnectionOptions = { nav.navigate(MachineRoute(target.environmentId)) },
                        inColumn = true,
                        threadBeside = navPlace.current is ChatTarget.Thread,
                    )
                },
            )
        }
        // A hidden column ("Hide sidebar", "Thread only") stays hidden on every screen until the
        // screen's "Show sidebar" brings it back.
        val showSidebar = remember(root) { { root.showSidebar() } }
        AdaptiveLayout(
            showsSidebar,
            sidebar = sidebarContent,
            banner = banner,
            toast = root.toast,
            columnOnly = besideCoordinator != null && root.panes == com.specwithcode.android.ui.home.WidePanes.Column,
            collapsed = root.sidebarCollapsed,
            onShowSidebar = showSidebar,
        ) { NavHost(nav, startDestination = start) {
            composable<WelcomeRoute> {
                WelcomeScreen(
                    signIn = signIn,
                    onSignIn = { app.signIn(it) },
                    onPair = { app.clearSignInError(); nav.navigate(PairRoute()) },
                    onSampleData = { app.useSampleData() },
                )
            }
            composable<HomeRoute> {
                // Lives as long as home does, so a Persi setup outlasts the row that started it.
                val homeScope = androidx.compose.runtime.rememberCoroutineScope()
                HomeScreen(
                    state = state,
                    isSample = session.isSample,
                    onDrawerOpenChange = { root.homeDrawerOpen = it },
                    onOpenChat = { nav.navigate(ChatRoute.of(root.opening(it, model.value))) },
                    onNewThread = { nav.navigate(NewThreadRoute(it?.environmentId, it?.projectId)) },
                    onMachines = { nav.navigate(MachinesRoute) },
                    onSettings = { nav.navigate(SettingsRoute) },
                    onExitSample = app::exitSampleData,
                    sidebar = sidebar,
                    host = host,
                    onProjectThreads = { nav.navigate(ProjectThreadsRoute(it.environmentId, it.projectId)) },
                    onEditProject = { nav.navigate(ProjectSettingsRoute(it.environmentId, it.projectId)) },
                    header = {
                        com.specwithcode.android.ui.home.PercySetupRow(state, model.engine, homeScope) { nav.navigate(ChatRoute.of(it)) }
                    },
                    noMachines = if (connectConfigured && signIn.signedIn) { { ConnectNoComputers(signIn, onCheckAgain = app::refreshAccount) } } else null,
                    onNewChat = ::startNewChat,
                    onMachine = { nav.navigate(MachineRoute(it)) },
                    searchContent = model.engine::searchThreadContent,
                    dictationLanguage = { app.phone.value.dictationLanguage },
                    onPersi = if (connectConfigured) { { nav.navigate(SettingsRoute) } } else null,
                    onReconnect = { state.machines.filter { !it.status.isOnline && !it.isDisconnected }.forEach { model.engine.reconnect(it.id) } },
                )
            }
            composable<PairRoute> { entry ->
                val route = entry.toRoute<PairRoute>()
                val vm = viewModel { PairingViewModel({ link, expected -> model.engine.pair(link, expected) }, route.machineId, route.link) }
                PairingScreen(
                    viewModel = vm,
                    pairingAgain = route.machineId?.let { model.machine(it)?.label },
                    isSample = session.isSample,
                    onExitSample = app::exitSampleData,
                    onBack = { nav.popBackStack() },
                    onPaired = { nav.goHome() },
                    connect = connectConfigured,
                )
            }
            composable<MachinesRoute> {
                MachinesScreen(
                    machines = state.machines,
                    onBack = { nav.popBackStack() },
                    onPair = { nav.navigate(PairRoute(machineId = it?.id)) },
                    onOpen = { nav.navigate(MachineRoute(it.id)) },
                    onAddDevice = if (connectConfigured) { { nav.navigate(AddDeviceRoute) } } else null,
                    signedIn = signIn.signedIn,
                )
            }
            composable<MachineRoute> { entry ->
                val route = entry.toRoute<MachineRoute>()
                MachineDetailScreen(
                    machine = state.machine(route.machineId),
                    engine = model.engine,
                    connectSubtitle = if (connectConfigured) connectMachineRowSubtitle(signIn.signedIn, signIn.accountLabel, signIn.displayName) else null,
                    onBack = { nav.popBackStack() },
                    onPair = { nav.navigate(PairRoute(machineId = it)) },
                    onMachines = { nav.popBackStack() },
                    onAccount = { nav.navigate(SettingsRoute) },
                    approvalFirst = route.approvalFirst,
                    onRemove = app::removeMachine,
                    allowCard = { machine -> if (!session.isSample) AllowDeviceCard(machine, model.engine) },
                    extra = { machine ->
                        MachineDevicesCard(machine, state) { nav.navigate(DeviceViewerRoute(machine.id, it.id)) }
                    },
                )
            }
            composable<AddDeviceRoute> {
                AddDeviceScreen(
                    signedIn = signIn.signedIn,
                    account = signIn.accountLabel ?: signIn.displayName,
                    onBack = { nav.popBackStack() },
                    onPair = { nav.navigate(PairRoute()) },
                )
            }
            composable<ProjectSettingsRoute> { entry ->
                val route = entry.toRoute<ProjectSettingsRoute>()
                val project = remember(route) { ProjectRef(route.environmentId, route.projectId) }
                val vm = viewModel { ProjectSettingsViewModel(model.engine, project) }
                ProjectSettingsScreen(
                    viewModel = vm,
                    state = state,
                    engine = model.engine,
                    onClose = { nav.popBackStack() },
                    onArchived = {
                        when (val next = root.afterArchive(project, nav.previousBackStackEntry?.chatTarget(), model.value)) {
                            com.specwithcode.android.ui.home.RootRouter.AfterArchive.Back -> nav.popBackStack()
                            is com.specwithcode.android.ui.home.RootRouter.AfterArchive.Land -> {
                                nav.goHome()
                                next.open?.let { nav.navigate(ChatRoute.of(it)) }
                            }
                        }
                    },
                )
            }
            composable<ChatRoute> { entry ->
                val route = entry.toRoute<ChatRoute>()
                val target = remember(route) { route.target() }
                // The column holds this chat's coordinator: the screen lists its threads instead.
                val threadsProject = threadsBeside?.takeIf { target == navPlace.current && com.specwithcode.android.ui.home.LocalSidebarVisible.current }
                if (threadsProject != null) {
                    ProjectOverviewScreen(
                        project = threadsProject,
                        state = state,
                        host = host,
                        onBack = null,
                        onOpenThread = { nav.navigate(ChatRoute.of(ChatTarget.Thread(it))) },
                        searchContent = model.engine::searchThreadContent,
                        dictationLanguage = { app.phone.value.dictationLanguage },
                        onWake = { ids -> ids.forEach(model.engine::wake) },
                        coordinatorBanner = {
                            LinkedCoordinatorBanner(
                                threadsProject, state, model.engine,
                                onMachines = { nav.navigate(ProjectSettingsRoute(it.environmentId, it.projectId)) },
                                modifier = Modifier.padding(vertical = WeaveSpacing.s2),
                            )
                        },
                    )
                } else {
                    // Alerts for the thread on screen are not shown. Read again as the state changes, as a
                    // coordinator's thread is known only once the projects load.
                    val shown = remember(target, state) { model.engine.shownThread(target) }
                    DisposableEffect(shown) {
                        ForegroundThread.show(shown)
                        // A chat leaving after the next one opened must not clear the next one's thread.
                        onDispose { ForegroundThread.hide(shown) }
                    }
                    val vm = viewModel { ChatViewModel(model, target, app.timelineDetail, app.recentModels, speech = { AndroidSpeechEngine(appContext) }, dictationLanguage = { app.phone.value.dictationLanguage }, drafts = app.composerDrafts, coordinatorPicks = root.picks, sendsInFlight = app.sendsInFlight) }
                    val chatProject = (target as? ChatTarget.Project)?.project ?: (target as? ChatTarget.Aide)?.project
                    // Directly over Home, after the cold start landed, this chat is the iPhone's root
                    // chat: Back leaves the app and the menu opens the drawer (see RootRouter.isRootChat).
                    // The entry below a chat never changes, so read it while this chat is on top and
                    // keep it through a transition where another screen is.
                    val top by nav.currentBackStackEntryAsState()
                    val below = remember(entry.id) { arrayOfNulls<Boolean>(1) }
                    if (top?.id == entry.id) below[0] = nav.previousBackStackEntry?.destination?.hasRoute<HomeRoute>() == true
                    val overHome = below[0] == true
                    val isRoot = root.isRootChat(target, overHome)
                    com.specwithcode.android.ui.home.RootChatFrame(isRoot, state, sidebar, sidebarActions, host, selected = drawerSelected, onDrawerOpens = root::dismissFocusRequest) { onMenu ->
                    ChatScreen(
                        onMenu = onMenu,
                        showsBack = !isRoot,
                        viewModel = vm,
                        thread = (target as? ChatTarget.Thread)?.let { state.thread(it.thread) },
                        onBack = { nav.popBackStack() },
                        onOpenThread = { nav.navigate(ChatRoute.of(ChatTarget.Thread(it))) },
                        extraActions = {
                            (target as? ChatTarget.Thread)?.thread?.let { ref ->
                                ThreadDeviceButton(state.deviceSessions(ref)) { nav.navigate(DeviceViewerRoute(ref.environmentId, it.id)) }
                            }
                            val project = (target as? ChatTarget.Project)?.project ?: (target as? ChatTarget.Aide)?.project
                            if (project != null) {
                                IconButton(
                                    onClick = {
                                        val opened = LinkedProjectState.settingsTarget(project, model.engine, state)
                                        nav.navigate(ProjectSettingsRoute(opened.environmentId, opened.projectId))
                                    },
                                    modifier = Modifier.testTag("chat.projectSettings"),
                                ) { Icon(Icons.Filled.Settings, contentDescription = "Project settings") }
                            }
                        },
                        onLeave = { nav.popBackStack() },
                        onOpenCoordinator = { coordinator ->
                            val route = ChatRoute.of(coordinator)
                            if (!nav.popBackStack(route, inclusive = false)) nav.navigate(route)
                            root.coordinatorLineOpened(coordinator)
                        },
                        onOpenProjectSettings = chatProject?.let { project ->
                            {
                                val opened = LinkedProjectState.settingsTarget(project, model.engine, state)
                                nav.navigate(ProjectSettingsRoute(opened.environmentId, opened.projectId))
                            }
                        },
                        onConnectionOptions = { nav.navigate(MachineRoute(target.environmentId)) },
                        focusComposer = root.focuses(target),
                        focusReason = root.focusReason(target) ?: com.specwithcode.android.ui.chat.ComposerFocusReason.NewChat,
                        onComposerFocused = { root.focusTaken(target) },
                        focusIsFresh = { root.focusIsFresh(target) },
                        state = state,
                        links = chatLinks(target, beside = false),
                        header = { covered ->
                            if (target is ChatTarget.Project) {
                                LinkedCoordinatorBanner(
                                    target.project, state, model.engine, coveredMachine = covered,
                                    onMachines = { nav.navigate(ProjectSettingsRoute(it.environmentId, it.projectId)) },
                                    modifier = Modifier.padding(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s2),
                                )
                                LinkedMachinesPrompt(target.project, state, model.engine, onFailure = {})
                            }
                        },
                    )
                    }
                }
            }
            composable<NewThreadRoute> { entry ->
                val route = entry.toRoute<NewThreadRoute>()
                val initial = route.projectId?.let { ProjectRef(route.environmentId.orEmpty(), it) }
                val vm = viewModel { NewThreadViewModel(model, initial, app.recentModels, app.newThreadDrafts, startScope = app.viewModelScope) }
                NewThreadScreen(
                    viewModel = vm,
                    onBack = { nav.popBackStack() },
                    onCreated = { ref ->
                        nav.navigate(ChatRoute.of(ChatTarget.Thread(ref))) {
                            popUpTo<NewThreadRoute> { inclusive = true }
                        }
                    },
                )
            }
            composable<SettingsRoute> {
                SettingsScreen(
                    ui = SettingsUi(
                        appearance = prefs.appearance,
                        dynamicColor = prefs.dynamicColor,
                        timelineDetail = details.default,
                        isSample = session.isSample,
                        signedIn = signIn.signedIn,
                        machines = state.machines,
                        versionName = versionName,
                        versionCode = versionCode,
                        connectConfigured = connectConfigured,
                        thisPhone = thisPhoneSummary(android.os.Build.MANUFACTURER, android.os.Build.MODEL, android.os.Build.VERSION.SDK_INT),
                    ),
                    onBack = { nav.popBackStack() },
                    onAppearance = app::setAppearance,
                    onDynamicColor = app::setDynamicColor,
                    onTimelineDetail = app::setTimelineDetail,
                    onSampleData = { on -> if (on) app.useSampleData() else app.exitSampleData() },
                    onMachines = { nav.navigate(MachinesRoute) },
                    onOpenMachine = { nav.navigate(MachineRoute(it)) },
                    onAddMachine = { nav.navigate(if (connectConfigured) AddDeviceRoute else PairRoute()) },
                    onLicenses = { nav.navigate(LicensesRoute) },
                    machineCards = {
                        MachineDefaultsCard(state.machines, model.engine)
                        val ruled = state.machines.filter { it.teamRules != null }
                        ruled.forEach { machine -> TeamRulesCard(machine.teamRules, machineName = machine.displayName.takeIf { state.machines.size > 1 }) }
                    },
                    coordinatorBeside = root.coordinatorBeside,
                    onCoordinatorBeside = root::keepCoordinatorBeside,
                    phoneSection = {
                        DictationLanguageCard(phone.dictationLanguage, app::setDictationLanguage)
                        // Voice sits after Dictation and before the phone's name, as on the iPhone.
                        com.specwithcode.android.ui.voice.LocalTalk.current?.let { com.specwithcode.android.ui.settings.VoiceSettingsCard(it) }
                        DeviceNameField(phone.deviceName, placeholder = DeviceLabel.resolve(null, android.os.Build.MODEL), onName = app::setDeviceName)
                    },
                    connectSection = {
                        if (signIn.signedIn && !session.isSample) {
                            ConnectAccountCard(
                                signIn.accountLabel, signIn.busy, onDelete = app::deleteAccount,
                                displayName = signIn.displayName, onSignOut = app::signOut, onRefresh = app::refreshAccount,
                            )
                            ConnectPhonesCard(model.engine, onThisPhoneRemoved = app::refreshSignIn)
                            (model.engine as? com.specwithcode.sync.LiveEngine)?.let { com.specwithcode.android.ui.settings.AgentActivityCard(it) }
                        } else if (connectConfigured) {
                            ConnectSignInCard(signIn) { app.signIn(it) }
                        }
                    },
                )
            }
            composable<LicensesRoute> { LicensesScreen(onBack = { nav.popBackStack() }) }
            composable<DeviceViewerRoute> { entry ->
                val route = entry.toRoute<DeviceViewerRoute>()
                DeviceViewerScreen(route.machineId, route.key, state, model.engine, onClose = { nav.popBackStack() })
            }
            composable<ProjectThreadsRoute> { entry ->
                val route = entry.toRoute<ProjectThreadsRoute>()
                ProjectOverviewScreen(
                    project = remember(route) { ProjectRef(route.environmentId, route.projectId) },
                    state = state,
                    host = host,
                    onBack = { nav.popBackStack() },
                    onOpenThread = { nav.navigate(ChatRoute.of(ChatTarget.Thread(it))) },
                    searchContent = model.engine::searchThreadContent,
                    dictationLanguage = { app.phone.value.dictationLanguage },
                    onWake = { ids -> ids.forEach(model.engine::wake) },
                    coordinatorBanner = {
                        LinkedCoordinatorBanner(
                            ProjectRef(route.environmentId, route.projectId), state, model.engine,
                            onMachines = { nav.navigate(ProjectSettingsRoute(it.environmentId, it.projectId)) },
                            modifier = Modifier.padding(vertical = WeaveSpacing.s2),
                        )
                    },
                )
            }
        } }
    }
}

/** The screens of a computer [AppNavHost] remembers having shown, for closing them after it leaves. */
private const val SHOWN_ENTRIES_KEPT = 64

private fun NavHostController.goHome() {
    navigate(HomeRoute) {
        popUpTo(graph.id) { inclusive = true }
        launchSingleTop = true
    }
}
