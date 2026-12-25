package com.specwithcode.android.ui.home

import com.specwithcode.android.ui.chat.hidesKeyboardOnDrag
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.specwithcode.android.R
import com.specwithcode.android.app.AndroidSpeechEngine
import com.specwithcode.android.ui.chat.ComposerInputActions
import com.specwithcode.android.ui.chat.DictationDraft
import com.specwithcode.android.ui.chat.MicButton
import com.specwithcode.android.ui.chat.rememberMicPress
import com.specwithcode.android.ui.chat.SpeechDictation
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.PersiMark
import com.specwithcode.android.ui.components.ProjectSummaryAvatar
import com.specwithcode.android.ui.components.SectionLabel
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.machines.MachineListRow
import com.specwithcode.android.ui.machines.MachineSwatch
import com.specwithcode.android.ui.machines.displayTone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.DrawerFolds
import com.specwithcode.sync.DrawerSearch
import com.specwithcode.sync.DrawerSections
import com.specwithcode.sync.FinderSearch
import com.specwithcode.sync.OverviewLines
import com.specwithcode.sync.PersiMarkTone
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.SidebarMachineFilter
import com.specwithcode.sync.ThreadContentMatch
import com.specwithcode.sync.aideRowSubtitle
import com.specwithcode.sync.aideRowTitle
import com.specwithcode.sync.isLinkedAide
import com.specwithcode.sync.sharedProjectBadge
import com.specwithcode.sync.statusLabel
import kotlinx.coroutines.launch
import java.time.Instant
import kotlin.coroutines.cancellation.CancellationException

/**
 * What the drawer and the sidebar remember across a fold, a rotation or a switch between the two:
 * which projects are open, the folded sections and the search in progress.
 */
@Stable
class SidebarState(expanded: Map<String, Boolean> = emptyMap(), searching: Boolean = false, query: String = "", folds: DrawerFolds = DrawerFolds(), machine: String? = null) {
    private val open = mutableStateMapOf<String, Boolean>().apply { putAll(expanded) }
    var searching by mutableStateOf(searching)
    var query by mutableStateOf(query)

    /** The wide list's machine chip; null is "All" ([SidebarMachineFilter]). */
    var machine by mutableStateOf(machine)

    /** "Show all", the Automated and Archived folds and the Recents fold. */
    var folds by mutableStateOf(folds)

    /** Whether [project]'s threads show; a project that needs you starts open. */
    fun isExpanded(project: ProjectRef, needsYou: Boolean): Boolean = open[key(project)] ?: needsYou

    fun setExpanded(project: ProjectRef, expanded: Boolean) {
        open[key(project)] = expanded
    }

    fun closeSearch() {
        searching = false
        query = ""
    }

    private fun key(project: ProjectRef) = "${project.environmentId}/${project.projectId}"

    companion object {
        val Saver = listSaver<SidebarState, Any>(
            save = {
                val f = it.folds
                listOf(HashMap(it.open), it.searching, it.query, listOf(f.allProjects, f.allRecents, f.automated, f.archived), it.machine.orEmpty())
            },
            restore = {
                @Suppress("UNCHECKED_CAST")
                val f = it[3] as List<Boolean>
                @Suppress("UNCHECKED_CAST")
                SidebarState(it[0] as Map<String, Boolean>, it[1] as Boolean, it[2] as String, DrawerFolds(f[0], f[1], f[2], f[3]), (it.getOrNull(4) as? String)?.ifEmpty { null })
            },
        )
    }
}

@Composable
fun rememberSidebarState(): SidebarState = rememberSaveable(saver = SidebarState.Saver) { SidebarState() }

/** Where the sidebar's rows lead. */
class SidebarActions(
    val onOpen: (ChatTarget) -> Unit,
    val onNewThread: (ProjectRef) -> Unit,
    val onProjectThreads: (ProjectRef) -> Unit,
    val onEditProject: ((ProjectRef) -> Unit)?,
    /** The bottom bar's "New chat"; null hides the bar. */
    val onNewChat: (() -> Unit)? = null,
    val onSettings: (() -> Unit)? = null,
    /** A machine in the Machines section opens its page. */
    val onMachine: ((String) -> Unit)? = null,
    /** The machines' message matches for a search; the default finds none. */
    val searchContent: suspend (String) -> List<ThreadContentMatch> = { emptyList() },
    /** The language the search's mic hears. */
    val dictationLanguage: () -> String = { "" },
)

