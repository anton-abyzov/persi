package com.specwithcode.android.ui.linked

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.AppState
import com.specwithcode.sync.LinkedProjectEngine
import com.specwithcode.sync.LinkedProjectResolver
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CoordinatorSwitcher
import com.specwithcode.sync.isLinkedAide
import com.specwithcode.android.ui.home.CoordinatorDestination
import com.specwithcode.android.ui.machines.MachineSwatch
import androidx.compose.material3.HorizontalDivider
import androidx.compose.ui.semantics.heading
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Project settings > Machines: each machine that has the project, as equals. Takes no space for one machine. */
@Composable
fun LinkedProjectMachinesCard(project: ProjectRef, state: AppState, engine: AppEngine, modifier: Modifier = Modifier) {
    val linked = remember(project, engine) { LinkedProjectState(project, engine) }
    val scope = rememberCoroutineScope()
    var turningOn by remember(project) { mutableStateOf(false) }
    val copies = linked.copies(state)
    if (!LinkedProjectResolver.showsMachinesCard(copies, state.project(project))) return
    val latest by rememberUpdatedState(state)
    LaunchedEffect(linked) {
        while (true) {
            linked.refresh(latest)
            delay(LinkedProjectState.REFRESH_MILLIS)
        }
    }
    val coordinator = LinkedProjectResolver.coordinator(copies)
    Column(modifier.testTag("linked.machines"), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        GroupedCard(title = "Machines") {
            var first = true
            fun divider() = if (first) { first = false; false } else true
            val line = linked.unreachableLine(copies)
            val problem = LinkedProjectResolver.coordinatorProblem(copies)
            if (line != null) {
                val switchedOff = coordinator?.machineSwitchedOff == true
                divider()
                DetailRow(line, subtitle = if (switchedOff) null else problem, icon = Icons.Filled.Warning, iconTint = Weave.colors.warn, tag = "linked.unreachable")
            } else if (problem != null) {
                divider()
                DetailRow(problem, icon = Icons.Filled.Warning, iconTint = Weave.colors.warn)
            }
            linked.rows(copies).forEach { row ->
                if (divider()) RowDivider()
                val copy = row.copy
                DetailRow(
                    copy.machineLabel,
                    subtitle = LinkedProjectResolver.roleText(row.role),
                    trailingText = when {
                        copy.machineSwitchedOff -> "Off"
                        copy.machineOnline -> "Online"
                        copy.machineSettled -> "Offline"
                        else -> "Connecting"
                    },
                    tag = "linked.copy.${copy.ref.environmentId}",
                    trailing = { StatusDot(if (copy.machineOnline) Tone.Pass else Tone.Neutral) },
                )
            }
            val off = LinkedProjectResolver.switchedOffMachines(copies)
            if (off.isNotEmpty()) {
                if (divider()) RowDivider()
                DetailRow(
                    if (off.size == 1) "${off[0].machineLabel} is switched off on this phone" else "${off.size} linked machines are switched off",
                    trailingText = if (turningOn) "Turning on" else "Turn all on",
                    enabled = !turningOn,
                    tag = "linked.turnOn",
                ) {
                    turningOn = true
                    scope.launch {
                        LinkedProjectState.turnOn(off, engine)?.let { linked.message = it to true }
                        turningOn = false
                    }
                }
            }
        }
        Text(
            "Each machine has the project's files and runs its own coordinator.",
            style = MaterialTheme.typography.bodySmall,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4),
        )
        linked.message?.let { (text, isError) ->
            Banner(text, if (isError) Tone.Fail else Tone.Pass, actionLabel = "Dismiss", onAction = { linked.message = null })
        }
    }
}

/** "<machine> unreachable · last synced <time>" above a linked project's chat while its coordinator's machine is unreachable. */
@Composable
fun LinkedCoordinatorBanner(project: ProjectRef, state: AppState, engine: AppEngine, onMachines: (ProjectRef) -> Unit, modifier: Modifier = Modifier) {
    val linked = remember(project, engine) { LinkedProjectState(project, engine) }
    val line = linked.unreachableLine(linked.copies(state)) ?: return
    // Each refresh reads the newest machines, so a copy that reconnects is asked too.
    val latest by rememberUpdatedState(state)
    LaunchedEffect(linked) {
        while (true) {
            linked.refresh(latest)
            delay(LinkedProjectState.REFRESH_MILLIS)
        }
    }
    Banner(
        line, Tone.Warn, modifier.testTag("linked.banner"),
        actionLabel = "Machines",
        onAction = { onMachines(LinkedProjectState.settingsTarget(project, engine, state)) },
    )
}

