package com.specwithcode.android.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.CountBadge
import com.specwithcode.android.ui.components.ProjectSummaryAvatar
import com.specwithcode.android.ui.machines.MachineSwatch
import com.specwithcode.sync.ProjectMachineMark
import com.specwithcode.android.ui.components.SectionLabel
import com.specwithcode.android.ui.components.StatusChip
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.components.statusLabel
import com.specwithcode.android.ui.components.statusTone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.SharedProjectBadge
import com.specwithcode.sync.ThreadSummary

/** Leading inset of a thread row under its project in the drawer. */
internal val ThreadIndent = 36.dp

internal fun LazyListScope.header(title: String, count: Int? = null) {
    item("header/$title") {
        SectionLabel(
            if (count != null) "$title · $count" else title,
            Modifier.padding(top = WeaveSpacing.s4, bottom = WeaveSpacing.s1).semantics {
                heading()
                if (count != null) contentDescription = "$title, $count"
            },
        )
    }
}

/** The small mark a project linked across machines wears; its words are part of the row's description. */
@Composable
internal fun SharedProjectGlyph(badge: SharedProjectBadge, modifier: Modifier = Modifier) {
    Icon(
        if (badge.role == SharedProjectBadge.Role.Coordinator) Icons.Filled.Share else Icons.AutoMirrored.Filled.ArrowForward,
        contentDescription = null,
        tint = Weave.colors.gold,
        modifier = modifier.size(14.dp),
    )
}

