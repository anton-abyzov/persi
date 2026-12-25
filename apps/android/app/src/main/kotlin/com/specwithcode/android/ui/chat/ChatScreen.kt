package com.specwithcode.android.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.ui.components.ProjectAvatar
import com.specwithcode.android.ui.components.ProjectSummaryAvatar
import com.specwithcode.android.ui.components.markdown.LocalMarkdownImageLoader
import com.specwithcode.android.ui.components.markdown.MarkdownImageLoader
import com.specwithcode.android.ui.components.markdown.copyText
import com.specwithcode.android.ui.home.LeadingWithSidebar
import com.specwithcode.android.ui.home.LocalSidebarVisible
import com.specwithcode.android.ui.home.ShowSidebarButton
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CoordinatorRecovery
import com.specwithcode.sync.HistoryReveal
import com.specwithcode.sync.ProjectIcon
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.RuntimeModeChoice
import com.specwithcode.sync.ThreadAction
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.ThreadSummary
import com.specwithcode.sync.TimelineDetail
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.coroutines.cancellation.CancellationException

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    viewModel: ChatViewModel,
    thread: ThreadSummary?,
    onBack: () -> Unit,
    onOpenThread: (ThreadRef) -> Unit,
    /** Extra top bar actions, e.g. a project's coordinator switcher and settings. */
    extraActions: @Composable () -> Unit = {},
    /**
     * Shown above the transcript, e.g. a linked project's unreachable coordinator. It gets the
     * machine the composer's notice already names, so the same outage is not said twice.
     */
    header: @Composable (coveredMachine: String?) -> Unit = {},
    /** Leaves the chat once its thread is archived or deleted. */
    onLeave: () -> Unit = onBack,
    /** "Thread in <project>" goes back to that project's coordinator; null leaves the line as text. */
    onOpenCoordinator: ((ChatTarget) -> Unit)? = null,
    /** A tap on a coordinator's or Persi's title opens the project's settings. */
    onOpenProjectSettings: (() -> Unit)? = null,
    /** "Connection options" while nothing has loaded yet. */
    onConnectionOptions: (() -> Unit)? = null,
    /**
     * A new chat asks for the field's focus once, then [onComposerFocused], granted or not. Never
     * on a plain open. [ComposerFocusPolicy] decides; [focusIsFresh] says the request is still young.
     */
    focusComposer: Boolean = false,
    onComposerFocused: () -> Unit = {},
    focusIsFresh: () -> Boolean = { true },
    /** Why the composer is asked to take focus, for [ComposerFocusPolicy.grants]. */
    focusReason: ComposerFocusReason = ComposerFocusReason.NewChat,
    /** The wide layout's column holds this chat; with a hardware keyboard it focuses on open only while no thread is beside it. */
    inColumn: Boolean = false,
    threadBeside: Boolean = false,
    /** The app's state, for the coordinator sheet, Persi's machines and the copies of a project. */
    state: AppState = AppState(),
    /** Where the chat's buttons lead outside it. */
    links: ChatLinks = ChatLinks(),
    /**
     * The root chat's menu, which opens the drawer, in place of Back (as the iPhone's root chat
     * has); null keeps Back.
     */
    onMenu: (() -> Unit)? = null,
    /** False hides Back: the root chat beside a persistent sidebar leads nowhere back. */
    showsBack: Boolean = true,
) {
    val ui by viewModel.ui.collectAsStateWithLifecycle()
    val chat = ui.chat
    val listState = rememberLazyListState()
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    // The composer's focus, hoisted so a focused send can keep the reader's place.
    var composerFocused by remember { mutableStateOf(false) }
    fun hideKeyboard() {
        if (!composerFocused) return
        focusManager.clearFocus()
        keyboard?.hide()
    }
    // Files a reply linked to, open in the viewer: the top one shows, the ones below keep their place.
    var hostFiles by rememberSaveable { mutableStateOf(emptyList<String>()) }
    // The open sheet: the model picker, its options, handoff, the increment or thread info.
    var sheet by rememberSaveable { mutableStateOf<ChatSheet?>(null) }
    val changeModel: (() -> Unit)? = if (ui.canChangeModel) {
        { sheet = if (viewModel.coordinatorProject != null) ChatSheet.Coordinator else ChatSheet.ModelPicker }
    } else null
    // A Persi conversation can continue on another linked machine.
    val continuePersonal: (() -> Unit)? = if (viewModel.isPersonal()) ({ sheet = ChatSheet.Personal }) else null
    // A linked Persi goes back to the machine chosen on this phone once it is connected again and
    // nothing holds the chat where it is: the app's seat watcher reads this chat's hold.
    SeatHoldReport(viewModel.target, viewModel.target is ChatTarget.Aide && ui.seatHold.holds, links.holdSeat)
    fun act(action: ConnectionAction) {
        when (action) {
            ConnectionAction.Reconnect -> viewModel.reconnect()
            ConnectionAction.ConnectionOptions -> onConnectionOptions?.invoke()
            ConnectionAction.Persi -> links.openPersiSettings?.invoke()
            ConnectionAction.Machines -> links.openMachines?.invoke()
            // The one move that takes the draft along, as the iPhone's `showOrchestrator`.
            is ConnectionAction.ContinueOn -> chooseCoordinator(viewModel, links, CoordinatorDestination.View(action.member.ref), carriesDraft = true)
        }
    }
    val baseActions = remember(viewModel) {
        RowActions(
            onDecision = viewModel::respond,
            onAccess = viewModel::answerAccess,
            onOpenThread = onOpenThread,
            onToggleFold = viewModel::toggleFold,
            onLoadWithheld = viewModel::loadWithheld,
            onOpenLink = { url, label -> viewModel.openThreadLink(url, label, onOpenThread) },
            onOpenFile = { path -> hostFiles = hostFiles + path },
        )
    }
    val actions = remember(baseActions, changeModel != null) { baseActions.withChangeModel(changeModel) }
    val context = LocalContext.current
    // "Voice or video memo" from the Attach menu: one recording at a time, closed with the sheet.
    // Held by the view model, so the sheet and its camera result survive a rotation.
    val memo by viewModel.memo.collectAsStateWithLifecycle()
    val memoParts = LocalMemoParts.current
    // Talk started from anywhere (the sidebar, a shortcut) stops this chat's dictation first, and
    // dictation started here ends a Talk turn that listens.
    val talkHost = com.specwithcode.android.ui.voice.LocalTalk.current
    DisposableEffect(talkHost, viewModel) {
        val unregister = talkHost?.stopsDictation(viewModel::stopDictation)
        viewModel.beforeMicrophone = { talkHost?.microphoneWanted() }
        onDispose {
            unregister?.invoke()
            viewModel.beforeMicrophone = {}
        }
    }
    // Toasts and leaving after an action, each once.
    LaunchedEffect(viewModel) {
        viewModel.chatEvents.collect { event ->
            when (event) {
                is ChatEvent.Toast -> scope.launch { snackbar.showSnackbar(event.text) }
                ChatEvent.Leave -> onLeave()
            }
        }
    }
    // Leaving the chat, or another screen covering it, stops the mic, puts the keyboard away so
    // navigation never brings it back over a hidden composer, and writes the draft.
    DisposableEffect(viewModel) {
        onDispose {
            focusManager.clearFocus()
            viewModel.stopDictation()
            viewModel.flushDrafts()
        }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    // Back from the background: a long absence with nothing typed returns to reading; a short one
    // keeps the keyboard, as a dictation keyboard's trip to its own app must.
    val leftAt = remember { longArrayOf(0L) }
    val latestUi by rememberUpdatedState(ui)
    val hardwareKeyboardNow by rememberUpdatedState(hardwareKeyboardAttached())
    DisposableEffect(lifecycle, viewModel) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                if (leftAt[0] == 0L) leftAt[0] = android.os.SystemClock.elapsedRealtime()
                viewModel.stopDictation()
                viewModel.flushDrafts()
            }
            if (event == Lifecycle.Event.ON_START && leftAt[0] != 0L) {
                val away = android.os.SystemClock.elapsedRealtime() - leftAt[0]
                leftAt[0] = 0L
                if (composerFocused && ComposerFocusPolicy.resignsOnReturn(away, latestUi.hasDraft, hardwareKeyboardNow)) {
                    focusManager.clearFocus()
                    keyboard?.hide()
                }
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    // Pictures in replies load through URLs this chat's machine signs; a reconnect retries them.
    val imageLoader = remember(viewModel, chat.machineOnline) {
        MarkdownImageLoader("${viewModel.target.environmentId}-${chat.machineOnline}") { path, thumbnail -> viewModel.hostFileURL(path, thumbnail) }
    }
    var rowLimit by rememberSaveable(viewModel.target, ui.detail.rawValue) { mutableIntStateOf(TranscriptWindow.STEP) }
    val concise = ui.detail == TimelineDetail.Concise
    var reveal by remember(viewModel, HistoryReveal.scope(chat, ui.detail)) {
        mutableStateOf(if (concise) HistoryReveal() else null)
    }
    // Follow the newest row as the reply streams in and the live fold counts steps. Keyed on the
    // tail, not the row count, so opening a fold further up does not jump to the end.
    val rows = ui.rows
    val window = TranscriptWindow.shown(rows, rowLimit)
    val typing = ui.showsTyping
    // "Show earlier messages" sits above the rows while any are hidden.
    val leading = if (window.hidden > 0 || chat.hasMoreHistory) 1 else 0
    val lastRow = rows.lastOrNull()
    // Follow the tail only while the reader is at it (as on iPhone). Any scroll the screen did
    // not make itself (a drag, a fling, TalkBack, "Show earlier") stops following once it leaves
    // the end; reaching the very end resumes it; sending does too, unless the reader is scrolled
    // up past "Scroll to latest" with the keyboard open. Following pins the end of the last row, so a reply taller than
    // the screen stays on its newest line, and a smaller viewport (the keyboard opening) pins it again.
    var following by remember { mutableStateOf(true) }
    val pinning = remember { intArrayOf(0) }
    val tailIndex by rememberUpdatedState(window.rows.lastIndex + leading + if (typing) 1 else 0)
    suspend fun pin() {
        if (tailIndex < 0) return
        pinning[0]++
        try {
            listState.scrollToItem(tailIndex, scrollOffset = Int.MAX_VALUE / 4)
        } catch (lost: CancellationException) {
            // A held drag outranks this scroll and rejects it; only our own cancellation ends
            // the caller, so the observers stay alive for the next resize or token.
            currentCoroutineContext().ensureActive()
        } finally {
            pinning[0]--
        }
    }
    LaunchedEffect(listState) {
        // Keyed on position only: a growing row changes how far is left, not where the reader is.
        snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }.collect {
            if (!listState.canScrollForward) following = true else if (pinning[0] == 0) following = false
        }
    }
    LaunchedEffect(listState) {
        snapshotFlow { listState.layoutInfo.viewportSize }.collect { if (following) pin() }
    }
    LaunchedEffect(lastRow?.id, lastRow?.tailSignature(), typing) {
        if (rows.isEmpty()) return@LaunchedEffect
        if (following) pin()
    }
    // How far the newest line is below the screen; "Scroll to latest" shows past 200 dp and goes under 80.
    val density = LocalDensity.current
    var nearBottom by remember { mutableStateOf(true) }
    LaunchedEffect(listState) {
        snapshotFlow { distanceToEnd(listState) }.collect { px ->
            nearBottom = ChatRules.nearBottom(nearBottom, with(density) { px.toDp().value })
        }
    }
    LaunchedEffect(listState, reveal) {
        listState.interactionSource.interactions.collect {
            if (it is DragInteraction.Start) {
                reveal?.onReaderDrag()
                // Dragging the conversation puts the keyboard away.
                hideKeyboard()
            }
        }
    }
    // Loading is serialized by the session. Only a completed page changes
    // the cursor; a new snapshot resets the reveal even with an identical cursor.
    LaunchedEffect(reveal, chat.historyCursor, chat.loadingEarlier, chat.isLoaded, chat.earlierError, chat.isStale) {
        val batch = reveal ?: return@LaunchedEffect
        if (!chat.isLoaded || chat.loadingEarlier || chat.isStale) return@LaunchedEffect
        val anchor = batch.anchor
        if (anchor != null && !listState.isScrollInProgress && batch.shouldRestore(rows)) {
            val index = window.rows.indexOfFirst { it.id == anchor }
            if (index >= 0) try {
                listState.scrollToItem(index + leading)
            } catch (lost: CancellationException) {
                currentCoroutineContext().ensureActive()
                batch.onReaderDrag()
            }
        }
        if (chat.hasMoreHistory && batch.more(rows, chat.historyCursor, chat.earlierError)) {
            viewModel.loadEarlier()
        } else {
            reveal = null
        }
    }
    // The checklist chip: lay out enough rows for the plan, then scroll it to the top.
    var scrollTarget by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(scrollTarget, window.rows.size) {
        val id = scrollTarget ?: return@LaunchedEffect
        val index = window.rows.indexOfFirst { it.id == id }
        if (index < 0) return@LaunchedEffect
        scrollTarget = null
        try {
            listState.animateScrollToItem(index + leading)
        } catch (lost: CancellationException) {
            currentCoroutineContext().ensureActive()
        }
    }
    val kindLine = ChatKindLine.make(
        viewModel.target,
        chat.machineLabel,
        thread?.projectTitle ?: chat.projectTitle,
        thread?.projectRef,
        if (viewModel.isPersonal()) ProjectKind.Personal else null,
    )
    Scaffold(
        containerColor = Weave.colors.canvas,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = {
                    if (onMenu != null) {
                        IconButton(onClick = onMenu, modifier = Modifier.testTag("chat.menu")) {
                            Icon(Icons.Filled.Menu, contentDescription = "Projects")
                        }
                    } else if (showsBack) {
                        // A hidden column must come back from any chat, not only the root one.
                        LeadingWithSidebar {
                            IconButton(onClick = onBack, modifier = Modifier.testTag("chat.back")) {
                                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                            }
                        }
                    } else {
                        ShowSidebarButton()
                    }
                },
                title = {
                    // A coordinator's or Persi's chat leads with its avatar; Persi's bell draws as the Persi mark.
                    val avatarProject = when (val t = viewModel.target) {
                        is ChatTarget.Aide -> state.project(t.project)
                        is ChatTarget.Project -> state.project(t.project)
                        is ChatTarget.Thread -> null
                    }
                    ChatTitle(
                        avatar = if (viewModel.target is ChatTarget.Thread) null else ({ ChatTitleAvatar(avatarProject, chat.title) }),
                        title = chat.title,
                        line = kindLine?.text ?: chat.subtitle,
                        shortLine = kindLine?.shortText,
                        lineKind = kindLine?.kind,
                        isThread = viewModel.target is ChatTarget.Thread,
                        onTitle = if (viewModel.target is ChatTarget.Thread) {
                            if (thread != null) ({ sheet = ChatSheet.Info }) else null
                        } else onOpenProjectSettings,
                        lineHint = kindLine?.hint.takeIf { onOpenCoordinator != null },
                        onLine = kindLine?.coordinator?.takeIf { onOpenCoordinator != null }?.let { coordinator -> { onOpenCoordinator?.invoke(coordinator) } },
                    )
                },
                actions = {
                    extraActions()
                    ShowMenu(ui, viewModel::setDetail, viewModel::setDetailForThisThread, viewModel::setReplyStyle, continuePersonal)
                    if (viewModel.target is ChatTarget.Thread && thread != null) {
                        ThreadMenu(
                            thread,
                            machine = chat.machineLabel,
                            onAction = viewModel::perform,
                            showsHandoff = continuePersonal == null,
                            onSheet = { sheet = it },
                            onCopyId = {
                                copyText(context, "Thread ID", thread.ref.threadId)
                                scope.launch { snackbar.showSnackbar("Copied") }
                            },
                        )
                    }
                },
            )
        },
    ) { padding ->
        BoxWithConstraints(Modifier.fillMaxSize().padding(padding).imePadding()) {
            // The room between the header and the keyboard; the access card takes at most 45% of it.
            val accessMax = maxHeight * 0.45f
            val connectionNotice = ui.connectionNotice
            Column(Modifier.fillMaxSize()) {
                header(connectionNotice?.coveredMachine)
                Box(
                    Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        // A tap on the conversation puts the keyboard away, even when there is too
                        // little to scroll. It watches without taking the tap, so rows and links still get it.
                        .pointerInput(Unit) {
                            awaitEachGesture {
                                awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                                if (waitForUpOrCancellation(PointerEventPass.Initial) != null) hideKeyboard()
                            }
                        },
                    contentAlignment = Alignment.TopCenter,
                ) {
                    val failed = chat.loadError
                    when {
                        failed != null -> Column(Modifier.widthIn(max = WeaveSize.readableColumn).padding(WeaveSpacing.gutter)) {
                            if (CoordinatorRecovery.limitMessage(failed, false, null) != null) {
                                ChatErrorBanner(failed, changeModel = changeModel)
                            } else {
                                LoadFailedTranscript(failed, viewModel::reload)
                            }
                        }
                        !chat.isLoaded && ChatConnection.showsOfflineTranscript(chat, ui.machineSummary) -> OfflineTranscriptView(
                            ChatConnection.offlineTranscript(viewModel.target, chat, ui.machineSummary, ui.waitingMachines, ui.reachable, connect = links.openPersiSettings != null),
                            ui.thisPhoneLine,
                            ::act,
                        )
                        !chat.isLoaded -> LoadingTranscript(onConnectionOptions)
                        rows.isEmpty() && chat.historyCursor == null -> {
                            val (title, message) = emptyTranscriptText(viewModel.target, chat.title, chat.machineLabel)
                            EmptyTranscript(title, message)
                        }
                        else -> CompositionLocalProvider(LocalMarkdownImageLoader provides imageLoader) {
                            LazyColumn(
                                state = listState,
                                modifier = Modifier.fillMaxSize().widthIn(max = WeaveSize.readableColumn).testTag("chat.transcript"),
                                contentPadding = PaddingValues(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s4),
                                verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
                            ) {
                                if (window.hidden > 0 || chat.hasMoreHistory) {
                                    item(key = "chat.showEarlier") {
                                        // Rows held on the phone first, then older pages from the machine.
                                        ShowEarlierButton(window.hidden, loading = chat.loadingEarlier, error = chat.earlierError, stale = chat.isStale) {
                                            following = false
                                            reveal = HistoryReveal(rows, window.hidden, if (concise) 24 else 1, chat.historyPin)
                                            rowLimit += TranscriptWindow.STEP
                                        }
                                    }
                                }
                                items(window.rows, key = { it.id }) { row ->
                                    ProvideAttachmentSource(viewModel.attachmentSource, chat.machineOnline) { TranscriptRowView(row, ui.busyRequests, actions, withheld = ui.withheld[row.id]) }
                                }
                                if (typing) {
                                    item(key = "typing-indicator") { TypingIndicator(Modifier.padding(start = WeaveSpacing.s2)) }
                                }
                            }
                        }
                    }
                    // Over the transcript, not in the composer, so the composer's height never moves it.
                    androidx.compose.animation.AnimatedVisibility(
                        visible = !nearBottom && chat.isLoaded && rows.isNotEmpty(),
                        enter = fadeIn(),
                        exit = fadeOut(),
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .widthIn(max = WeaveSize.readableColumn)
                            .fillMaxWidth()
                            .padding(horizontal = WeaveSpacing.gutter)
                            .padding(bottom = WeaveSpacing.s2),
                    ) {
                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                            ScrollToLatestButton {
                                following = true
                                scope.launch {
                                    try {
                                        if (tailIndex >= 0) listState.animateScrollToItem(tailIndex, Int.MAX_VALUE / 4)
                                    } catch (lost: CancellationException) {
                                        currentCoroutineContext().ensureActive()
                                    }
                                    pin()
                                }
                            }
                        }
                    }
                }
                val pending = ui.pendingAccesses
                val configuration = androidx.compose.ui.platform.LocalConfiguration.current
                val wideScreen = com.specwithcode.android.ui.home.WeaveLayoutClass.of(configuration.screenWidthDp.dp) == com.specwithcode.android.ui.home.WeaveLayoutClass.Wide
                val hardwareKeyboard = hardwareKeyboardAttached()
                Composer(
                    focusNow = focusComposer,
                    onFocusTaken = onComposerFocused,
                    wide = wideScreen,
                    hardwareKeyboard = hardwareKeyboard,
                    grantsFocus = { isEmpty -> focusIsFresh() && ComposerFocusPolicy.grants(focusReason, isEmpty, wideScreen, hardwareKeyboard) },
                    focusesOnOpen = ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard, inColumn, threadBeside),
                    placeholder = ComposerRules.placeholder(
                        viewModel.target,
                        ui.showsRunning,
                        besideCoordinator = inColumn,
                        coordinatorChoices = (viewModel.target as? ChatTarget.Project)?.let { t ->
                            state.project(t.project)?.let { com.specwithcode.sync.CoordinatorSwitcher.choices(it.members, t.project).size }
                        } ?: 0,
                        machine = chat.machineLabel,
                        sidebarVisible = LocalSidebarVisible.current,
                    ),
                    ui = ui,
                    onDraft = { text, edit -> viewModel.setDraft(text, edit) },
                    onSend = {
                        following = followsAfterSend(following, nearBottom, composerFocused)
                        viewModel.send()
                    },
                    onStop = viewModel::stop,
                    onDismissError = viewModel::dismissError,
                    onDismissActionError = viewModel::dismissActionError,
                    onDismissDictationError = viewModel::dismissDictationError,
                    changeModel = changeModel,
                    onFocusChanged = { composerFocused = it },
                    controls = { ComposerControls(ui, onSheet = { sheet = it }) },
                    agents = if (LocalSidebarVisible.current && ui.workingAgents > 0) ({
                        AgentsButton(ui.workingAgents) {
                            val project = viewModel.coordinatorProject
                            if (project != null) {
                                links.openOverview?.invoke(project)
                            } else {
                                // A thread's first running subagent.
                                rows.firstOrNull { it.isRunningSubagent }?.let { row ->
                                    following = false
                                    rowLimit = TranscriptWindow.limitRevealing(row.id, rows, rowLimit)
                                    scrollTarget = row.id
                                }
                            }
                        }
                    }) else null,
                    onPlan = {
                        ChatRules.lastPlanId(rows)?.let { id ->
                            following = false
                            rowLimit = TranscriptWindow.limitRevealing(id, rows, rowLimit)
                            scrollTarget = id
                        }
                    },
                    notices = {
                        connectionNotice?.let { notice ->
                            ChatBanner(
                                notice.message,
                                notice.kind,
                                Modifier.testTag("chat.connection"),
                                actionLabel = notice.action?.title,
                                onAction = notice.action?.let { action -> { act(action) } },
                                maxLines = if (isShortScreen()) 2 else Int.MAX_VALUE,
                            )
                        }
                        ui.teamRulesNotice?.let { notice ->
                            ChatBanner(
                                notice.message,
                                ChatBannerKind.Warn,
                                Modifier.testTag("composer.teamRules"),
                                title = notice.title,
                                actionLabel = notice.switchTitle,
                                onAction = if (notice.switchTo != null) ({ viewModel.lowerMode(notice) }) else null,
                                maxLines = if (isShortScreen()) 2 else Int.MAX_VALUE,
                            )
                        }
                        chat.lastError?.let { error ->
                            ChatErrorBanner(error, Modifier.testTag("composer.lastError"), changeModel = changeModel, dismiss = viewModel::dismissLastError)
                        }
                    },
                    access = {
                        // Answering the newest brings up the next one, moving in from the bottom.
                        AnimatedContent(
                            targetState = pending.lastOrNull(),
                            contentKey = { it?.itemId },
                            transitionSpec = { (slideInVertically { it / 2 } + fadeIn()) togetherWith fadeOut() },
                            label = "access",
                        ) { request ->
                            if (request != null) {
                                PendingAccessCard(request, pending.size, request.itemId in ui.busyRequests, accessMax) { viewModel.answerAccess(request, it) }
                            }
                        }
                    },
                    input = remember(viewModel) {
                        ComposerInputActions(
                            onAddPhotos = viewModel::addPhotos,
                            onRemovePhoto = viewModel::removePhoto,
                            onToggleDictation = viewModel::toggleDictation,
                            onDictationDenied = viewModel::dictationDenied,
                            onError = viewModel::showError,
                            onStopDictation = viewModel::stopDictation,
                            onMemo = { viewModel.openMemo(memoParts.transcriber(context.applicationContext)) },
                        )
                    },
                )
            }
        }
    }
    ChatSheets(sheet, ui, viewModel, thread, onOpenThread, context, state, links, onToast = { text -> scope.launch { snackbar.showSnackbar(text) } }) { sheet = null }
    memo?.let { flow ->
        RecordedMemoSheet(flow, memoParts, onAddToDraft = viewModel::appendToDraft) { viewModel.closeMemo() }
    }
    ChatHostFiles(viewModel, hostFiles, imageLoader, onChange = { hostFiles = it }) { url, label -> viewModel.openThreadLink(url, label, onOpenThread) }
}