/**
 * Asks once per linked project to turn on its machines switched off on this phone, when the project
 * opens. The project is remembered only once the person answers.
 */
@Composable
fun LinkedMachinesPrompt(project: ProjectRef, state: AppState, engine: AppEngine, onFailure: (String) -> Unit) {
    val linkedEngine = engine as? LinkedProjectEngine ?: return
    val summary = state.project(project)
    if (summary?.kind == ProjectKind.Personal) return
    val context = LocalContext.current
    val memory = remember { LinkedMachinesPromptMemory(context.getSharedPreferences(PROMPT_PREFS, Context.MODE_PRIVATE)) }
    var answered by remember(project) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val copies = linkedEngine.linkedCopies(project, state)
    val key = LinkedProjectResolver.projectKey(copies, project)
    if (answered || !LinkedProjectResolver.shouldPromptSwitchedOff(key, copies, memory.asked())) return
    val machines = LinkedProjectResolver.switchedOffMachines(copies)
    fun answer() {
        memory.remember(key)
        answered = true
    }
    AlertDialog(
        onDismissRequest = ::answer,
        title = { Text(LinkedProjectResolver.switchedOffPromptTitle(machines)) },
        text = { Text(LinkedProjectResolver.switchedOffPromptMessage(machines, summary?.title ?: "this project")) },
        confirmButton = {
            TextButton(onClick = {
                answer()
                scope.launch { LinkedProjectState.turnOn(machines, engine)?.let(onFailure) }
            }, modifier = Modifier.testTag("linked.prompt.turnOn")) { Text("Turn on") }
        },
        dismissButton = { TextButton(onClick = ::answer) { Text("Not now") } },
    )
}

private const val PROMPT_PREFS = "linked-projects"

/**
 * Picks which machine's coordinator a project on several machines shows, or which machine a
 * linked Persi uses, as the iPhone's `OrchestratorSwitcher`. A project's view switch is
 * temporary: only "Default on this phone" changes what its row opens. For a linked Persi a tap on
 * a machine is the choice itself ("Persi on"), kept on this phone; an offline seat can be chosen,
 * one not reached yet opens its connection. A separate linked project in the same repository is
 * offered below. Rules and words come from [CoordinatorSwitcher].
 */
