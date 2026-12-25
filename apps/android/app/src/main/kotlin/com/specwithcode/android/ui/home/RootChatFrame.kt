package com.specwithcode.android.ui.home

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ProjectRef
import kotlinx.coroutines.launch

/**
 * Whether something covers the chat, read by a composer about to take focus by itself (the
 * iPhone's `isUncovered`): the drawer, open or opening. Outside a [RootChatFrame], never.
 */
val LocalChatCovered = staticCompositionLocalOf<() -> Boolean> { { false } }

/**
 * The frame of a chat that stands for the iPhone's root chat ([isRoot], see
 * [RootRouter.isRootChat]). On the iPhone the landing chat replaces the root: no Back leads from
 * it to a list of chats, its menu button opens the drawer, and a drawer row replaces it. So
 * here Back leaves the app, as Back on an app's first screen does, and on a phone the menu
 * opens the drawer over the chat; its rows replace the chat ([actions] already do). Beside a
 * persistent sidebar there is no drawer. [content] gets the menu action, null when there is none.
 * Any other chat is drawn as it is.
 */
@Composable
fun RootChatFrame(
    isRoot: Boolean,
    state: AppState,
    sidebar: SidebarState,
    actions: SidebarActions,
    host: RowActionHost?,
    selected: ChatTarget?,
    /** The drawer began to open over the chat: a focus request still on its way is dropped. */
    onDrawerOpens: () -> Unit = {},
    content: @Composable (onMenu: (() -> Unit)?) -> Unit,
) {
    val activity = LocalActivity.current
    BackHandler(enabled = isRoot) { activity?.moveTaskToBack(true) }
    // A wide screen with its column hidden brings the column back rather than a drawer.
    val besideSidebar = LocalSidebarVisible.current || LocalShowSidebar.current != null
    val hasDrawer = isRoot && !besideSidebar
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    fun closeDrawer() {
        scope.launch { drawer.close() }
    }
    // Widening past the breakpoint with the drawer open would leave its scrim with nothing to close it.
    LaunchedEffect(hasDrawer) { if (!hasDrawer) drawer.snapTo(DrawerValue.Closed) }
    // The drawer covers the chat; its keyboard must not stay up over the list, and no focus still
    // on its way may raise it later.
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val latestOnDrawerOpens by rememberUpdatedState(onDrawerOpens)
    LaunchedEffect(drawer) {
        snapshotFlow { drawer.targetValue == DrawerValue.Open }.collect { opening ->
            if (!opening) return@collect
            latestOnDrawerOpens()
            focusManager.clearFocus()
            keyboard?.hide()
        }
    }
    // Registered after the Back that leaves the app, so an open drawer closes first.
    BackHandler(enabled = hasDrawer && drawer.isOpen) { closeDrawer() }
    val closing = SidebarActions(
        onOpen = { closeDrawer(); actions.onOpen(it) },
        onNewThread = { ref: ProjectRef -> closeDrawer(); actions.onNewThread(ref) },
        onProjectThreads = { ref: ProjectRef -> closeDrawer(); actions.onProjectThreads(ref) },
        onEditProject = actions.onEditProject?.let { edit -> { ref: ProjectRef -> closeDrawer(); edit(ref) } },
        onNewChat = actions.onNewChat?.let { start -> { closeDrawer(); start() } },
        onSettings = actions.onSettings?.let { open -> { closeDrawer(); open() } },
        onMachine = actions.onMachine?.let { open -> { id: String -> closeDrawer(); open(id) } },
        searchContent = actions.searchContent,
        dictationLanguage = actions.dictationLanguage,
    )
    // One drawer for every chat, empty and shut where there is none, so the chat keeps its place
    // in the tree (and its state) when the layout widens or the chat stops being the root.
    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = hasDrawer,
        drawerContent = {
            if (hasDrawer) {
                ModalDrawerSheet(drawerContainerColor = Weave.colors.canvas, modifier = Modifier.width(WeaveLayoutClass.SIDEBAR_WIDTH)) {
                    ProjectSidebar(state, sidebar, closing, host, selected = selected)
                }
            }
        },
    ) {
        val covered = remember(drawer) { { drawer.targetValue == DrawerValue.Open || drawer.currentValue == DrawerValue.Open } }
        CompositionLocalProvider(LocalChatCovered provides covered) {
            content(if (hasDrawer) ({ scope.launch { drawer.open() } }) else null)
        }
    }
}
