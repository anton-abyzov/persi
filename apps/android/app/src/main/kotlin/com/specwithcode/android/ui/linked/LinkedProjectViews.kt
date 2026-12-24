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
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.ProjectRef
import java.time.Instant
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
fun LinkedCoordinatorBanner(project: ProjectRef, state: AppState, engine: AppEngine, onMachines: (ProjectRef) -> Unit, modifier: Modifier = Modifier, coveredMachine: String? = null) {
    val linked = remember(project, engine) { LinkedProjectState(project, engine) }
    val line = linked.unreachableLine(linked.copies(state), coveredMachine) ?: return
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