/**
 * A project row: avatar, name, machine and counts. Tap opens the coordinator; press and hold
 * offers its threads and settings ([onThreads], [onEdit]).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ProjectRow(
    section: ProjectSection,
    expanded: Boolean?,
    onToggle: () -> Unit,
    onOpen: () -> Unit,
    tagPrefix: String = "project.row",
    badge: SharedProjectBadge? = null,
    onThreads: (() -> Unit)? = null,
    onEdit: (() -> Unit)? = null,
    /** The row's name: a Persi row says "Persi" or "Persi on <machine>". */
    title: String = section.project.title,
    /** The machines named under the name, each after its colour; empty uses [subtitle]. */
    machines: List<ProjectMachineMark> = emptyList(),
    /** The second line's lead; null names no machine (one machine and a name nobody shares). */
    subtitle: String? = if (section.project.members.size > 1) "${section.project.members.size} computers" else section.project.machineLabel,
    tag: String = "$tagPrefix.${section.project.ref.projectId}",
    /** What the row says to accessibility after its name; null builds it from the counts. */
    spoken: String? = null,
    /** The drawer row of the chat on screen. */
    selected: Boolean = false,
) {
    val project = section.project
    val colors = Weave.colors
    var menu by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .drawerSelection(selected)
                .heightIn(min = 56.dp)
                .combinedClickable(
                    role = Role.Button,
                    onClickLabel = "Open the coordinator",
                    onLongClickLabel = if (onThreads != null) "More actions" else null,
                    onLongClick = if (onThreads != null) ({ menu = true }) else null,
                    onClick = onOpen,
                )
                .padding(horizontal = WeaveSpacing.s2)
                .testTag(tag),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ProjectSummaryAvatar(project)
            Column(
                Modifier
                    .weight(1f)
                    .padding(start = WeaveSpacing.s3)
                    .semantics(mergeDescendants = true) {
                        contentDescription = if (spoken != null) listOf(title, spoken).filter { it.isNotEmpty() }.joinToString(", ") else buildString {
                            append(title)
                            append(", ")
                            append(machines.joinToString(", ") { it.name }.ifEmpty { project.machineLabel })
                            if (machines.isEmpty() && !project.machineOnline) append(", offline")
                            machines.filter { !it.online }.forEach { append(", ${it.name} offline") }
                            if (section.pendingCount > 0) append(", ${section.pendingCount} need you")
                            if (section.workingCount > 0) append(", ${section.workingCount} working")
                            if (section.waitingCount > 0) append(", ${section.waitingCount} waiting")
                            badge?.let { append(", ${it.label}") }
                        }
                    },
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        title,
                        style = MaterialTheme.typography.bodyLarge,
                        fontWeight = if (project.hasUnread) FontWeight.SemiBold else FontWeight.Medium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    badge?.let { SharedProjectGlyph(it, Modifier.padding(start = WeaveSpacing.s1).testTag("$tagPrefix.shared.${project.ref.projectId}")) }
                }
                val counts = buildList {
                    if (section.workingCount > 0) add("${section.workingCount} working")
                    if (section.waitingCount > 0) add("${section.waitingCount} waiting")
                    if (project.paused) add("Paused")
                }.joinToString(" · ")
                if (machines.isNotEmpty() || subtitle != null || counts.isNotEmpty()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        StatusDot(if (project.machineOnline) Tone.Pass else Tone.Neutral, size = 6.dp)
                        Spacer(Modifier.width(6.dp))
                        // Each machine's name follows its colour, so colour never tells them apart alone.
                        machines.forEachIndexed { index, machine ->
                            if (index > 0) Text(" · ", style = MaterialTheme.typography.bodySmall, color = colors.muted)
                            MachineSwatch(machine.color, Modifier.padding(end = 4.dp))
                            Text(machine.name, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                        }
                        if (machines.isEmpty() && subtitle != null) {
                            MachineSwatch(project.machineColor, Modifier.padding(end = 4.dp))
                        }
                        val rest = listOfNotNull(subtitle.takeIf { machines.isEmpty() }, counts.ifEmpty { null })
                        if (rest.isNotEmpty()) {
                            Text(
                                (if (machines.isNotEmpty()) " · " else "") + rest.joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
            CountBadge(section.pendingCount, Tone.Warn, "${section.pendingCount} need you", Modifier.testTag("$tagPrefix.pending.${project.ref.projectId}"))
            if (expanded != null) {
                IconButton(
                    onClick = onToggle,
                    modifier = Modifier.semantics { stateDescription = if (expanded) "Expanded" else "Collapsed" }.testTag("$tagPrefix.toggle.${project.ref.projectId}"),
                ) {
                    Icon(
                        if (expanded) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                        contentDescription = if (expanded) "Hide threads of ${project.title}" else "Show threads of ${project.title}",
                    )
                }
            }
        }
        if (onThreads != null) {
            ProjectRowMenu(project, menu, onDismiss = { menu = false }, onOpen = onOpen, onThreads = onThreads, onEdit = onEdit)
        }
    }
}

/** A thread row: status, title, project or preview, and its status chip. [modifier] carries the click and row actions. */
@Composable
internal fun ThreadRow(
    thread: ThreadSummary,
    showProject: Boolean,
    modifier: Modifier,
    indent: Boolean = false,
    tagPrefix: String = "thread.row",
    /** The colour of the machine the second line starts with, when it names one. */
    machineColor: com.specwithcode.wire.MachineColor? = null,
) {
    val colors = Weave.colors
    val status = thread.statusLabel()
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .padding(start = if (indent) ThreadIndent else WeaveSpacing.s2, end = WeaveSpacing.s2, top = WeaveSpacing.s2, bottom = WeaveSpacing.s2)
            .semantics(mergeDescendants = true) {
                contentDescription = listOfNotNull(
                    thread.title,
                    status,
                    if (showProject) thread.projectTitle else null,
                    if (thread.isUnread) "unread" else null,
                    if (thread.isPinned) "pinned" else null,
                ).joinToString(", ")
            }
            .testTag("$tagPrefix.${thread.ref.threadId}"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StatusDot(thread.statusTone())
        Column(Modifier.weight(1f).padding(start = WeaveSpacing.s3)) {
            Text(
                thread.title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (thread.isUnread) FontWeight.SemiBold else null,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val second = listOfNotNull(if (showProject) thread.projectTitle else null, thread.preview).joinToString(" · ")
            if (second.isNotEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (machineColor != null) com.specwithcode.android.ui.machines.MachineSwatch(machineColor, Modifier.padding(end = WeaveSpacing.s1))
                    Text(second, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        // Every row shows its state's word, as the desktop does, so a Finished or Planned thread is never blank.
        StatusChip(status, thread.statusTone(), Modifier.padding(start = WeaveSpacing.s2))
        thread.planProgress?.let {
            Text("${it.completed}/${it.total}", style = MaterialTheme.typography.labelSmall, color = colors.muted, modifier = Modifier.padding(start = WeaveSpacing.s2))
        }
    }
}

/** A thread row with its actions; without a [host] it is a plain button. */
@Composable
internal fun ActionThreadRow(
    thread: ThreadSummary,
    host: RowActionHost?,
    showProject: Boolean,
    indent: Boolean = false,
    tagPrefix: String = "thread.row",
    machineColor: com.specwithcode.wire.MachineColor? = null,
    /** The drawer row of the chat on screen. */
    selected: Boolean = false,
    onOpen: () -> Unit,
) {
    Box(Modifier.drawerSelection(selected)) {
        if (host == null) {
            ThreadRow(thread, showProject, Modifier.combinedClickableButton(onOpen), indent, tagPrefix, machineColor)
        } else {
            ThreadRowActions(thread, host, onOpen, "$tagPrefix.${thread.ref.threadId}") { modifier ->
                ThreadRow(thread, showProject, modifier, indent, tagPrefix, machineColor)
            }
        }
    }
}

/** Marks the drawer row of the chat on screen, as the iPhone's `drawerSelection`. */
@Composable
internal fun Modifier.drawerSelection(selected: Boolean): Modifier {
    if (!selected) return this
    val panel = Weave.colors.panel
    return this
        .background(panel, androidx.compose.foundation.shape.RoundedCornerShape(com.specwithcode.android.ui.theme.WeaveRadius.lg))
        .semantics { this.selected = true }
}

@OptIn(ExperimentalFoundationApi::class)
private fun Modifier.combinedClickableButton(onClick: () -> Unit): Modifier = combinedClickable(role = Role.Button, onClick = onClick)
