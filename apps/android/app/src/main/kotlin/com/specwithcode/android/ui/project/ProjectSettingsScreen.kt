package com.specwithcode.android.ui.project

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Laptop
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.linked.LinkedProjectMachinesCard
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.android.ui.chat.CoordinatorOptions
import com.specwithcode.android.ui.chat.hidesKeyboardOnDrag
import com.specwithcode.sync.AideLink
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.isLinkedAide
import com.specwithcode.sync.machinesOf
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectIcon
import com.specwithcode.android.ui.components.ProjectIconAvatar
import com.specwithcode.android.ui.theme.WeaveSize
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.filled.Edit
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

/** Name, goal, instructions, coordinator model and pause for a project or Persi, saved on its machine. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectSettingsScreen(
    viewModel: ProjectSettingsViewModel,
    state: AppState,
    engine: AppEngine,
    onClose: () -> Unit,
    onArchived: () -> Unit,
) {
    val ui by viewModel.ui.collectAsStateWithLifecycle()
    val summary = state.project(viewModel.project)
    val isPersonal = summary?.kind == ProjectKind.Personal
    var confirmArchive by rememberSaveable { mutableStateOf(false) }
    var confirmDiscard by rememberSaveable { mutableStateOf(false) }
    var pickingIcon by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(ui.done) {
        val done = ui.done ?: return@LaunchedEffect
        if (done.archived) onArchived() else onClose()
    }
    fun close() = if (ui.isDirty) confirmDiscard = true else onClose()
    BackHandler(enabled = ui.isDirty && !ui.saving) { confirmDiscard = true }
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = {
                    com.specwithcode.android.ui.home.LeadingWithSidebar {
                        IconButton(onClick = ::close, enabled = !ui.saving, modifier = Modifier.testTag("projectSettings.close")) {
                            Icon(Icons.Filled.Close, contentDescription = "Close")
                        }
                    }
                },
                title = { Text("Settings") },
                actions = {
                    if (ui.saving) {
                        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) }
                    } else {
                        IconButton(onClick = viewModel::save, enabled = ui.canSave, modifier = Modifier.testTag("projectSettings.save")) {
                            Icon(Icons.Filled.Check, contentDescription = "Save")
                        }
                    }
                },
            )
        },
    ) { padding ->
        val draft = ui.draft
        when (val phase = ui.phase) {
            ProjectSettingsUi.Phase.Loading -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(Modifier.testTag("projectSettings.loading"))
            }
            is ProjectSettingsUi.Phase.Failed -> Column(
                Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(WeaveSpacing.gutter),
                verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
            ) {
                Banner(phase.message, Tone.Fail, Modifier.testTag("projectSettings.failed"), title = "Couldn't load settings", actionLabel = "Try again", onAction = viewModel::load)
                // A linked copy whose machine is away still lists the other machines.
                if (!isPersonal) LinkedProjectMachinesCard(viewModel.project, state, engine)
            }
            ProjectSettingsUi.Phase.Loaded -> if (draft != null) Column(
                Modifier.fillMaxSize().padding(padding).imePadding().hidesKeyboardOnDrag().verticalScroll(rememberScrollState()).padding(WeaveSpacing.gutter).testTag("projectSettings.form"),
                verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
            ) {
                ui.saveError?.let { Banner(it, Tone.Fail, Modifier.testTag("projectSettings.error"), actionLabel = "Dismiss", onAction = viewModel::dismissError) }
                val shownIcon = draft.icon ?: summary?.icon ?: ProjectIcon.None
                OutlinedTextField(
                    value = draft.title,
                    onValueChange = { text -> viewModel.edit { it.copy(title = text) } },
                    label = { Text("Name") },
                    placeholder = { Text("Project name") },
                    singleLine = true,
                    leadingIcon = { ProjectIconButton(shownIcon, draft.title, personal = isPersonal, enabled = !ui.saving) { pickingIcon = true } },
                    modifier = Modifier.fillMaxWidth().testTag("projectSettings.name"),
                )
                if (pickingIcon) {
                    ProjectIconPicker(
                        title = draft.title.ifBlank { summary?.title.orEmpty() },
                        current = shownIcon,
                        personal = isPersonal,
                        onDismiss = { pickingIcon = false },
                        onPick = { picked ->
                            pickingIcon = false
                            viewModel.pickIcon(picked, summary?.icon)
                        },
                    )
                }
                OutlinedTextField(
                    value = draft.goal,
                    onValueChange = { text -> viewModel.edit { it.copy(goal = text) } },
                    label = { Text("Goal") },
                    placeholder = { Text("What should this project achieve?") },
                    minLines = 3,
                    maxLines = 10,
                    modifier = Modifier.fillMaxWidth().testTag("projectSettings.goal"),
                )
                OutlinedTextField(
                    value = draft.instructions,
                    onValueChange = { text -> viewModel.edit { it.copy(instructions = text) } },
                    label = { Text("Instructions (optional)") },
                    placeholder = { Text("Anything the coordinator should always keep in mind") },
                    minLines = 2,
                    maxLines = 10,
                    modifier = Modifier.fillMaxWidth().testTag("projectSettings.instructions"),
                )
                GroupedCard {
                    var picking by remember { mutableStateOf(false) }
                    Box {
                        DetailRow(
                            "Coordinator model",
                            icon = Icons.Filled.Memory,
                            trailingText = draft.selectedChoice?.name ?: draft.coordinatorModel ?: "Default",
                            showsChevron = draft.coordinatorChoices.isNotEmpty(),
                            enabled = draft.coordinatorChoices.isNotEmpty(),
                            tag = "projectSettings.model",
                        ) { picking = true }
                        DropdownMenu(expanded = picking, onDismissRequest = { picking = false }) {
                            draft.coordinatorChoices.forEach { choice ->
                                DropdownMenuItem(
                                    text = { Text(choice.label) },
                                    leadingIcon = if (choice.id == draft.selectedChoice?.id) ({ Icon(Icons.Filled.Check, contentDescription = "Chosen") }) else null,
                                    onClick = { picking = false; viewModel.pickCoordinator(choice) },
                                )
                            }
                        }
                    }
                    if (draft.coordinatorControls.isNotEmpty()) {
                        RowDivider()
                        Box(Modifier.padding(horizontal = WeaveSpacing.s4).testTag("projectSettings.options")) {
                            CoordinatorOptions(draft, compact = false, enabled = !ui.saving) { id, value -> viewModel.edit { it.setCoordinatorOption(id, value) } }
                        }
                    }
                    RowDivider()
                    DetailRow(
                        "Paused",
                        subtitle = "The coordinator starts no new work",
                        tag = "projectSettings.paused",
                        onClick = { viewModel.edit { it.copy(paused = !it.paused) } },
                        trailing = { Switch(checked = draft.paused, onCheckedChange = null) },
                    )
                }
                if (summary?.isLinkedAide == true) {
                    // Each seat answers for itself, so there is no coordinator to move.
                    Column(Modifier.testTag("percy.machines"), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                        GroupedCard(title = "Machines") {
                            state.machinesOf(summary).forEachIndexed { index, machine ->
                                if (index > 0) RowDivider()
                                DetailRow(machine.name, icon = Icons.Filled.Laptop, trailingText = machine.statusLabel, tag = "percy.machine.${machine.id}")
                            }
                        }
                        Text(AideLink.SAME_ON_EACH_MACHINE, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
                    }
                } else if (!isPersonal) {
                    LinkedProjectMachinesCard(viewModel.project, state, engine)
                }
                if (!isPersonal) {
                    GroupedCard {
                        DetailRow("Archive", icon = Icons.Filled.Delete, destructive = true, enabled = !ui.saving, tag = "projectSettings.archive") { confirmArchive = true }
                    }
                }
            }
        }
    }
    if (confirmArchive) {
        val title = ui.draft?.title?.ifBlank { null } ?: "this project"
        AlertDialog(
            onDismissRequest = { confirmArchive = false },
            title = { Text("Archive $title?") },
            text = { Text("It leaves the drawer and its coordinator stops. You can restore it in Persi on ${summary?.machineLabel ?: "your computer"}.") },
            confirmButton = {
                TextButton(onClick = { confirmArchive = false; viewModel.archive() }, modifier = Modifier.testTag("projectSettings.archive.confirm")) {
                    Text("Archive project", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { confirmArchive = false }) { Text("Cancel") } },
        )
    }
    if (confirmDiscard) {
        AlertDialog(
            onDismissRequest = { confirmDiscard = false },
            title = { Text("Discard changes?") },
            text = { Text("Your edits to this project's settings haven't been saved.") },
            confirmButton = {
                TextButton(onClick = { confirmDiscard = false; onClose() }, modifier = Modifier.testTag("projectSettings.discard")) {
                    Text("Discard changes", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { confirmDiscard = false }) { Text("Keep editing") } },
        )
    }
}

/** The project's icon inside the Name field, with a pencil badge: opens the icon picker. */
@Composable
private fun ProjectIconButton(icon: ProjectIcon, title: String, personal: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Box(
        Modifier
            .size(WeaveSize.minTap)
            .clickable(enabled = enabled, role = androidx.compose.ui.semantics.Role.Button, onClick = onClick)
            .semantics { contentDescription = "Change icon" }
            .testTag("project.icon"),
        contentAlignment = Alignment.Center,
    ) {
        // Persi's bell and sparkles draw as the Persi mark, as everywhere else.
        ProjectIconAvatar(icon, title, personal, size = 31.dp)
        Box(
            Modifier
                .align(Alignment.BottomEnd)
                .padding(4.dp)
                .size(16.dp)
                .clip(CircleShape)
                .background(Weave.colors.panel),
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.Filled.Edit, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(10.dp)) }
    }
}