/**
 * The phone's drawer and the wide screen's sidebar, as the iPhone's `DrawerView`: Persi's rows,
 * projects (six, then "Show all"), the Automated and Archived folds, dated recents and machines,
 * with Settings and "New chat" at the bottom. Projects open their threads in place. The search
 * button swaps the list for search over projects, threads and what was said in them.
 * [selected] is the chat on screen: the fold holding it opens by itself.
 */
@Composable
fun ProjectSidebar(
    state: AppState,
    sidebar: SidebarState,
    actions: SidebarActions,
    host: RowActionHost?,
    modifier: Modifier = Modifier,
    selected: ChatTarget? = null,
    /** The wide list's machine chips under the header, as the iPhone's `SidebarView`; the phone's drawer has none. */
    machineChips: Boolean = false,
    /** "Hide sidebar" before the wordmark, in the wide column only; null hides it. */
    onHide: (() -> Unit)? = null,
) {
    BackHandler(enabled = sidebar.searching) { sidebar.closeSearch() }
    Column(modifier.fillMaxSize()) {
        if (sidebar.searching) {
            SidebarSearch(state, sidebar, actions, host)
        } else {
            Row(
                Modifier.fillMaxWidth().padding(start = if (onHide != null) WeaveSpacing.s1 else WeaveSpacing.s4, end = WeaveSpacing.s2, top = WeaveSpacing.s4),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (onHide != null) HideSidebarButton(onHide)
                val colors = Weave.colors
                Image(
                    painterResource(if (colors.isDark) R.drawable.persi_wordmark_dark else R.drawable.persi_wordmark),
                    contentDescription = "Persi",
                    modifier = Modifier.height(22.dp).semantics { heading() },
                )
                Spacer(Modifier.weight(1f))
                IconButton(onClick = { sidebar.searching = true }, modifier = Modifier.testTag("drawer.search")) {
                    Icon(Icons.Filled.Search, contentDescription = "Search projects and threads")
                }
            }
            val machine = if (machineChips) SidebarMachineFilter.active(sidebar.machine, state) else null
            if (machineChips && SidebarMachineFilter.showsChips(state)) MachineChips(state, machine) { sidebar.machine = it }
            Box(Modifier.weight(1f)) { ProjectList(state, sidebar, actions, host, selected, machine) }
            if (actions.onNewChat != null || actions.onSettings != null) BottomBar(state, actions)
        }
    }
}

@Composable
private fun ProjectList(state: AppState, sidebar: SidebarState, actions: SidebarActions, host: RowActionHost?, selected: ChatTarget?, machine: String?) {
    val sections = remember(state, sidebar.folds, selected, machine) { DrawerSections.of(state, sidebar.folds, { it == selected }, machine = machine) }
    val overview = remember(state) { OverviewUi.from(state) }
    val counts = remember(overview) { (overview.pinned + overview.others + overview.automated).associateBy { it.project.ref } }
    LazyColumn(
        Modifier.fillMaxSize().testTag("drawer.projects"),
        state = rememberLazyListState(),
        contentPadding = PaddingValues(start = WeaveSpacing.s3, end = WeaveSpacing.s3, bottom = WeaveSpacing.s4),
    ) {
        persiSection(sections.persi, state, actions, host, selected)
        sections.noProjectsOn?.let { line ->
            header("Projects")
            item("noProjectsOn") {
                Text(line, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s2, vertical = WeaveSpacing.s2).testTag("sidebar.no-projects-on-machine"))
            }
        }
        if (sections.showsProjects) {
            header("Projects")
            fun rows(list: List<DrawerSections.ProjectRow>) = list.forEach { row ->
                drawerProjectRow(row, counts[row.project.ref] ?: OverviewUi.section(state, row.project), state, sidebar, actions, host, selected)
            }
            rows(sections.projects)
            sections.projectsFold?.let { fold -> item("fold/projects") { FoldButton(fold, "drawer.fold.projects") { sidebar.folds = sidebar.folds.copy(allProjects = !fold.open) } } }
            sections.automatedFold?.let { fold ->
                item("fold/automated") { FoldButton(fold, "drawer.fold.automated") { sidebar.folds = sidebar.folds.copy(automated = !fold.open) } }
                rows(sections.automated)
            }
            sections.archivedFold?.let { fold ->
                item("fold/archived") { FoldButton(fold, "drawer.fold.archived") { sidebar.folds = sidebar.folds.copy(archived = !fold.open) } }
                rows(sections.archived)
            }
        }
        if (sections.recents.isNotEmpty()) {
            header("Recents", detail = sections.recentsDetail)
            for (group in sections.recents) {
                item("recents/${group.label}") {
                    Text(
                        "${group.label} · ${group.threads.size}",
                        style = MaterialTheme.typography.labelMedium,
                        color = Weave.colors.muted,
                        modifier = Modifier.padding(start = WeaveSpacing.s2, top = WeaveSpacing.s2).semantics { heading() },
                    )
                }
                items(group.threads, key = { "r/${it.ref.environmentId}/${it.ref.threadId}" }) { thread ->
                    ActionThreadRow(thread, host, showProject = true, tagPrefix = "drawer.recent", machineColor = thread.placement.ownerColor, selected = selected == ChatTarget.Thread(thread.ref)) {
                        actions.onOpen(ChatTarget.Thread(thread.ref))
                    }
                }
            }
            sections.recentsFold?.let { fold -> item("fold/recents") { FoldButton(fold, "drawer.fold.recents") { sidebar.folds = sidebar.folds.copy(allRecents = !fold.open) } } }
        }
        if (sections.machines.isNotEmpty() && actions.onMachine != null) {
            header("Machines")
            val now = Instant.now()
            items(sections.machines, key = { "m/${it.id}" }) { machine ->
                // The status goes under the name: beside it, the narrow drawer cut one or the other.
                MachineListRow(machine, machine.statusLabel(now), "drawer.machine.${machine.id}") { actions.onMachine.invoke(machine.id) }
            }
        }
    }
}

