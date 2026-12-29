package com.specwithcode.android.ui.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Laptop
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material.icons.filled.UnfoldMore
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.ProviderMark
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CoordinatorButtonLabel
import com.specwithcode.sync.CoordinatorPickStore
import com.specwithcode.sync.CoordinatorSwitcher
import com.specwithcode.sync.ModelTraits
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSettingsDraft
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.aideSeat
import com.specwithcode.sync.isLinkedAide
import com.specwithcode.sync.linkedAlternatives
import com.specwithcode.wire.ModelOption

/** The coordinator sheet's model edit, read from the machine and staged until Save. */
data class CoordinatorEdit(
    val draft: ProjectSettingsDraft? = null,
    val problem: String? = null,
    val loading: Boolean = false,
    /** The project changed elsewhere since it was read: Save waits for a reload. */
    val needsReload: Boolean = false,
) {
    /** A model or option is picked and not saved. */
    val dirty: Boolean get() = draft?.pickedCoordinatorSelection != null

    /** A picked model the machine no longer lists cannot be saved. */
    val pickIsGone: Boolean get() = dirty && draft?.selectedChoice == null

    fun canSave(editable: Boolean, saving: Boolean): Boolean =
        dirty && editable && !needsReload && !loading && !saving && draft?.selectedChoice != null
}

/** A choice in the coordinator sheet, acted on once the sheet has closed. */
sealed interface CoordinatorDestination {
    /** Show that machine's coordinator; for a linked Persi, also choose it. */
    data class View(val ref: ProjectRef) : CoordinatorDestination

    data class MakeDefault(val ref: ProjectRef) : CoordinatorDestination

    data object Automatic : CoordinatorDestination

    /** A machine not reached yet: its connection. */
    data class Connection(val environmentId: String) : CoordinatorDestination

    /** The linked project in the same repository. */
    data class Linked(val ref: ProjectRef) : CoordinatorDestination
}

/** What the coordinator sheet's choices do. Ported from the iPhone `CoordinatorDestination` and the router's coordinator choices. */
object CoordinatorDestinations {
    sealed interface Go {
        /** Show this chat in place of the one open. */
        data class Open(val target: ChatTarget) : Go

        /** Open a machine's connection. */
        data class Machine(val environmentId: String) : Go

        /**
         * Automatic for a linked Persi, before the engine has published the cleared choice: the
         * row will lead with the seat automatic picks, so open nothing until it does, rather than
         * open the old seat now and move again a moment later.
         */
        data class AwaitSeat(val link: String) : Go
    }

    /** Every project, and a Persi linked across machines. A Persi that is not linked lives on one machine: nothing to switch. */
    fun showsSwitcher(row: ProjectSummary): Boolean = row.kind != ProjectKind.Personal || row.isLinkedAide

    /**
     * Saves what the choice keeps on this phone (a project's default, a linked Persi's machine)
     * and says where to go. [chooseSeat] keeps a linked Persi's machine. Persi's seats are its
     * own chats: an offline seat opens the seat that answers.
     */
    fun resolve(
        destination: CoordinatorDestination,
        current: ProjectRef,
        state: AppState,
        picks: CoordinatorPickStore,
        /** The app's state as it is now, read again after a choice is kept; the live engine publishes it a moment later. */
        reread: () -> AppState = { state },
        chooseSeat: (ProjectRef?, String) -> Unit,
    ): Go? {
        val row = state.project(current) ?: return null
        fun viewIn(now: AppState, ref: ProjectRef): Go {
            val aide = now.isAideSeat(ref)
            val shown = if (aide) now.project(ref)?.aideSeat(ref) ?: ref else ref
            return Go.Open(if (aide) ChatTarget.Aide(shown) else ChatTarget.Project(shown))
        }
        fun view(ref: ProjectRef): Go = viewIn(state, ref)
        fun choose(ref: ProjectRef): Go? {
            val project = state.project(ref) ?: return null
            if (!PersiRouting.canChooseCoordinator(project, ref)) return null
            val link = project.logicalProjectId
            if (project.isLinkedAide && link != null) chooseSeat(ref, link) else picks.save(ref, project)
            return view(ref)
        }
        return when (destination) {
            is CoordinatorDestination.View -> when {
                !row.contains(destination.ref) -> null
                row.isLinkedAide -> choose(destination.ref)
                else -> view(destination.ref)
            }
            is CoordinatorDestination.MakeDefault -> if (row.contains(destination.ref)) choose(destination.ref) else null
            CoordinatorDestination.Automatic -> {
                val link = row.logicalProjectId
                if (row.isLinkedAide && link != null) {
                    chooseSeat(null, link)
                    // A linked Persi's row leads with the seat automatic picks: read it again, as
                    // the iPhone does. Until the engine has published the cleared choice, wait.
                    val now = reread()
                    if (link in now.aideSeatPicks) Go.AwaitSeat(link) else viewIn(now, now.project(current)?.ref ?: row.ref)
                } else {
                    picks.clear(row)
                    view(row.ref)
                }
            }
            is CoordinatorDestination.Connection -> Go.Machine(destination.environmentId)
            is CoordinatorDestination.Linked -> {
                val other = row.linkedAlternatives(current, state.projects).firstOrNull { it.contains(destination.ref) } ?: return null
                Go.Open(PersiRouting.remembered(ChatTarget.Project(other.ref), state) { PersiRouting.defaultCoordinator(it, state, picks) })
            }
        }
    }
}

