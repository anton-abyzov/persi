package com.specwithcode.android.ui.home

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget

/**
 * The wide layout's column, as the iPhone's `NavigationColumn`: beside an open thread it holds the
 * thread's coordinator ([beside]) under a header to switch to the thread list and back, choose
 * the panes, or go back to all projects. With no thread open it holds the root chat's coordinator
 * while the screen beside it lists that coordinator's threads. Otherwise the project list ([sidebar]).
 * [threadCoordinator] is the open thread's coordinator whether or not it is shown.
 */
@Composable
fun NavigationColumn(
    router: RootRouter,
    state: AppState,
    threadCoordinator: ChatTarget?,
    beside: ChatTarget?,
    /** The project list; its own header offers "Hide sidebar" when given a hide action. */
    sidebar: @Composable (onHide: (() -> Unit)?) -> Unit,
    coordinator: @Composable (ChatTarget) -> Unit,
) {
    Column(Modifier.fillMaxSize()) {
        // Beside a thread, or holding the root chat's coordinator with its threads beside it.
        val headed = threadCoordinator ?: beside
        val headerShown = headed != null && !router.showAllProjects
        if (headerShown) {
            ColumnHeader(router, state, headed, showsCoordinator = beside != null, showsModes = threadCoordinator != null, threadsBeside = threadCoordinator == null)
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (beside != null) {
                // Its own view models and its own screen state, dropped when the column shows
                // another chat or the list: as on the iPhone, each chat is its own view, so no
                // draft, sheet or seat hold carries from one coordinator to the next.
                key(beside) { ScopedViewModels(beside) { coordinator(beside) } }
            } else {
                sidebar(if (headerShown) null else ({ router.collapseSidebar() }))
            }
        }
    }
}

@Composable
private fun ColumnHeader(router: RootRouter, state: AppState, coordinator: ChatTarget, showsCoordinator: Boolean, showsModes: Boolean, threadsBeside: Boolean) {
    val scope = state.projectOf(coordinator)?.let { state.project(it) }
    val title = if (coordinator is ChatTarget.Aide) "Persi" else scope?.title
    val waiting = scope?.let { project -> state.threads(project.ref).count { it.needsAttention } } ?: 0
    Column(Modifier.fillMaxWidth().padding(horizontal = WeaveSpacing.s2, vertical = WeaveSpacing.s1)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            // Beside a coordinator the panes menu holds "Thread only" ("Threads only" beside its
            // thread list), which hides the column.
            if (showsCoordinator) PanesMenu(router, threadsBeside) else HideSidebarButton { router.collapseSidebar() }
            if (title != null) {
                Row(
                    Modifier
                        .weight(1f)
                        .heightIn(min = WeaveSize.minTap)
                        .clickable(role = Role.Button) { router.showAllProjects = true }
                        .semantics(mergeDescendants = true) { contentDescription = "Back to all projects from $title" }
                        .testTag("sidebar.all-projects"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, contentDescription = null, tint = Weave.colors.muted)
                    Text(title, style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else {
                Text("All projects", style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, modifier = Modifier.weight(1f).semantics { heading() })
            }
        }
        // What the column holds beside an open thread: its coordinator or the thread list.
        if (showsModes) Row(horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1)) {
            FilterChip(
                selected = router.coordinatorBeside,
                onClick = { router.keepCoordinatorBeside(true) },
                label = { Text("Coordinator") },
                modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("column.coordinator"),
            )
            FilterChip(
                selected = !router.coordinatorBeside,
                onClick = { router.keepCoordinatorBeside(false) },
                label = {
                    Row(horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1), verticalAlignment = Alignment.CenterVertically) {
                        Text("Threads")
                        if (waiting > 0) Text("$waiting", style = MaterialTheme.typography.labelSmall, color = Weave.colors.warn)
                    }
                },
                modifier = Modifier
                    .heightIn(min = WeaveSize.minTap)
                    .semantics { if (waiting > 0) contentDescription = "Threads, $waiting need you" }
                    .testTag("column.threads"),
            )
        }
    }
}

/** Coordinator only, both, or the thread (or threads) only. Opening another thread brings both back. */
@Composable
private fun PanesMenu(router: RootRouter, threadsBeside: Boolean) {
    var open by remember { mutableStateOf(false) }
    Box {
        IconButton(onClick = { open = true }, modifier = Modifier.testTag("column.panes")) {
            Icon(Icons.Filled.MoreVert, contentDescription = "Panes")
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            WidePanes.labels(threadsBeside).forEach { (panes, label) ->
                DropdownMenuItem(
                    text = { Text(label) },
                    leadingIcon = if (router.panes == panes) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                    onClick = {
                        open = false
                        router.panes = panes
                    },
                )
            }
        }
    }
}

/**
 * The wide column's view model stores, kept by the activity's own store so a rotation or another
 * configuration change does not clear them: a send, a coordinator save or a continuation going out
 * from the column carries on, as it does in a chat on the navigation stack.
 */
class ScopedViewModelStores : ViewModel() {
    private val stores = mutableMapOf<Any, ViewModelStore>()

    fun store(key: Any): ViewModelStore = stores.getOrPut(key) { ViewModelStore() }

    /** Clears [key]'s view models: its chat left the column. */
    fun release(key: Any) {
        stores.remove(key)?.clear()
    }

    override fun onCleared() {
        stores.values.forEach { it.clear() }
        stores.clear()
    }
}

/**
 * Gives [content] its own view models for [key], cleared when the key changes or the content
 * leaves, so a chat shown beside the screen keeps no session alive after it goes. A configuration
 * change keeps them for the recreated screen. One left behind by a rotation into a narrow layout
 * is cleared with the activity.
 */
@Composable
fun ScopedViewModels(key: Any, content: @Composable () -> Unit) {
    val stores: ScopedViewModelStores = viewModel()
    val activity = LocalActivity.current
    val owner = remember(key, stores) {
        object : ViewModelStoreOwner {
            override val viewModelStore = stores.store(key)
        }
    }
    DisposableEffect(owner) {
        onDispose { if (activity?.isChangingConfigurations != true) stores.release(key) }
    }
    CompositionLocalProvider(LocalViewModelStoreOwner provides owner) { content() }
}
