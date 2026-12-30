package com.specwithcode.android.ui.home

import com.specwithcode.android.ui.chat.hidesKeyboardOnDrag
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.input.ImeAction
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.EmptyState
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.CanonicalGroup
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadListLayout
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.ThreadStatusGroups
import com.specwithcode.sync.ThreadSummary
import java.time.Instant

/**
 * A project's threads grouped by status in the shared group order (see [ThreadStatusGroups]).
 * Empty groups are hidden, any group folds from its heading, a group the shared file folds
 * (Resolved) starts closed, and failures older than the fold age wait behind one "N older" line.
 * The lines come from [ThreadListLayout], where the fold rules are tested. Typing a search
 * narrows the list and opens everything; a project on several machines can be narrowed to one.
 * Port of the iPhone's `ProjectOverviewView`.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectOverviewScreen(
    project: ProjectRef,
    state: AppState,
    host: RowActionHost?,
    /** Null beside the coordinator in the wide column, where the list is a pane with no Back. */
    onBack: (() -> Unit)?,
    onOpenThread: (ThreadRef) -> Unit,
    /** The machines' message matches for the thread search. */
    searchContent: suspend (String) -> List<com.specwithcode.sync.ThreadContentMatch> = { emptyList() },
    dictationLanguage: () -> String = { "" },
    /** Pull to refresh asks these machines to come back. */
    onWake: (Set<String>) -> Unit = {},
    /** First in the list for a project: its coordinator's machine is unreachable. */
    coordinatorBanner: @Composable () -> Unit = {},
) {
    val summary = state.project(project)
    val isAssistant = summary?.kind == ProjectKind.Personal || state.isAideSeat(project)
    var searching by rememberSaveable { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    // Groups whose fold the person flipped from its default, by group name, so a reordered group file needs no change here.
    var toggled by rememberSaveable { mutableStateOf(listOf<String>()) }
    // The Failed group's "N older" line starts folded.
    var showOlderFailures by rememberSaveable { mutableStateOf(false) }
    var machine by rememberSaveable { mutableStateOf<String?>(null) }
    val all = state.threads(project)
    val machines = remember(state, summary, all) { summary?.let { state.threadMachines(it, all) } ?: emptyList() }
    val picked = machine?.takeIf { name -> machines.any { it.id == name } }
    // An open search field with nothing typed is not a search: only a typed query narrows and opens.
    val finder = rememberFinder(searchContent)
    LaunchedEffect(query, searching) { finder.search.queryChanged(if (searching) query else "") }
    val answer by finder.search.answer.collectAsState()
    val groups = remember(all, picked, query, searching, answer) {
        ThreadGroups.of(picked?.let { name -> all.filter { it.runsOn(name) } } ?: all, if (searching) query else "", if (searching) answer.content else emptyList())
    }
    val lines = remember(state, project, machines.size) { com.specwithcode.sync.OverviewLines.of(project, state, machines.size) }
    var refreshing by remember { mutableStateOf(false) }
    val refreshScope = rememberCoroutineScope()
    val typed = if (searching) query else ""
    // The search field is the list's first row: bring it into view when search opens from further down.
    val listState = rememberLazyListState()
    LaunchedEffect(searching) { if (searching) listState.scrollToItem(0) }
    val showsMachine = machines.size > 1
    val noun = if (isAssistant) "Topics" else "Threads"
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = {
                    LeadingWithSidebar {
                        if (onBack != null) {
                            IconButton(onClick = onBack, modifier = Modifier.testTag("overview.back")) {
                                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                            }
                        }
                    }
                },
                title = {
                    androidx.compose.foundation.layout.Column {
                        Text(noun, style = MaterialTheme.typography.titleMedium)
                        summary?.title?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
                    }
                },
                actions = {
                    IconButton(
                        onClick = {
                            searching = !searching
                            if (!searching) {
                                query = ""
                                finder.close()
                            }
                        },
                        modifier = Modifier.testTag("overview.search"),
                    ) {
                        Icon(
                            if (searching) Icons.Filled.Close else Icons.Filled.Search,
                            contentDescription = if (searching) "Close search" else "Search ${noun.lowercase()}",
                        )
                    }
                },
            )
        },
    ) { padding ->
        // Pulling wakes the project's machine, and for a linked Persi every seat's.
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                refreshing = true
                onWake(lines.wakeMachines)
                refreshScope.launch {
                    delay(600)
                    refreshing = false
                }
            },
            modifier = Modifier.fillMaxSize().padding(padding),
        ) {
        LazyColumn(
            Modifier.fillMaxSize().hidesKeyboardOnDrag().testTag("overview.list"),
            state = listState,
            contentPadding = PaddingValues(start = WeaveSpacing.gutter, end = WeaveSpacing.gutter, bottom = WeaveSpacing.s8),
        ) {
            // As the iPhone: the search field, the coordinator banner, the machine filter,
            // "Catching up", then the offline seats' lines.
            if (searching) {
                item("search") {
                    OverviewSearchField(query, { query = it }, noun, onClear = { finder.dictation.stop(); query = "" }) {
                        FinderMic(finder, { query }, { query = it }, dictationLanguage)
                    }
                }
                item("search.error") { FinderMicError(finder) }
            }
            if (lines.showsCoordinatorBanner) {
                item("coordinator.banner") { coordinatorBanner() }
            }
            if (showsMachine) {
                item("machines") {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = WeaveSpacing.s1),
                        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
                    ) {
                        FilterChip(selected = picked == null, onClick = { machine = null }, label = { Text("All") }, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("overview.machine.all"))
                        for (m in machines) {
                            FilterChip(
                                selected = picked == m.id,
                                onClick = { machine = if (picked == m.id) null else m.id },
                                label = { Text(m.name) },
                                modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("overview.machine.${m.name}")
                                    .semantics { stateDescription = m.statusLabel.lowercase() },
                            )
                        }
                    }
                }
            }
            lines.catchingUp?.let { line ->
                item("stale") {
                    Banner(line, Tone.Neutral, Modifier.padding(vertical = WeaveSpacing.s2))
                }
            }
            lines.offlineSeats.forEachIndexed { index, line ->
                item("percy.offline/$index") {
                    Text(line, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, modifier = Modifier.padding(vertical = WeaveSpacing.s2).testTag("percy.offline-seat"))
                }
            }
            if (groups.isEmpty) {
                item("empty") {
                    if (ThreadListLayout.isSearching(typed)) {
                        EmptyState("No matches", "No ${if (isAssistant) "topic" else "thread"} matches “$query”.")
                    } else {
                        EmptyState(
                            if (isAssistant) "No topics yet" else "No threads yet",
                            if (isAssistant) "Topics you ask Persi for show up here." else "Threads this project starts show up here.",
                        )
                    }
                }
            } else {
                val folds = toggled.mapNotNull { CanonicalGroup.fromRaw(it) }.toSet()
                val searchingNow = ThreadListLayout.isSearching(typed)
                for (line in ThreadListLayout.lines(groups.sections, Instant.now(), typed, folds, showOlderFailures)) {
                    when (line) {
                        is ThreadListLayout.Line.Heading -> {
                            val name = line.group.raw
                            item("section/$name") {
                                // The heading counts every thread of the group, also the ones a fold hides.
                                FoldLine(
                                    "${line.heading} · ${line.total}",
                                    "${line.heading}, ${line.total}",
                                    open = !line.folded,
                                    onToggle = { toggled = if (name in toggled) toggled - name else toggled + name },
                                    tag = "overview.section.$name",
                                    isHeading = true,
                                    // A search opens every group on purpose; folding one then would change nothing.
                                    enabled = !searchingNow,
                                )
                            }
                        }
                        is ThreadListLayout.Line.Row -> {
                            val thread = line.thread
                            val key = "${if (line.older) "failed.older" else line.group.raw}/${thread.ref.environmentId}/${thread.ref.threadId}"
                            item(key) { OverviewRow(thread, host, showsMachine) { onOpenThread(thread.ref) } }
                        }
                        is ThreadListLayout.Line.OlderFailures -> item("failed.older") {
                            FoldLine(
                                line.label,
                                "${line.label} failed threads",
                                open = line.open,
                                onToggle = { showOlderFailures = !showOlderFailures },
                                tag = "overview.failed.older",
                                isHeading = false,
                            )
                        }
                    }
                }
            }
            lines.sameOnEachMachine?.let { line ->
                item("percy.same") {
                    Text(line, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.padding(vertical = WeaveSpacing.s3).testTag("percy.same-on-each-machine"))
                }
            }
        }
        }
    }
}