/** How far the end of the last row is below the visible bottom, in pixels; far when it is not laid out. */
/**
 * A coordinator choice: the app's router keeps it and navigates, else the chat resolves it itself.
 * Only [carriesDraft] moves the unsent draft to the chat it opens.
 */
private fun chooseCoordinator(viewModel: ChatViewModel, links: ChatLinks, destination: CoordinatorDestination, carriesDraft: Boolean = false) {
    val from = viewModel.coordinatorProject ?: (destination as? CoordinatorDestination.View)?.ref
    val route = links.choose
    if (route != null && from != null) route(destination, from, carriesDraft) else viewModel.coordinatorDestination(destination)?.let { links.go(it, carriesDraft) }
}

private fun distanceToEnd(listState: androidx.compose.foundation.lazy.LazyListState): Int {
    val info = listState.layoutInfo
    val last = info.visibleItemsInfo.lastOrNull() ?: return 0
    if (last.index < info.totalItemsCount - 1) return 100_000
    return maxOf(0, last.offset + last.size - (info.viewportEndOffset - info.afterContentPadding))
}

/** A landscape phone: little height, so the composer stays small. */
@Composable
private fun isShortScreen(): Boolean = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() } < 480.dp

/** The chat's title and the line under it. Tapping the title opens details; the line can go back to the coordinator. */
@Composable
private fun ChatTitle(
    avatar: (@Composable () -> Unit)?,
    title: String,
    line: String,
    shortLine: String?,
    lineKind: ChatKindLine.Kind?,
    isThread: Boolean,
    onTitle: (() -> Unit)?,
    lineHint: String?,
    onLine: (() -> Unit)?,
) {
    if (avatar == null) {
        ChatTitleText(title, line, shortLine, lineKind, isThread, onTitle, lineHint, onLine)
        return
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        avatar()
        ChatTitleText(title, line, shortLine, lineKind, isThread, onTitle, lineHint, onLine)
    }
}