@Composable
fun OrchestratorSwitcher(
    current: ProjectRef,
    state: AppState,
    /** The phone's default for the row: `RootRouter.defaultCoordinator`. */
    preferred: ProjectRef?,
    /** The default of a linked alternative, for its "Open <title> on <machine>". */
    defaultOf: (ProjectSummary) -> ProjectRef? = { null },
    onDestination: (CoordinatorDestination) -> Unit,
) {
    val row = state.project(current) ?: return
    // Only a linked Persi and projects offer it: an assistant on its own has nowhere to switch.
    if (row.kind == ProjectKind.Personal && !row.isLinkedAide) return
    val content = CoordinatorSwitcher.content(
        row, current, state.projects, preferred,
        approvalCode = { id -> state.machine(id)?.deviceApprovalCode },
        machineName = { id -> state.machine(id)?.displayName },
        defaultOf = defaultOf,
    )
    if (!content.showsMembers && content.linked.isEmpty()) return
    val viewing = content.members.firstOrNull { it.isCurrent }
    val label = viewing?.title ?: row.machineLabel.ifEmpty { "Machine" }
    val online = viewing?.member?.machineOnline ?: row.machineOnline
    var open by remember { mutableStateOf(false) }
    fun go(destination: CoordinatorDestination) {
        open = false
        onDestination(destination)
    }
    Box {
        TextButton(
            onClick = { open = true },
            modifier = Modifier.testTag("orchestrator.switcher").semantics {
                contentDescription = if (content.persi) "${content.header} $label" else "Viewing $label"
            },
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1)) {
                StatusDot(if (online) Tone.Pass else Tone.Neutral)
                Text(label, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.widthIn(max = 120.dp),
                    color = if (online) Weave.colors.ink else Weave.colors.muted)
                Icon(Icons.Filled.ArrowDropDown, contentDescription = null, tint = Weave.colors.muted)
            }
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.widthIn(max = 320.dp)) {
            if (content.showsMembers) {
                MenuNote(content.header, heading = true)
                content.members.forEach { member ->
                    val action = member.action
                    DropdownMenuItem(
                        text = {
                            Column {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    MachineSwatch(member.member.machineColor ?: state.machineColors[member.member.ref.environmentId], Modifier.padding(end = 6.dp))
                                    Text(member.title)
                                }
                                Text(member.detail, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                            }
                        },
                        leadingIcon = if (member.isCurrent) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                        modifier = Modifier
                            .semantics { contentDescription = member.accessibilityLabel(content.persi) }
                            .testTag("orchestrator.member.${member.member.ref.environmentId}"),
                        onClick = {
                            when (action) {
                                is CoordinatorSwitcher.Action.View -> go(CoordinatorDestination.View(action.ref))
                                is CoordinatorSwitcher.Action.Connection -> go(CoordinatorDestination.Connection(action.environmentId))
                                CoordinatorSwitcher.Action.None -> open = false
                            }
                        },
                    )
                }
                content.missing.forEach { missing ->
                    DropdownMenuItem(
                        text = { Text(missing.title) },
                        enabled = missing.paired,
                        modifier = Modifier.testTag("orchestrator.missing.${missing.environmentId}"),
                        onClick = { go(CoordinatorDestination.Connection(missing.environmentId)) },
                    )
                }
                MenuNote(content.footer)
            }
            content.default?.let { default ->
                HorizontalDivider(color = Weave.colors.line)
                MenuNote("${default.title}: ${default.value}", heading = true)
                DropdownMenuItem(
                    text = { Text(default.automatic) },
                    leadingIcon = if (default.automaticSelected) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                    modifier = Modifier.testTag("orchestrator.default.automatic"),
                    onClick = { go(CoordinatorDestination.Automatic) },
                )
                default.choices.forEach { choice ->
                    DropdownMenuItem(
                        text = { Text(choice.title) },
                        enabled = choice.enabled,
                        leadingIcon = if (choice.selected) ({ Icon(Icons.Filled.Check, contentDescription = null) }) else null,
                        modifier = Modifier.testTag("orchestrator.default.${choice.ref.environmentId}"),
                        onClick = { go(CoordinatorDestination.MakeDefault(choice.ref)) },
                    )
                }
            }
            if (content.linked.isNotEmpty()) {
                HorizontalDivider(color = Weave.colors.line)
                MenuNote(CoordinatorSwitcher.LINKED_HEADER, heading = true)
                content.linked.forEach { linked ->
                    DropdownMenuItem(
                        text = {
                            Column {
                                Text(linked.title)
                                Text(linked.machines, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                            }
                        },
                        modifier = Modifier.testTag("coordinator.open-linked"),
                        onClick = { go(CoordinatorDestination.Linked(linked.project.ref)) },
                    )
                }
                MenuNote(CoordinatorSwitcher.LINKED_FOOTER)
            }
        }
    }
}

@Composable
private fun MenuNote(text: String, heading: Boolean = false) {
    Text(
        text,
        style = if (heading) MaterialTheme.typography.labelMedium else MaterialTheme.typography.bodySmall,
        color = Weave.colors.muted,
        modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2).semantics { if (heading) heading() },
    )
}

/** "<chosen> is offline, Persi is answering from <answering>", above Persi's chat while a machine stands in. */
@Composable
fun PersiStandInNotice(target: ChatTarget, state: AppState, modifier: Modifier = Modifier) {
    val line = state.aideStandInLine(target) ?: return
    Banner(line, Tone.Neutral, modifier.testTag("chat.standIn"))
}

/**
 * The switcher of a coordinator's or Persi's chat ([target]), with what a tap does: the choice
 * is kept through [router], then [onOpen] replaces the chat or [onMachine] opens a machine. In
 * the wide column ([beside]) a choice changes the column only.
 */
@Composable
fun CoordinatorSwitch(
    target: ChatTarget,
    state: AppState,
    router: com.specwithcode.android.ui.home.RootRouter,
    engine: AppEngine,
    beside: Boolean,
    onOpen: (ChatTarget) -> Unit,
    onMachine: (String) -> Unit,
) {
    val project = when (target) {
        is ChatTarget.Project -> target.project
        is ChatTarget.Aide -> target.project
        is ChatTarget.Thread -> return
    }
    val row = state.project(project) ?: return
    OrchestratorSwitcher(project, state, preferred = router.defaultCoordinator(row, state), defaultOf = { router.defaultCoordinator(it, state) }) { destination ->
        when (val next = router.open(destination, project, beside, state, engine)) {
            is com.specwithcode.android.ui.home.SwitcherNav.Open -> onOpen(next.target)
            is com.specwithcode.android.ui.home.SwitcherNav.Machine -> onMachine(next.environmentId)
            com.specwithcode.android.ui.home.SwitcherNav.Stay -> Unit
        }
    }
}