/**
 * "All", then one chip per machine with its status, filtering the list to the projects with a
 * copy on that machine and the chats there. They scroll sideways when they do not all fit, so no
 * machine hides past the edge.
 */
@Composable
private fun MachineChips(state: AppState, active: String?, onPick: (String?) -> Unit) {
    val now = Instant.now()
    Row(
        Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s1)
            .testTag("sidebar.machine-chips"),
        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FilterChip(
            selected = active == null,
            onClick = { onPick(null) },
            label = { Text(SidebarMachineFilter.ALL) },
            modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("sidebar.machine.all"),
        )
        for (machine in state.machines) {
            FilterChip(
                selected = active == machine.id,
                onClick = { onPick(machine.id) },
                label = { Text(machine.displayName, maxLines = 1) },
                leadingIcon = { StatusDot(machine.displayTone()) },
                modifier = Modifier
                    .heightIn(min = WeaveSize.minTap)
                    .semantics { contentDescription = "${machine.displayName}, ${machine.statusLabel(now)}" }
                    .testTag("sidebar.machine.${machine.id}"),
            )
        }
    }
}

/** Persi's rows: one for the machines linked, one per assistant that did not join; or the set-up offer or the wait. */
private fun LazyListScope.persiSection(persi: DrawerSections.Persi, state: AppState, actions: SidebarActions, host: RowActionHost?, selected: ChatTarget?) {
    when (persi) {
        is DrawerSections.Persi.Rows -> for (row in persi.rows) {
            item("percy/${row.seat.ref.environmentId}/${row.seat.ref.projectId}") {
                // Persi's row stays marked on whichever seat its chat is on.
                val shown = (selected as? ChatTarget.Aide)?.let { row.seat.contains(it.project) } == true
                PersiSeatRow(row.seat, state, tagPrefix = "drawer.percy", selected = shown) { actions.onOpen(ChatTarget.Aide(row.seat.ref)) }
            }
        }
        DrawerSections.Persi.SetUp -> item("percy/setup") { SetUpPersiRow(host, actions) }
        DrawerSections.Persi.Waiting -> item("percy/waiting") {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = WeaveSpacing.s2).semantics(mergeDescendants = true) {}.testTag("drawer.percy.waiting"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PersiMark(PersiMarkTone.Lavender, Modifier.size(28.dp).alpha(0.5f))
                Text(DrawerSections.WAITING_LINE, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, modifier = Modifier.padding(start = WeaveSpacing.s3))
            }
        }
        DrawerSections.Persi.Hidden, DrawerSections.Persi.Empty -> Unit
    }
}

/**
 * One of Persi's rows: "Persi" for the machines linked (it opens on the seat the phone talks to),
 * "Persi on <machine>" with "not joined" beside it for an assistant that did not join.
 */