/**
 * The coordinator beside the composer: its machine and model in one capsule, which opens the
 * sheet to choose a machine, a model or model options. Port of the iPhone `CoordinatorButton`.
 */
@Composable
internal fun CoordinatorButton(label: CoordinatorButtonLabel, onClick: () -> Unit) {
    val colors = Weave.colors
    Box(
        Modifier
            .heightIn(min = WeaveSize.minTap)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClickLabel = CoordinatorButtonLabel.HINT, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = label.accessibilityLabel }
            .testTag("chat.coordinator"),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier
                .heightIn(min = 32.dp)
                .clip(CircleShape)
                .background(colors.panel)
                .padding(horizontal = WeaveSpacing.s3),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
        ) {
            Icon(Icons.Filled.Tune, contentDescription = null, tint = colors.muted, modifier = Modifier.size(16.dp))
            Text(label.machine, style = MaterialTheme.typography.labelLarge, color = colors.ink, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.widthIn(max = 140.dp))
            Box(Modifier.width(0.5.dp).height(14.dp).background(colors.line))
            Text(label.model, style = MaterialTheme.typography.labelLarge, color = colors.ink, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.widthIn(max = 160.dp))
            Icon(Icons.Filled.KeyboardArrowDown, contentDescription = null, tint = colors.muted, modifier = Modifier.size(14.dp))
        }
    }
}