/** A tappable line that opens or closes the rows under it. */
@Composable
private fun FoldLine(
    text: String,
    description: String,
    open: Boolean,
    onToggle: () -> Unit,
    tag: String,
    isHeading: Boolean,
    enabled: Boolean = true,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = WeaveSize.minTap)
            .clickable(enabled = enabled, role = Role.Button, onClick = onToggle)
            .padding(top = if (isHeading) WeaveSpacing.s3 else 0.dp)
            .semantics(mergeDescendants = true) {
                if (isHeading) heading()
                contentDescription = description
                stateDescription = if (open) "Expanded" else "Collapsed"
            }
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
        Icon(
            if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
            contentDescription = null,
            tint = Weave.colors.muted,
        )
    }
}

/** A thread in the overview: the drawer's row, with where it runs when that tells threads apart and how long ago it changed. */
@Composable
private fun OverviewRow(thread: ThreadSummary, host: RowActionHost?, showsMachine: Boolean, onOpen: () -> Unit) {
    val note = thread.overviewNote(showsMachine)
    val shown = thread.copy(preview = listOfNotNull(note, thread.age()).joinToString(" · ").ifEmpty { null })
    val namesMachine = showsMachine || thread.placement.runsOn != null || thread.isUnknown
    ActionThreadRow(
        shown, host, showProject = false, tagPrefix = "overview.thread",
        machineColor = if (namesMachine) thread.placement.ownerColor else null, onOpen = onOpen,
    )
}

@Composable
private fun OverviewSearchField(query: String, onQuery: (String) -> Unit, noun: String, onClear: () -> Unit, mic: @Composable () -> Unit = {}) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    OutlinedTextField(
        value = query,
        onValueChange = onQuery,
        placeholder = { Text("Search ${noun.lowercase()}") },
        leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
        trailingIcon = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                mic()
                if (query.isNotEmpty()) {
                    IconButton(onClick = onClear) { Icon(Icons.Filled.Clear, contentDescription = "Clear search") }
                }
            }
        },
        singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
        modifier = Modifier.fillMaxWidth().padding(vertical = WeaveSpacing.s2).focusRequester(focus).testTag("overview.searchField"),
    )
}