@Composable
internal fun PersiSeatRow(seat: ProjectSummary, state: AppState, tagPrefix: String, selected: Boolean = false, onOpen: () -> Unit) {
    val section = remember(state, seat) { OverviewUi.section(state, seat) }
    // Talk sits beside the row, never inside its button, and only on the Persi voice talks to:
    // the seat chosen on this phone.
    val talks = seat.ref == state.aide?.ref
    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) {
                ProjectRow(
                    section,
                    expanded = null,
                    onToggle = {},
                    onOpen = onOpen,
                    title = seat.aideRowTitle,
                    subtitle = seat.aideRowSubtitle,
                    tag = "$tagPrefix.${seat.ref.environmentId}",
                    spoken = listOfNotNull(seat.aideRowSubtitle, OverviewLines.spoken(seat).ifEmpty { null }).joinToString(", "),
                    selected = selected,
                )
            }
            if (talks) {
                com.specwithcode.android.ui.voice.PersiVoiceMenu("$tagPrefix.voice")
                com.specwithcode.android.ui.voice.PersiTalkButton("$tagPrefix.talk")
            }
        }
        if (talks) com.specwithcode.android.ui.voice.TalkNotice("$tagPrefix.talkNotice")
    }
}

@Composable
private fun SetUpPersiRow(host: RowActionHost?, actions: SidebarActions) {
    var working by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val engine = host?.engine
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .clickable(enabled = engine != null && !working, role = Role.Button) {
                    val e = engine ?: return@clickable
                    working = true
                    error = null
                    // The host's scope outlives the row, which hides as soon as the shell lists Persi.
                    host.scope.launch {
                        try {
                            actions.onOpen(ChatTarget.Aide(e.setupAide()))
                        } catch (c: CancellationException) {
                            throw c
                        } catch (e: Exception) {
                            error = e.message ?: "Persi could not be set up. Try again."
                        } finally {
                            working = false
                        }
                    }
                }
                .padding(horizontal = WeaveSpacing.s2)
                .semantics(mergeDescendants = true) {}
                .testTag("drawer.percy.setUp"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PersiMark(PersiMarkTone.Lavender, Modifier.size(28.dp))
            Column(Modifier.weight(1f).padding(start = WeaveSpacing.s3)) {
                Text(DrawerSections.SET_UP_TITLE, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink)
                Text(DrawerSections.SET_UP_SUBTITLE, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
            }
            if (working) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            else Icon(Icons.Filled.Add, contentDescription = null, tint = Weave.colors.muted)
        }
        error?.let { Banner(it, Tone.Fail, Modifier.padding(vertical = WeaveSpacing.s1)) }
    }
}

private fun LazyListScope.drawerProjectRow(
    row: DrawerSections.ProjectRow,
    section: ProjectSection,
    state: AppState,
    sidebar: SidebarState,
    actions: SidebarActions,
    host: RowActionHost?,
    selected: ChatTarget?,
) {
    val ref = row.project.ref
    val isOpen = sidebar.isExpanded(ref, section.pendingCount > 0)
    item("p/${ref.environmentId}/${ref.projectId}") {
        ProjectRow(
            section,
            expanded = isOpen,
            onToggle = { sidebar.setExpanded(ref, !isOpen) },
            onOpen = { actions.onOpen(ChatTarget.Project(ref)) },
            tagPrefix = "drawer.project",
            badge = state.sharedProjectBadge(row.project),
            onThreads = { actions.onProjectThreads(ref) },
            onEdit = actions.onEditProject?.let { edit -> { edit(ref) } },
            machines = row.machines,
            subtitle = row.subtitle,
            selected = selected == ChatTarget.Project(ref),
        )
    }
    if (isOpen) {
        items(section.threads, key = { "t/${it.ref.environmentId}/${it.ref.threadId}" }) { thread ->
            ActionThreadRow(thread, host, showProject = false, indent = true, tagPrefix = "drawer.thread", selected = selected == ChatTarget.Thread(thread.ref)) {
                actions.onOpen(ChatTarget.Thread(thread.ref))
            }
        }
        item("new/${ref.environmentId}/${ref.projectId}") {
            Row {
                TextButton(
                    onClick = { actions.onNewThread(ref) },
                    modifier = Modifier.padding(start = ThreadIndent).heightIn(min = WeaveSize.minTap),
                ) { Text("New thread") }
                TextButton(
                    onClick = { actions.onProjectThreads(ref) },
                    modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("drawer.allThreads.${ref.projectId}"),
                ) { Text("All threads") }
            }
        }
    }
}