/**
 * The coordinator's model on this machine, its options, Save and Cancel, and the machines it
 * runs on. Edits block switching machines until saved or cancelled. Port of the iPhone
 * `CoordinatorSheet`; choices that leave the chat go to [onDestination] after it closes.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CoordinatorSheet(
    viewModel: ChatViewModel,
    ui: ChatUi,
    state: AppState,
    onDestination: (CoordinatorDestination) -> Unit,
    onDismiss: () -> Unit,
) {
    val edit by viewModel.coordinatorEdit.collectAsStateWithLifecycle()
    val chat = ui.chat
    val editable = chat.machineOnline && chat.canEditCoordinatorModel
    val saving = ui.savingModel
    val dirty = edit.dirty
    // Swiping the sheet away is refused while an edit is staged or saving.
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != androidx.compose.material3.SheetValue.Hidden || !(viewModel.coordinatorEdit.value.dirty || ui.savingModel) })
    var pickingModel by rememberSaveable { mutableStateOf(false) }
    // A save that goes through closes the sheet, also one that ends after a rotation.
    val savesAtOpen = rememberSaveable(viewModel) { viewModel.coordinatorSaves.value }
    val saves by viewModel.coordinatorSaves.collectAsStateWithLifecycle()
    val dismiss by androidx.compose.runtime.rememberUpdatedState(onDismiss)
    LaunchedEffect(saves) { if (saves > savesAtOpen) dismiss() }
    LaunchedEffect(viewModel, editable) {
        if (editable && viewModel.coordinatorEdit.value.draft == null) viewModel.loadCoordinator()
    }
    fun close() {
        viewModel.closeCoordinatorEdit()
        onDismiss()
    }
    fun go(destination: CoordinatorDestination) {
        viewModel.closeCoordinatorEdit()
        onDismiss()
        onDestination(destination)
    }
    ModalBottomSheet(
        onDismissRequest = { if (!dirty && !saving) close() },
        sheetState = sheet,
        containerColor = Weave.colors.canvas,
        modifier = Modifier.testTag("coordinator.sheet"),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .hidesKeyboardOnDrag()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = WeaveSpacing.gutter),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = ::close, enabled = !saving, modifier = Modifier.testTag("coordinator.cancel")) { Text(if (dirty) "Cancel" else "Done") }
                Text(CoordinatorButtonLabel.SHEET_TITLE, style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, modifier = Modifier.weight(1f).padding(horizontal = WeaveSpacing.s2))
                when {
                    saving -> CircularProgressIndicator(Modifier.size(20.dp).semantics { contentDescription = "Saving" }, strokeWidth = 2.dp)
                    dirty -> TextButton(
                        onClick = viewModel::saveCoordinator,
                        enabled = edit.canSave(editable, saving),
                        modifier = Modifier.testTag("coordinator.save"),
                    ) { Text("Save") }
                }
            }
            val busy = saving || (edit.loading && edit.draft != null)
            ModelSection(edit, ui, editable, busy, onPick = { pickingModel = true }, onReload = viewModel::loadCoordinator, onOption = viewModel::setCoordinatorOption)
            viewModel.switcherContent(state)?.let { content ->
                // Switching machines waits for the edit to be saved or cancelled.
                SwitcherSection(content, enabled = !dirty && !busy, onDestination = ::go)
            }
            Spacer(Modifier.height(WeaveSpacing.s4))
        }
    }
    if (pickingModel) {
        val draft = edit.draft
        if (draft == null) {
            pickingModel = false
        } else {
            ModelPickerSheet(
                models = draft.coordinatorChoices,
                selectedId = draft.selectedChoice?.id,
                recentIds = emptyList(),
                onPick = { viewModel.pickCoordinatorModel(it); pickingModel = false },
                onDismiss = { pickingModel = false },
                machine = chat.machineLabel.ifEmpty { null },
            )
        }
    }
}

@Composable
private fun ModelSection(
    edit: CoordinatorEdit,
    ui: ChatUi,
    editable: Boolean,
    busy: Boolean,
    onPick: () -> Unit,
    onReload: () -> Unit,
    onOption: (String, ModelOption.Value) -> Unit,
) {
    val chat = ui.chat
    val colors = Weave.colors
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        GroupedCard(title = CoordinatorButtonLabel.sectionHeader(chat.machineLabel)) {
            edit.problem?.let { problem ->
                Text(problem, style = MaterialTheme.typography.bodyMedium, color = colors.fail, modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2).testTag("coordinator.problem"))
                if (editable) {
                    TextButton(onClick = onReload, enabled = !edit.loading, modifier = Modifier.padding(horizontal = WeaveSpacing.s2).testTag("coordinator.reload")) {
                        Text(if (edit.dirty) "Reload and keep edits" else "Reload")
                    }
                }
                RowDivider()
            }
            val draft = edit.draft
            when {
                !editable -> {
                    SheetValueRow("Model", chat.coordinatorModel ?: "Unknown")
                    RowDivider()
                    Text(
                        if (chat.machineOnline) CoordinatorButtonLabel.READ_ONLY else CoordinatorButtonLabel.RECONNECT,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.muted,
                        modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s3),
                    )
                }
                draft != null -> {
                    if (edit.pickIsGone) {
                        Text(CoordinatorButtonLabel.GONE_MODEL, style = MaterialTheme.typography.bodyMedium, color = colors.fail, modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2))
                    }
                    val choice = draft.selectedChoice
                    val fallback = draft.pickedCoordinatorSelection?.model ?: draft.coordinatorModel ?: chat.coordinatorModel
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = WeaveSize.minTap)
                            .clickable(enabled = draft.coordinatorChoices.isNotEmpty() && !busy, role = Role.Button, onClick = onPick)
                            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                            .testTag("coordinator.model"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
                    ) {
                        ProviderMark(choice?.brand)
                        Column(Modifier.weight(1f)) {
                            Text(choice?.name ?: fallback ?: "Choose a model", style = MaterialTheme.typography.bodyLarge, color = colors.ink)
                            Text(choice?.provider ?: draft.coordinatorSelection?.instanceId ?: "Available providers", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        }
                        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = colors.muted)
                    }
                    if (draft.coordinatorChoices.isEmpty()) {
                        RowDivider()
                        Text(CoordinatorButtonLabel.NO_MODELS, style = MaterialTheme.typography.bodyMedium, color = colors.ink, modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2))
                        TextButton(onClick = onReload, enabled = !edit.loading, modifier = Modifier.padding(horizontal = WeaveSpacing.s2)) { Text("Refresh models") }
                    } else {
                        CoordinatorOptions(draft, compact = true, enabled = !busy, onSet = onOption)
                    }
                }
                edit.loading -> Row(
                    Modifier.fillMaxWidth().padding(WeaveSpacing.s4),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
                ) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.muted)
                    Text("Loading models", style = MaterialTheme.typography.bodyMedium, color = colors.muted)
                }
            }
        }
        CoordinatorButtonLabel.footer(edit.dirty, editable)?.let { footer ->
            Text(footer, style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
        }
    }
}

@Composable
private fun SheetValueRow(title: String, value: String) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f))
        Text(value, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/**
 * The coordinator model's options. [compact] keeps effort beside the model and folds the rest
 * under "More model options", so long lists never push the machines off a short sheet; project
 * settings shows them all. Port of the iPhone `CoordinatorOptions`.
 */
