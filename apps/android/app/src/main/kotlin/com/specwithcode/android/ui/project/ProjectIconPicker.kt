package com.specwithcode.android.ui.project

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.specwithcode.android.ui.components.ProjectIconAvatar
import com.specwithcode.android.ui.components.ProjectIdentity
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.ProjectIcon
import com.specwithcode.sync.persiMarkTone

/** The icon picker's choices and rules. Port of the iPhone's `ProjectIconPicker`, with the desktop's Lucide names. */
object ProjectIconChoices {
    val colors = listOf("indigo", "violet", "fuchsia", "rose", "orange", "amber", "emerald", "teal", "sky", "gray")

    val glyphs = listOf(
        "code", "terminal", "sparkles", "cpu", "globe", "server", "network", "wand-sparkles",
        "database", "cloud", "smartphone", "laptop", "layers", "blocks", "package", "workflow",
        "flask-conical", "atom", "wrench", "shield-check", "zap", "flame", "book-open", "notebook-pen",
        "chart-line", "kanban", "palette", "film", "music", "gamepad-2", "briefcase", "store",
        "trophy", "target", "heart", "house", "leaf", "map", "plane", "dumbbell",
    )

    /** Persi also offers its own bell. */
    fun glyphs(personal: Boolean): List<String> = if (personal) listOf("concierge-bell") + glyphs else glyphs

    /** Whether the colours are off for [icon]: an emoji, or the Persi mark a personal assistant's bell or sparkles draws as. */
    fun colorsOff(icon: ProjectIcon, personal: Boolean): Boolean = icon is ProjectIcon.Emoji || icon.persiMarkTone(personal) != null

    val emoji = listOf("🚀", "⚡️", "🧪", "🛠️", "🎯", "🏆", "📚", "🎨", "🎬", "🎵", "⚽️", "🌱", "🏠", "💡", "🔥", "✨")

    fun colorOf(icon: ProjectIcon): String? = when (icon) {
        is ProjectIcon.Symbol -> icon.color
        is ProjectIcon.Monogram -> icon.color
        is ProjectIcon.Emoji, ProjectIcon.None -> null
    }

    /** The colour the picker starts on: the icon's own, else the one the project name gives it. */
    fun initialColor(icon: ProjectIcon, title: String): String = colorOf(icon) ?: ProjectIdentity.tintName(title)

    /** Keeps the glyph or initials in the new colour; no icon becomes initials; an emoji has no colour. */
    fun recolor(icon: ProjectIcon, color: String): ProjectIcon = when (icon) {
        is ProjectIcon.Symbol -> icon.copy(color = color)
        is ProjectIcon.Monogram -> icon.copy(color = color)
        ProjectIcon.None -> ProjectIcon.Monogram("", color)
        is ProjectIcon.Emoji -> icon
    }

    /** An icon as plain strings, so the picker's choice survives rotation and process death. */
    fun encode(icon: ProjectIcon): List<String?> = when (icon) {
        is ProjectIcon.Symbol -> listOf("symbol", icon.name, icon.color)
        is ProjectIcon.Monogram -> listOf("monogram", icon.text, icon.color)
        is ProjectIcon.Emoji -> listOf("emoji", icon.emoji, null)
        ProjectIcon.None -> listOf("none", null, null)
    }

    fun decode(parts: List<String?>): ProjectIcon = when (parts.getOrNull(0)) {
        "symbol" -> ProjectIcon.Symbol(parts.getOrNull(1).orEmpty(), parts.getOrNull(2))
        "monogram" -> ProjectIcon.Monogram(parts.getOrNull(1).orEmpty(), parts.getOrNull(2))
        "emoji" -> ProjectIcon.Emoji(parts.getOrNull(1).orEmpty())
        else -> ProjectIcon.None
    }

    val saver: Saver<ProjectIcon, ArrayList<String?>> = Saver(save = { ArrayList(encode(it)) }, restore = { decode(it) })

    /** Same glyph or emoji, whatever the colour; any initials match initials. */
    fun sameShape(a: ProjectIcon, b: ProjectIcon): Boolean = when {
        a is ProjectIcon.Symbol && b is ProjectIcon.Symbol -> a.name == b.name
        a is ProjectIcon.Emoji && b is ProjectIcon.Emoji -> a.emoji == b.emoji
        a is ProjectIcon.Monogram && (b is ProjectIcon.Monogram || b == ProjectIcon.None) -> true
        else -> false
    }

    /** What is saved: initials without text use the project name (the machine keeps at most two characters). */
    fun preview(icon: ProjectIcon, title: String): ProjectIcon =
        if (icon is ProjectIcon.Monogram && icon.text.isEmpty()) icon.copy(text = ProjectIdentity.identityMonogram(title)) else icon
}