/** "Show all 9", "Automated (3)", "Archived (2)", "Show all 12 chats" and their closing words. */
@Composable
private fun FoldButton(fold: DrawerSections.Fold, tag: String, onToggle: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = WeaveSize.minTap)
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(horizontal = WeaveSpacing.s2)
            .semantics(mergeDescendants = true) { stateDescription = if (fold.open) "Expanded" else "Collapsed" }
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1),
    ) {
        Text(fold.title, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
        Icon(if (fold.open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(16.dp))
    }
}

/** Settings and "New chat", under the list. "New chat" waits for a machine. */
@Composable
private fun BottomBar(state: AppState, actions: SidebarActions) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        actions.onSettings?.let { open ->
            IconButton(onClick = open, modifier = Modifier.size(48.dp).testTag("drawer.settings")) {
                Icon(Icons.Filled.Settings, contentDescription = "Settings")
            }
        }
        Spacer(Modifier.weight(1f))
        actions.onNewChat?.let { open ->
            Button(
                onClick = open,
                enabled = state.machines.isNotEmpty(),
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = Weave.colors.ink, contentColor = Weave.colors.canvas),
                modifier = Modifier.heightIn(min = 48.dp).testTag("drawer.newChat"),
            ) {
                Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(WeaveSpacing.s1))
                Text("New chat", maxLines = 1)
            }
        }
    }
}

/**
 * Search over projects and threads, in place of the list, as the iPhone's `DrawerSearchView`:
 * exact matches, then threads that match by meaning or by what a machine found in their
 * messages. The mic dictates into the field; nothing is opened or sent by voice.
 */