@Composable
fun CoordinatorOptions(draft: ProjectSettingsDraft, compact: Boolean, enabled: Boolean = true, onSet: (String, ModelOption.Value) -> Unit) {
    if (!compact) {
        OptionRows(draft.coordinatorControls, enabled, onSet)
        return
    }
    val (primary, additional) = draft.coordinatorControlGroups
    var expanded by rememberSaveable { mutableStateOf(false) }
    OptionRows(primary, enabled, onSet)
    if (additional.isNotEmpty()) {
        RowDivider()
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = WeaveSize.minTap)
                .clickable(role = Role.Button) { expanded = !expanded }
                .semantics(mergeDescendants = true) { stateDescription = if (expanded) "Expanded" else "Collapsed" }
                .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                .testTag("coordinator.more"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(CoordinatorButtonLabel.MORE_OPTIONS, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f))
            Icon(if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown, contentDescription = null, tint = Weave.colors.muted)
        }
        AnimatedVisibility(expanded) { Column { OptionRows(additional, enabled, onSet) } }
    }
}

@Composable
private fun OptionRows(controls: List<ModelTraits.Control>, enabled: Boolean, onSet: (String, ModelOption.Value) -> Unit) {
    for (control in controls) {
        RowDivider()
        when (val kind = control.kind) {
            is ModelTraits.Control.Kind.Select -> {
                val value = kind.choices.firstOrNull { it.id == kind.current }?.label ?: "Default"
                ChoiceMenu(control.label, value, "coordinator.option.${control.id}", enabled) { dismiss ->
                    for (choice in kind.choices) {
                        DropdownMenuItem(
                            text = { Text(choice.label) },
                            leadingIcon = if (choice.id == kind.current) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                            onClick = { dismiss(); onSet(control.id, ModelOption.Value.Text(choice.id)) },
                        )
                    }
                }
            }
            is ModelTraits.Control.Kind.Toggle -> {
                val on = kind.current == true
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = WeaveSize.minTap)
                        .toggleable(on, enabled = enabled, role = Role.Switch) { onSet(control.id, ModelOption.Value.Flag(it)) }
                        .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                        .testTag("coordinator.option.${control.id}"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(control.label, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f))
                    Switch(checked = on, onCheckedChange = null, enabled = enabled)
                }
            }
        }
    }
}