/** The project's or Persi's avatar beside the title, as the iPhone's title capsule draws it. */
@Composable
private fun ChatTitleAvatar(project: ProjectSummary?, title: String) {
    val modifier = Modifier.testTag("chat.avatar")
    if (project != null) ProjectSummaryAvatar(project, modifier, size = WeaveSize.titleTile) else ProjectAvatar(ProjectIcon.None, title, modifier, size = WeaveSize.titleTile)
}

@Composable
private fun ChatTitleText(
    title: String,
    line: String,
    shortLine: String?,
    lineKind: ChatKindLine.Kind?,
    isThread: Boolean,
    onTitle: (() -> Unit)?,
    lineHint: String?,
    onLine: (() -> Unit)?,
) {
    Column {
        Text(
            title,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .then(
                    if (onTitle != null) {
                        Modifier.clickable(role = Role.Button, onClickLabel = if (isThread) "Shows thread details" else "Opens project settings", onClick = onTitle)
                    } else Modifier,
                )
                .testTag("chat.title"),
        )
        if (line.isNotEmpty()) {
            val tint = if (onLine != null) Weave.colors.iris else Weave.colors.muted
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .then(if (onLine != null) Modifier.clickable(role = Role.Button, onClickLabel = lineHint, onClick = onLine) else Modifier)
                    .semantics(mergeDescendants = true) {}
                    .testTag("chat.kind"),
            ) {
                // The kind's glyph, as the iPhone's title capsule draws it; the words say the same.
                if (lineKind != null) {
                    Icon(
                        if (lineKind == ChatKindLine.Kind.Coordinator) Icons.Filled.Hub else Icons.AutoMirrored.Outlined.Chat,
                        contentDescription = null,
                        tint = tint,
                        modifier = Modifier.size(12.dp).testTag("chat.kind.glyph"),
                    )
                }
                // The full line when it fits, else the short one, which truncates last.
                val style = MaterialTheme.typography.bodySmall
                androidx.compose.foundation.layout.BoxWithConstraints {
                    val measurer = androidx.compose.ui.text.rememberTextMeasurer()
                    val fits = shortLine == null || shortLine == line ||
                        measurer.measure(line, style, maxLines = 1, softWrap = false).size.width <= constraints.maxWidth
                    Text(
                        if (fits) line else shortLine.orEmpty(),
                        style = style,
                        color = tint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/** Back to the newest line, once the reader is well above it. */
@Composable
private fun ScrollToLatestButton(onClick: () -> Unit) {
    IconButton(
        onClick = onClick,
        modifier = Modifier
            .size(WeaveSize.minTap)
            .clip(CircleShape)
            .background(Weave.colors.panel)
            .border(0.5.dp, Weave.colors.line, CircleShape)
            .testTag("chat.scrollToLatest"),
    ) {
        Icon(Icons.Filled.KeyboardArrowDown, contentDescription = "Scroll to latest", tint = Weave.colors.ink)
    }
}

/** The sheets a thread opens over its chat. */
enum class ChatSheet { ModelPicker, ModelOptions, Handoff, Increment, Info, Coordinator, Personal }

/** The increment pill and the model chip, above the message box. */
@Composable
private fun RowScope.ComposerControls(ui: ChatUi, onSheet: (ChatSheet) -> Unit) {
    ui.increment?.let { progress ->
        IncrementPill(progress.settledCount, progress.tasks.size, onClick = { onSheet(ChatSheet.Increment) })
    }
    // A coordinator or Persi chat: its machine and model, which open the coordinator sheet.
    ui.coordinatorLabel?.let { label -> CoordinatorButton(label) { onSheet(ChatSheet.Coordinator) } }
    val composer = ui.composer
    if (composer != null && ui.showsModelOptions) {
        ModelOptionsChip(
            model = composer.chosenName ?: "Model",
            brand = composer.chosenBrand,
            traits = composer.chosenTraits,
            runtimeMode = composer.thread?.runtimeMode,
            canChooseModel = composer.canChooseModel,
            hasPendingChanges = composer.hasPendingChanges,
            hasPendingModel = composer.draft.pick != null,
            onChooseModel = { onSheet(ChatSheet.ModelPicker) },
            onOptions = { onSheet(ChatSheet.ModelOptions) },
        )
    }
}

@Composable
private fun ChatSheets(
    sheet: ChatSheet?,
    ui: ChatUi,
    viewModel: ChatViewModel,
    thread: ThreadSummary?,
    onOpenThread: (ThreadRef) -> Unit,
    context: android.content.Context,
    state: AppState,
    links: ChatLinks,
    onToast: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val ref = (viewModel.target as? ChatTarget.Thread)?.thread
    val composer = ui.composer
    when (sheet) {
        ChatSheet.ModelPicker -> if (composer != null) ModelPickerSheet(
            models = composer.choices,
            selectedId = composer.chosenId,
            recentIds = ui.recentModelIds,
            onPick = viewModel::setModel,
            onDismiss = onDismiss,
            unlisted = composer.unlisted,
            onDropPick = viewModel::dropModelPick,
            machine = ui.chat.machineLabel.ifEmpty { null },
        ) else onDismiss()
        ChatSheet.ModelOptions -> if (composer != null) ModelOptionsSheet(
            model = composer.chosenName ?: "Model",
            traits = composer.chosenTraits,
            runtimeMode = composer.thread?.runtimeMode,
            onSet = viewModel::setOption,
            onAccess = viewModel::setAccess,
            onDismiss = onDismiss,
        ) else onDismiss()
        ChatSheet.Coordinator -> CoordinatorSheet(viewModel, ui, state, onDestination = { destination ->
            chooseCoordinator(viewModel, links, destination)
        }, onDismiss = onDismiss)
        ChatSheet.Personal -> PersonalContinuationSheet(viewModel, ui, state, onContinue = { next, toast ->
            toast?.let(onToast)
            onOpenThread(next)
        }, onDismiss = onDismiss)
        ChatSheet.Handoff -> if (ref != null) HandoffSheet(viewModel.engine, ref, viewModel.isSample, onOpenThread, onDismiss) else onDismiss()
        ChatSheet.Increment -> IncrementSheet(viewModel.engine, viewModel.target, ui.chat.machineLabel.ifEmpty { null }, onDismiss)
        ChatSheet.Info -> if (ref != null) ThreadInfoSheet(
            thread = ref,
            summary = thread,
            machine = ui.chat.machineLabel.ifEmpty { null },
            onCopyId = { id ->
                context.getSystemService(android.content.ClipboardManager::class.java)
                    ?.setPrimaryClip(android.content.ClipData.newPlainText("Thread ID", id))
            },
            onDismiss = onDismiss,
        ) else onDismiss()
        null -> Unit
    }
}

@Composable
private fun ShowEarlierButton(hidden: Int, loading: Boolean = false, error: String? = null, stale: Boolean = false, onClick: () -> Unit) {
    androidx.compose.foundation.layout.Column(Modifier.fillMaxWidth()) {
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.testTag("chat.earlierError")) }
        TextButton(
            onClick = onClick,
            // Cached content with nothing held here would need the machine, which is not live.
            enabled = ChatRules.earlierEnabled(loading, hidden, stale),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = WeaveSize.minTap)
                .semantics { stateDescription = if (hidden > 0) "$hidden earlier messages" else "Load from the machine" }
                .testTag("chat.showEarlier"),
        ) {
            Text(ChatRules.earlierLabel(loading, error), style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
        }
    }
}

@Composable
private fun ThreadMenu(
    thread: ThreadSummary,
    machine: String,
    onAction: (ThreadAction) -> Unit,
    showsHandoff: Boolean,
    onSheet: (ChatSheet) -> Unit,
    onCopyId: () -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    var renaming by rememberSaveable { mutableStateOf(false) }
    // Confirm dialogs survive rotation, as the rename dialog does.
    var archiving by rememberSaveable { mutableStateOf(false) }
    var deleting by rememberSaveable { mutableStateOf(false) }
    var modes by remember { mutableStateOf(false) }
    IconButton(onClick = { open = true }, modifier = Modifier.testTag("chat.menu")) {
        Icon(Icons.Filled.MoreVert, contentDescription = "Thread actions")
    }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
        // A Persi thread continues on another machine in a new topic instead of a handoff.
        if (showsHandoff) {
            MenuItem("Check handoff options…", "chat.menu.handoff") { open = false; onSheet(ChatSheet.Handoff) }
        } else {
            MenuItem(PersonalContinuationRules.MENU_TITLE, "chat.menu.personal") { open = false; onSheet(ChatSheet.Personal) }
        }
        MenuItem("SpecWeave increment", "chat.menu.increment") { open = false; onSheet(ChatSheet.Increment) }
        MenuItem("Thread info", "chat.menu.info") { open = false; onSheet(ChatSheet.Info) }
        HorizontalDivider()
        MenuItem(if (thread.isPinned) "Unpin" else "Pin", "chat.menu.pin") {
            open = false
            onAction(if (thread.isPinned) ThreadAction.Unpin else ThreadAction.Pin)
        }
        MenuItem("Copy ID", "chat.menu.copyId") { open = false; onCopyId() }
        HorizontalDivider()
        MenuItem("Rename…", "chat.menu.rename") { open = false; renaming = true }
        MenuItem(if (thread.isResolved) "Reopen" else "Resolve", "chat.menu.resolve") {
            open = false
            onAction(if (thread.isResolved) ThreadAction.Unresolve else ThreadAction.Resolve)
        }
        MenuItem("Mark unread", "chat.menu.unread") { open = false; onAction(ThreadAction.MarkUnread) }
        MenuItem("Change runtime mode", "chat.menu.mode") { open = false; modes = true }
        HorizontalDivider()
        MenuItem("Archive", "chat.menu.archive") { open = false; archiving = true }
        DropdownMenuItem(
            text = { Text("Delete", color = Weave.colors.fail) },
            onClick = { open = false; deleting = true },
            modifier = Modifier.testTag("chat.menu.delete"),
        )
    }
    if (renaming) {
        var title by rememberSaveable { mutableStateOf(thread.title) }
        AlertDialog(
            onDismissRequest = { renaming = false },
            title = { Text("Rename thread") },
            text = { OutlinedTextField(title, { title = it }, singleLine = true, label = { Text("Name") }, modifier = Modifier.testTag("rename.input")) },
            confirmButton = {
                TextButton(
                    onClick = {
                        renaming = false
                        val name = title.trim()
                        if (name.isNotEmpty()) onAction(ThreadAction.Rename(name))
                    },
                    enabled = title.isNotBlank(),
                    modifier = Modifier.testTag("rename.confirm"),
                ) { Text("Rename") }
            },
            dismissButton = { TextButton(onClick = { renaming = false }) { Text("Cancel") } },
        )
    }
    if (modes) {
        AlertDialog(
            onDismissRequest = { modes = false },
            title = { Text("Runtime mode") },
            text = {
                Column {
                    Text("Takes effect on the next turn.", style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                    for (mode in RuntimeModeChoice.entries) {
                        TextButton(onClick = { modes = false; onAction(ThreadAction.SetRuntimeMode(mode)) }, modifier = Modifier.fillMaxWidth()) {
                            Text(mode.label, modifier = Modifier.fillMaxWidth())
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { modes = false }) { Text("Cancel") } },
        )
    }
    if (archiving) {
        AlertDialog(
            onDismissRequest = { archiving = false },
            title = { Text("Archive this thread?") },
            text = { Text("It leaves your lists. You can find it again in Persi on $machine.") },
            confirmButton = {
                TextButton(onClick = { archiving = false; onAction(ThreadAction.Archive) }, modifier = Modifier.testTag("archive.confirm")) { Text("Archive thread") }
            },
            dismissButton = { TextButton(onClick = { archiving = false }) { Text("Cancel") } },
        )
    }
    if (deleting) {
        AlertDialog(
            onDismissRequest = { deleting = false },
            title = { Text("Delete this thread?") },
            text = { Text("This removes the thread and its history from $machine. It can't be undone.") },
            confirmButton = {
                TextButton(onClick = { deleting = false; onAction(ThreadAction.Delete) }, modifier = Modifier.testTag("delete.confirm")) {
                    Text("Delete thread", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { deleting = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun MenuItem(label: String, tag: String, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(label) }, onClick = onClick, modifier = Modifier.testTag(tag))
}

/**
 * Whether the transcript follows a send, from the screen's two scroll flags: [following] (at the
 * very end) and [nearBottom] (within the "Scroll to latest" threshold). The rule reads the second,
 * as the iPhone's `isNearBottom`: a reader a little above the end, with no button to get back,
 * still sees the sent message and its reply.
 */
internal fun followsAfterSend(following: Boolean, nearBottom: Boolean, composerFocused: Boolean): Boolean =
    following || ComposerRules.followsSend(nearBottom, composerFocused)

/**
 * Keeps the composer field and the view model's draft in step. The field numbers its edits; a
 * draft is shown only when it includes the latest one, so a late snapshot (a typing echo, or a
 * dictation write collected before newer typing) never overwrites what the person typed since.
 */
internal class FieldDraftSync(private var edits: Long) {
    /** The text the field should now show for this draft, or null to leave the field as it is. */
    fun reconcile(fieldText: String, draft: String, draftEdit: Long): String? {
        if (draftEdit < edits || draft == fieldText) return null
        edits = draftEdit
        return draft
    }

    /** Numbers a new edit of the field. */
    fun nextEdit(): Long = ++edits
}

/**
 * The message box with Attach, the mic and one trailing button: Send, or Stop while a run works
 * and the field is empty. Typing and the mic stay on while sending is blocked; the reason shows
 * above the field and the draft is kept.
 */
@Composable
fun Composer(
    ui: ChatUi,
    onDraft: (String, Long) -> Unit,
    onSend: () -> Unit,
    onStop: () -> Unit,
    onDismissError: () -> Unit,
    /** Puts away the failed action's banner only; defaults to [onDismissError]. */
    onDismissActionError: () -> Unit = onDismissError,
    /** Puts away why dictation stopped only; defaults to [onDismissError]. */
    onDismissDictationError: () -> Unit = onDismissError,
    /** "Change model" beside a usage limit in the failed action's banner. */
    changeModel: (() -> Unit)? = null,
    /** The field gained or lost focus. */
    onFocusChanged: (Boolean) -> Unit = {},
    /** The increment pill and model chip, beside the plan chip. */
    controls: @Composable RowScope.() -> Unit = {},
    /** "N agents" above the controls, beside the sidebar. */
    agents: (@Composable () -> Unit)? = null,
    /** The checklist chip scrolls to the plan. */
    onPlan: () -> Unit = {},
    /** Notices stacked above the field: Team rules, then a failed send. */
    notices: @Composable () -> Unit = {},
    /** The access request waiting here, answered above the field. */
    access: @Composable () -> Unit = {},
    input: ComposerInputActions = ComposerInputActions(),
    /** Asked to take focus once, as a new chat opens; [onFocusTaken] says the request is used up. */
    focusNow: Boolean = false,
    onFocusTaken: () -> Unit = {},
    /** A wide screen has no drawer to wait for. */
    wide: Boolean = false,
    /** One is attached, so focusing the field raises no software keyboard. */
    hardwareKeyboard: Boolean = false,
    /** A hardware keyboard focuses the field as the chat comes on screen ([ComposerFocusPolicy.focusesOnOpen]). */
    focusesOnOpen: Boolean = false,
    /** The field's hint; null uses the chat's own ([ChatUi.composerHint]). */
    placeholder: String? = null,
    /** Whether the request is granted, once it is known whether the conversation is empty (null: not known). */
    grantsFocus: (isEmpty: Boolean?) -> Boolean = { true },
) {
    val colors = Weave.colors
    val chat = ui.chat
    val context = androidx.compose.ui.platform.LocalContext.current
    val short = isShortScreen()
    val focus = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    var focused by remember { mutableStateOf(false) }
    val latestUi by rememberUpdatedState(ui)
    val latestGrants by rememberUpdatedState(grantsFocus)
    val latestCovered by rememberUpdatedState(com.specwithcode.android.ui.home.LocalChatCovered.current)
    LaunchedEffect(focusNow) {
        if (!focusNow) return@LaunchedEffect
        // After the drawer has closed, as on the iPhone, so the keyboard does not race it.
        if (!wide) kotlinx.coroutines.delay(ComposerFocusPolicy.DRAWER_WAIT_MILLIS)
        // Whether there is history is known once the conversation has loaded.
        kotlinx.coroutines.withTimeoutOrNull(ComposerFocusPolicy.HISTORY_WAIT_MILLIS) {
            snapshotFlow { latestUi.chat.isEmptyConversation }.first { it != null }
        }
        // Used up either way, so it can never raise the keyboard later.
        val granted = latestGrants(latestUi.chat.isEmptyConversation)
        onFocusTaken()
        if (granted && !latestCovered()) runCatching { focus.requestFocus() }
    }
    // Only a hardware keyboard focuses a chat as it opens: it raises no keyboard over the chat.
    // Nothing may cover the chat by then, as the iPhone's `isUncovered`: keys typed into an open
    // drawer must not land in a draft behind it.
    val latestFocusesOnOpen by rememberUpdatedState(focusesOnOpen)
    LaunchedEffect(Unit) {
        if (!latestFocusesOnOpen) return@LaunchedEffect
        if (!wide) kotlinx.coroutines.delay(ComposerFocusPolicy.DRAWER_WAIT_MILLIS)
        if (latestFocusesOnOpen && !latestCovered()) runCatching { focus.requestFocus() }
    }
    // Unplugging the keyboard would raise the software one over a chat that was only being read.
    val hadHardwareKeyboard = remember { booleanArrayOf(hardwareKeyboard) }
    LaunchedEffect(hardwareKeyboard) {
        val disconnected = hadHardwareKeyboard[0] && !hardwareKeyboard
        hadHardwareKeyboard[0] = hardwareKeyboard
        if (disconnected && focused && ComposerFocusPolicy.resignsOnDisconnect(latestUi.hasDraft)) focusManager.clearFocus()
    }
    // The field's own value, for the cursor dictation writes at. Replaced only when the draft
    // changes from elsewhere (dictation, a failed send), so typing keeps its IME composition. The
    // cursor stays where it was, as on the iPhone, so dictating in parts continues in place.
    var field by remember { mutableStateOf(TextFieldValue(ui.draft, TextRange(ui.draft.length))) }
    // Every edit is numbered and the view model reports the last one its draft includes, so a
    // draft that predates newer typing is skipped and nothing typed is lost.
    val sync = remember { FieldDraftSync(ui.draftEdit) }
    sync.reconcile(field.text, ui.draft, ui.draftEdit)?.let { text ->
        field = TextFieldValue(text, TextRange(field.selection.max.coerceAtMost(text.length)))
    }
    // Dictation begun with the mic as the main control keeps it there until it stops.
    var micHeld by remember { mutableStateOf(false) }
    // A device without a microphone offers no dictation: Send keeps its place.
    val hasMic = com.specwithcode.android.app.voice.rememberHasMicrophone()
    val micIsMain = ComposerRules.micIsMain(hasMic = hasMic, held = micHeld, empty = ui.isEmpty, showsStop = ui.showsStop)
    val latestMicIsMain by rememberUpdatedState(micIsMain)
    LaunchedEffect(ui.isDictating) { micHeld = ComposerRules.micHeld(ui.isDictating, latestMicIsMain) }
    // One mic action for both placements, so a permission answer survives the mic changing slot.
    val micPress = rememberMicPress(ui.isDictating, cursor = { field.selection.max }, actions = input)
    fun send() {
        // Empty the field with the send, so a keystroke landing before the view
        // model's clear starts a new draft instead of extending the sent one.
        if (ui.canSend) field = TextFieldValue("")
        onSend()
    }
    Column(
        Modifier
            .fillMaxWidth()
            .background(colors.canvas)
            .navigationBarsPadding()
            .padding(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s2),
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
    ) {
        if (agents != null && !(short && focused)) agents()
        // Landscape phones are short: while typing the increment row steps aside.
        if (!(short && focused)) {
            // Scrolls sideways when the pill, the model chip and the plan chip do not fit.
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
            ) {
                controls()
                chat.plan?.let { plan ->
                    TextButton(onClick = onPlan, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("chat.plan")) {
                        Text(ChatRules.planChip(plan.completed, plan.total), style = MaterialTheme.typography.bodySmall, color = colors.muted)
                    }
                }
            }
        }
        notices()
        // A failed action, with "Change model" beside a usage limit, then why dictation stopped,
        // each its own banner as on the iPhone, so one never hides the other.
        ui.error?.let { error ->
            ChatErrorBanner(error, Modifier.testTag("composer.notice"), changeModel = changeModel, dismiss = onDismissActionError)
        }
        ui.dictationError?.let { error ->
            if (ui.microphoneDenied) {
                ChatBanner(
                    error,
                    ChatBannerKind.Fail,
                    Modifier.testTag("composer.dictationError"),
                    actionLabel = "Open settings",
                    onAction = { onDismissDictationError(); openAppSettings(context) },
                    onDismiss = onDismissDictationError,
                )
            } else {
                ChatBanner(error, ChatBannerKind.Fail, Modifier.testTag("composer.dictationError"), onDismiss = onDismissDictationError)
            }
        }
        access()
        if (ui.photos.isNotEmpty() || ui.preparingPhotos > 0) {
            ComposerPhotoStrip(ui.photos, ui.preparingPhotos, input.onRemovePhoto)
        }
        AnimatedVisibility(ui.composerLine != null, enter = fadeIn(tween(150)), exit = fadeOut(tween(150))) {
            ui.composerLine?.let { ComposerLineView(it) }
        }
        com.specwithcode.android.ui.voice.TalkNotice("composer.talkNotice")
        AnimatedVisibility(ui.suggestion != null, enter = fadeIn(tween(150)), exit = fadeOut(tween(150))) {
            ui.suggestion?.let { suggestion ->
                SuggestionChip(suggestion) {
                    onDraft(suggestion, sync.nextEdit())
                    field = TextFieldValue(suggestion, TextRange(suggestion.length))
                    // The next tap is Send; the keyboard comes up only if asked for.
                    if (ComposerFocusPolicy.focusesOnSuggestion(hardwareKeyboard)) runCatching { focus.requestFocus() }
                }
            }
        }
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(26.dp))
                .background(colors.panel)
                .border(0.5.dp, colors.line, RoundedCornerShape(26.dp))
                // The whole capsule is the field's touch target.
                .pointerInput(Unit) { detectTapGestures { focus.requestFocus() } }
                .padding(start = WeaveSpacing.s1, end = WeaveSpacing.s1),
            verticalAlignment = Alignment.Bottom,
        ) {
            AttachButton(enabled = ui.canAttach, actions = input)
            TextField(
                value = field,
                onValueChange = {
                    if (it.text != field.text) onDraft(it.text, sync.nextEdit())
                    field = it
                },
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 52.dp)
                    .focusRequester(focus)
                    .onFocusChanged { state ->
                        focused = state.isFocused
                        onFocusChanged(state.isFocused)
                    }
                    // A hardware keyboard's Enter sends and Shift+Enter adds a line; Escape leaves the field.
                    .onPreviewKeyEvent { event ->
                        val key = when (event.key) {
                            Key.Enter, Key.NumPadEnter -> ComposerKey.Enter
                            Key.Escape -> ComposerKey.Escape
                            else -> ComposerKey.Other
                        }
                        val native = event.nativeKeyEvent
                        val soft = ComposerRules.isSoftKey(native.flags, native.deviceId, android.view.InputDevice.getDevice(native.deviceId)?.isVirtual)
                        val action = ComposerRules.keyAction(key, event.isShiftPressed, event.isCtrlPressed, event.isAltPressed, event.isMetaPressed, soft)
                        if (action == ComposerKeyAction.None) return@onPreviewKeyEvent false
                        // The key's release is used up with its press, so it never reaches the field.
                        if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent true
                        when (action) {
                            ComposerKeyAction.Send -> if (ui.canSend) send()
                            ComposerKeyAction.LeaveField -> focusManager.clearFocus()
                            ComposerKeyAction.None -> Unit
                        }
                        true
                    }
                    .testTag("composer.input"),
                placeholder = { Text(placeholder ?: ui.composerHint) },
                // Typing stays on while sending is blocked: turning the field off would close the
                // keyboard and cut dictation off mid-sentence.
                enabled = chat.loadError == null,
                maxLines = if (short) 3 else 6,
                colors = TextFieldDefaults.colors(
                    focusedContainerColor = colors.panel,
                    unfocusedContainerColor = colors.panel,
                    disabledContainerColor = colors.panel,
                    focusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                    unfocusedIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                    disabledIndicatorColor = androidx.compose.ui.graphics.Color.Transparent,
                ),
            )
            // "Talk live with Persi", in every chat while Persi is on; it stops dictation first.
            com.specwithcode.android.ui.voice.ComposerTalkButton(onBeforeTalk = input.onStopDictation)
            // Offered wherever there is a microphone, so a message can be dictated in parts. With
            // nothing to send it is the main control, in Send's place.
            if (hasMic && !micIsMain) MicButton(enabled = true, dictating = ui.isDictating, onPress = micPress)
            AnimatedContent(
                targetState = when {
                    micIsMain -> TrailingSlot.Mic
                    ui.showsStop -> TrailingSlot.Stop
                    else -> TrailingSlot.Send
                },
                transitionSpec = { (scaleIn(tween(150)) + fadeIn(tween(150))) togetherWith (scaleOut(tween(150)) + fadeOut(tween(150))) },
                label = "trailing",
            ) { slot ->
                if (slot == TrailingSlot.Mic) {
                    MicButton(enabled = true, dictating = ui.isDictating, onPress = micPress, main = true)
                } else if (slot == TrailingSlot.Stop) {
                    StopButton(enabled = ui.composerLine == null, onStop = onStop)
                } else {
                    FilledIconButton(
                        onClick = ::send,
                        enabled = ui.canSend,
                        modifier = Modifier.padding(bottom = 4.dp).size(WeaveSize.minTap).testTag("composer.send"),
                    ) {
                        Icon(Icons.AutoMirrored.Filled.Send, contentDescription = if (ui.showsRunning) "Queue message" else "Send")
                    }
                }
            }
        }
    }
}

/** What stands at the end of the composer: the mic while there is nothing to send, Stop while a run works, else Send. */
private enum class TrailingSlot { Mic, Stop, Send }

/** Stops the agent's current turn. The turning ring ties it to the reply still running. */
@Composable
private fun StopButton(enabled: Boolean, onStop: () -> Unit) {
    val colors = Weave.colors
    Box(Modifier.padding(bottom = 4.dp).size(WeaveSize.minTap), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .size(WeaveSize.innerControl)
                .clip(CircleShape)
                .background(colors.sunken)
                .clickable(enabled = enabled, role = Role.Button, onClickLabel = "Stops the agent's current turn", onClick = onStop)
                .semantics { contentDescription = "Stop reply" }
                .testTag("composer.stop"),
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(12.dp).clip(RoundedCornerShape(3.dp)).background(if (enabled) colors.ink else colors.control))
        }
        RunningRing(Modifier.size(WeaveSize.innerControl))
    }
}

@Composable
internal fun PrimaryWideButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    Button(onClick = onClick, enabled = enabled, modifier = modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap), shape = RoundedCornerShape(WeaveRadius.lg)) {
        Text(label)
    }
}