@Composable
private fun SidebarSearch(state: AppState, sidebar: SidebarState, actions: SidebarActions, host: RowActionHost?) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    val finder = rememberFinder(actions.searchContent)
    LaunchedEffect(sidebar.query) { finder.search.queryChanged(sidebar.query) }
    val answer by finder.search.answer.collectAsState()
    val results = remember(state, sidebar.query, answer) { DrawerSearch.of(sidebar.query, state, answer.content) }
    val colors = Weave.colors
    fun close() {
        finder.close()
        sidebar.closeSearch()
    }
    Row(
        Modifier.fillMaxWidth().padding(start = WeaveSpacing.s3, end = WeaveSpacing.s1, top = WeaveSpacing.s3, bottom = WeaveSpacing.s2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedTextField(
            value = sidebar.query,
            onValueChange = { sidebar.query = it },
            placeholder = { Text("Search") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    FinderMic(finder, { sidebar.query }, { sidebar.query = it }, actions.dictationLanguage)
                    if (sidebar.query.isNotEmpty()) {
                        IconButton(onClick = { finder.dictation.stop(); sidebar.query = "" }) { Icon(Icons.Filled.Clear, contentDescription = "Clear search") }
                    }
                }
            },
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
            modifier = Modifier.weight(1f).focusRequester(focus).testTag("drawer.searchField").semantics { contentDescription = "Search projects and threads" },
        )
        TextButton(onClick = ::close, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("drawer.searchCancel")) { Text("Cancel") }
    }
    FinderMicError(finder)
    // Dragging the results puts the search keyboard away, as the iPhone's drawer search does.
    LazyColumn(Modifier.fillMaxSize().hidesKeyboardOnDrag().testTag("drawer.searchResults"), contentPadding = PaddingValues(start = WeaveSpacing.s3, end = WeaveSpacing.s3, bottom = WeaveSpacing.s8)) {
        if (results.isEmpty) {
            item("hint") {
                val text = if (sidebar.query.isBlank()) DrawerSearch.HINT else "No matches for “${sidebar.query}”."
                Text(text, style = MaterialTheme.typography.bodyMedium, color = colors.muted, modifier = Modifier.padding(WeaveSpacing.s4).testTag("drawer.searchHint"))
            }
        } else {
            if (results.projects.isNotEmpty()) {
                header("Projects")
                items(results.projects, key = { "sp/${it.ref.environmentId}/${it.ref.projectId}" }) { project ->
                    SearchProjectRow(project, state) {
                        finder.close()
                        actions.onOpen(if (project.kind == ProjectKind.Personal) ChatTarget.Aide(project.ref) else ChatTarget.Project(project.ref))
                    }
                }
            }
            if (results.threads.isNotEmpty()) {
                header("Threads")
                items(results.threads, key = { "st/${it.ref.environmentId}/${it.ref.threadId}" }) { thread ->
                    // Found by what was said in it: the matching words come first.
                    val said = results.snippets[thread.ref]?.let { "“$it”" }
                    val shown = if (said == null) thread else thread.copy(preview = listOfNotNull(said, thread.preview).joinToString(" · "))
                    ActionThreadRow(shown, host, showProject = true, tagPrefix = "search.thread") {
                        finder.close()
                        actions.onOpen(ChatTarget.Thread(thread.ref))
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchProjectRow(project: ProjectSummary, state: AppState, onOpen: () -> Unit) {
    // Beside a linked Persi, assistants are named as their rows are.
    val named = project.isLinkedAide || project.aideNotJoined
    val title = if (named) project.aideRowTitle else project.title
    val subtitle = if (named) project.aideRowSubtitle else project.machineLabel
    TextButton(
        onClick = onOpen,
        modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).testTag("search.project.${project.ref.projectId}"),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            ProjectSummaryAvatar(project)
            Column(Modifier.weight(1f).padding(start = WeaveSpacing.s3)) {
                Text(title, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subtitle != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (!named) MachineSwatch(state.machineColors[project.ref.environmentId] ?: project.machineColor, Modifier.padding(end = 4.dp))
                        Text(subtitle, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, maxLines = 1)
                    }
                }
            }
        }
    }
}

/** A finder's machine search and its mic, for the drawer's search and a project's thread search. */
@Stable
internal class Finder(val search: FinderSearch, val dictation: SpeechDictation) {
    /** Closing the finder, opening a result or leaving the screen. */
    fun close() {
        dictation.stop()
        search.close()
    }
}

@Composable
internal fun rememberFinder(content: suspend (String) -> List<ThreadContentMatch>): Finder {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current.applicationContext
    val finder = remember(scope) { Finder(FinderSearch(scope, content), SpeechDictation(scope) { AndroidSpeechEngine(context) }) }
    DisposableEffect(finder) { onDispose { finder.close() } }
    // The mic restarts itself while it listens: leaving the app or starting Talk stops it.
    com.specwithcode.android.app.voice.StopsWithScreenAndTalk { finder.dictation.stop() }
    return finder
}

/** The finder field's mic: spoken words land in the field like typing, so they can be corrected. */
@Composable
internal fun FinderMic(finder: Finder, read: () -> String, write: (String) -> Unit, language: () -> String) {
    // Nothing to dictate with on a device without a microphone.
    if (!com.specwithcode.android.app.voice.rememberHasMicrophone()) return
    val phase by finder.dictation.phase.collectAsState()
    val active = phase != SpeechDictation.Phase.Idle
    val talk = com.specwithcode.android.ui.voice.LocalTalk.current
    Box(Modifier.testTag("finder.mic").semantics { contentDescription = if (active) "Stop dictation" else "Dictate search" }) {
        MicButton(
            enabled = true,
            dictating = active,
            onPress = rememberMicPress(
                dictating = active,
                cursor = { null },
                actions = ComposerInputActions(
                    onToggleDictation = {
                        // Starting the mic ends a Talk turn that listens, so the two never overlap.
                        if (finder.dictation.phase.value == SpeechDictation.Phase.Idle) talk?.microphoneWanted()
                        finder.dictation.toggle(language(), DictationDraft(read, write))
                    },
                    onDictationDenied = { finder.dictation.denied() },
                ),
            ),
        )
    }
}

/** Why the mic stopped, under the field, dismissible. */
@Composable
internal fun FinderMicError(finder: Finder) {
    val error by finder.dictation.error.collectAsState()
    error?.let {
        Banner(it, Tone.Fail, Modifier.padding(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s1), actionLabel = "Dismiss", onAction = { finder.dictation.clearError() })
    }
}

/** A section label in the drawer, with an optional note after it ("Recents · Updating"). */
internal fun LazyListScope.header(title: String, detail: String?) {
    if (detail == null) return header(title)
    item("header/$title") {
        SectionLabel(
            "$title · $detail",
            Modifier.padding(top = WeaveSpacing.s4, bottom = WeaveSpacing.s1).semantics {
                heading()
                contentDescription = "$title, $detail"
            },
        )
    }
}