/** A row whose whole width opens a menu: the title, the value and a chevron. Port of the iPhone `CoordinatorMenu`. */
@Composable
internal fun ChoiceMenu(title: String, value: String, tag: String, enabled: Boolean = true, items: @Composable (dismiss: () -> Unit) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = WeaveSize.minTap)
                .clickable(enabled = enabled, role = Role.Button) { open = true }
                .semantics(mergeDescendants = true) { contentDescription = title; stateDescription = value }
                .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                .alpha(if (enabled) 1f else 0.5f)
                .testTag(tag),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
        ) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f))
            Text(value, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.muted, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            Icon(Icons.Filled.UnfoldMore, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(16.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) { items { open = false } }
    }
}

/**
 * The machines a coordinator (or a linked Persi) runs on, the default kept on this phone, and a
 * linked project in the same repository. Port of the iPhone `OrchestratorSwitcher`.
 */
@Composable
private fun SwitcherSection(content: CoordinatorSwitcher.Content, enabled: Boolean, onDestination: (CoordinatorDestination) -> Unit) {
    val colors = Weave.colors
    if (content.showsMembers) {
        Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
            GroupedCard(title = content.header) {
                content.members.forEachIndexed { index, row ->
                    if (index > 0) RowDivider()
                    val action = row.action
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = WeaveSize.minTap)
                            .clickable(enabled = enabled && action !is CoordinatorSwitcher.Action.None, role = Role.Button) {
                                when (action) {
                                    is CoordinatorSwitcher.Action.Connection -> onDestination(CoordinatorDestination.Connection(action.environmentId))
                                    is CoordinatorSwitcher.Action.View -> onDestination(CoordinatorDestination.View(action.ref))
                                    CoordinatorSwitcher.Action.None -> Unit
                                }
                            }
                            .semantics(mergeDescendants = true) {
                                contentDescription = row.accessibilityLabel(content.persi)
                                selected = row.isCurrent
                            }
                            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                            .testTag("coordinator.view.${row.member.ref.environmentId}"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
                    ) {
                        Icon(Icons.Filled.Laptop, contentDescription = null, tint = colors.muted, modifier = Modifier.size(20.dp))
                        Column(Modifier.weight(1f)) {
                            Text(row.title, style = MaterialTheme.typography.bodyLarge, color = colors.ink)
                            Text(row.detail, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                        }
                        if (row.isCurrent) Icon(Icons.Filled.Check, contentDescription = null, tint = colors.iris)
                    }
                }
                content.missing.forEachIndexed { index, missing ->
                    if (index > 0 || content.members.isNotEmpty()) RowDivider()
                    TextButton(
                        onClick = { onDestination(CoordinatorDestination.Connection(missing.environmentId)) },
                        enabled = enabled && missing.paired,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = WeaveSpacing.s2).testTag("coordinator.missing.${missing.environmentId}"),
                    ) { Text(missing.title, modifier = Modifier.fillMaxWidth()) }
                }
                content.default?.let { default ->
                    if (content.members.isNotEmpty() || content.missing.isNotEmpty()) RowDivider()
                    ChoiceMenu(default.title, default.value, "coordinator.default", enabled) { dismiss ->
                        DropdownMenuItem(
                            text = { Text(default.automatic) },
                            leadingIcon = if (default.automaticSelected) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                            onClick = { dismiss(); onDestination(CoordinatorDestination.Automatic) },
                        )
                        for (choice in default.choices) {
                            DropdownMenuItem(
                                text = { Text(choice.title) },
                                leadingIcon = if (choice.selected) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                                enabled = choice.enabled,
                                onClick = { dismiss(); onDestination(CoordinatorDestination.MakeDefault(choice.ref)) },
                            )
                        }
                    }
                }
            }
            Text(content.footer, style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
        }
    }
    if (content.linked.isNotEmpty()) {
        Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
            GroupedCard(title = CoordinatorSwitcher.LINKED_HEADER) {
                content.linked.forEachIndexed { index, linked ->
                    if (index > 0) RowDivider()
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = WeaveSize.minTap)
                            .clickable(enabled = enabled, role = Role.Button) { onDestination(CoordinatorDestination.Linked(linked.project.ref)) }
                            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                            .testTag("coordinator.open-linked"),
                    ) {
                        Text(linked.title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = colors.iris)
                        Text(linked.machines, style = MaterialTheme.typography.bodySmall, color = colors.muted)
                    }
                }
            }
            Text(CoordinatorSwitcher.LINKED_FOOTER, style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
        }
    }
}