/** Chooses a project's icon: initials, a glyph or an emoji, in one of the project colours. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProjectIconPicker(
    title: String,
    current: ProjectIcon,
    personal: Boolean,
    onDismiss: () -> Unit,
    onPick: (ProjectIcon) -> Unit,
) {
    // Kept across rotation: the picker itself stays open then.
    var icon by rememberSaveable(stateSaver = ProjectIconChoices.saver) { mutableStateOf(current) }
    var color by rememberSaveable { mutableStateOf(ProjectIconChoices.initialColor(current, title)) }
    val preview = ProjectIconChoices.preview(icon, title)
    // An emoji has no colour, and the Persi mark keeps its brand colours whatever colour is stored.
    val colorsOff = ProjectIconChoices.colorsOff(icon, personal)
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Scaffold(
            containerColor = Weave.colors.canvas,
            modifier = Modifier.fillMaxSize().testTag("icon.picker"),
            topBar = {
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                    navigationIcon = {
                        IconButton(onClick = onDismiss) { Icon(Icons.Filled.Close, contentDescription = "Cancel") }
                    },
                    title = { Text("Icon") },
                    actions = {
                        FilledIconButton(
                            onClick = { onPick(preview) },
                            modifier = Modifier.padding(end = WeaveSpacing.s2).testTag("icon.use"),
                        ) { Icon(Icons.Filled.Check, contentDescription = "Use icon") }
                    },
                )
            },
        ) { padding ->
            Column(
                Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = WeaveSpacing.gutter)
                    .padding(bottom = WeaveSpacing.s8),
                verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
            ) {
                Box(Modifier.fillMaxWidth().padding(top = WeaveSpacing.s2), contentAlignment = Alignment.Center) {
                    ProjectIconAvatar(preview, title, personal, size = 72.dp)
                }
                Section("Color") {
                    Row(Modifier.fillMaxWidth().alpha(if (colorsOff) 0.4f else 1f)) {
                        ProjectIconChoices.colors.forEach { name ->
                            val tint = Weave.colors.tint(name)
                            val chosen = color == name
                            Box(
                                Modifier
                                    .weight(1f)
                                    .heightIn(min = WeaveSize.minTap)
                                    .clickable(enabled = !colorsOff, role = Role.RadioButton) {
                                        color = name
                                        icon = ProjectIconChoices.recolor(icon, name)
                                    }
                                    .semantics {
                                        contentDescription = name.replaceFirstChar { it.uppercase() }
                                        selected = chosen
                                    }
                                    .testTag("icon.color.$name"),
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(Modifier.size(26.dp).clip(CircleShape).background(tint), contentAlignment = Alignment.Center) {
                                    if (chosen) Box(Modifier.size(22.dp).border(BorderStroke(2.dp, Weave.colors.canvas), CircleShape))
                                }
                            }
                        }
                    }
                }
                Section("Icon") {
                    IconGrid(
                        listOf(ProjectIcon.Monogram("", color) to "Initials") +
                            ProjectIconChoices.glyphs(personal).map { ProjectIcon.Symbol(it, color) to it.replace('-', ' ') },
                        selected = icon,
                        title = title,
                        color = color,
                        personal = personal,
                    ) { icon = it }
                }
                Section("Emoji") {
                    IconGrid(ProjectIconChoices.emoji.map { ProjectIcon.Emoji(it) to it }, selected = icon, title = title, color = color, personal = personal) { icon = it }
                }
            }
        }
    }
}

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        Text(title, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold), color = Weave.colors.muted)
        content()
    }
}

/** Cells between 48 and 64 dp wide, as many as fit. */
@Composable
private fun IconGrid(
    options: List<Pair<ProjectIcon, String>>,
    selected: ProjectIcon,
    title: String,
    color: String,
    personal: Boolean,
    onSelect: (ProjectIcon) -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val gap = WeaveSpacing.s2
        val columns = ((maxWidth + gap) / (48.dp + gap)).toInt().coerceAtLeast(1)
        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
            options.chunked(columns).forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                    row.forEach { (option, label) ->
                        val chosen = ProjectIconChoices.sameShape(option, selected)
                        val shown = if (option is ProjectIcon.Monogram) ProjectIcon.Monogram(ProjectIdentity.identityMonogram(title), color) else option
                        Box(
                            Modifier
                                .weight(1f)
                                .heightIn(min = 52.dp)
                                .clip(RoundedCornerShape(WeaveRadius.tile))
                                .background(if (chosen) Weave.colors.goldTint else Color.Transparent)
                                .border(BorderStroke(1.5.dp, if (chosen) Weave.colors.gold else Color.Transparent), RoundedCornerShape(WeaveRadius.tile))
                                .clickable(role = Role.RadioButton) { onSelect(option) }
                                .semantics {
                                    contentDescription = label
                                    this.selected = chosen
                                },
                            contentAlignment = Alignment.Center,
                        ) { ProjectIconAvatar(shown, title, personal, size = 36.dp) }
                    }
                    repeat(columns - row.size) { Box(Modifier.weight(1f)) }
                }
            }
        }
    }
}
