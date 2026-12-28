package com.specwithcode.android.ui.settings

import com.specwithcode.android.ui.chat.hidesKeyboardOnDrag
import android.os.Build
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.PanTool
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.outlined.Info
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.machines.AddMachineRow
import com.specwithcode.android.ui.machines.MachineListRow
import com.specwithcode.android.ui.machines.addMachineTitle
import com.specwithcode.sync.statusLabel
import java.time.Instant
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppearancePreference
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.TimelineDetail

const val PRIVACY_POLICY_URL = "https://spec-weave.com/privacy"

data class SettingsUi(
    val appearance: AppearancePreference,
    val dynamicColor: Boolean,
    /** The Show level every thread uses unless it has its own. */
    val timelineDetail: TimelineDetail = TimelineDetail.Default,
    val isSample: Boolean,
    val signedIn: Boolean,
    val machines: List<MachineSummary>,
    val versionName: String,
    val versionCode: Int,
    /** Persi is set up in this build and this is not sample data: adding a computer opens "Add a computer or phone". */
    val connectConfigured: Boolean = false,
    /** "Pixel 9 · Android 15", for About's This phone row. */
    val thisPhone: String? = null,
)

/** About's footer: with Persi, the account finds the computers; without it, the phone talks to them directly. */
internal fun aboutFooter(connectConfigured: Boolean): String = if (connectConfigured) {
    "Persi signs you in and finds your computers. Your threads travel over an encrypted connection to your computer, " +
        "which passes your messages to the AI tools you set up on it."
} else {
    "Your phone talks straight to the computers you connect. They pass your messages to the AI tools you set up on them."
}

/** "Google Pixel 9 · Android 15": the maker and model, without the maker twice, and the Android version. */
fun thisPhoneSummary(manufacturer: String?, model: String?, apiLevel: Int): String {
    val name = listOfNotNull(manufacturer?.replaceFirstChar { it.uppercase() }, model)
        .filter { it.isNotBlank() }
        .distinct()
        .let { parts -> if (parts.size == 2 && parts[1].startsWith(parts[0], ignoreCase = true)) listOf(parts[1]) else parts }
        .joinToString(" ")
        .ifBlank { "Android phone" }
    return "$name · ${com.specwithcode.sync.ConnectPhone.androidVersionName(apiLevel)}"
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    ui: SettingsUi,
    onBack: () -> Unit,
    onAppearance: (AppearancePreference) -> Unit,
    onDynamicColor: (Boolean) -> Unit,
    onTimelineDetail: (TimelineDetail) -> Unit = {},
    onSampleData: (Boolean) -> Unit,
    onMachines: () -> Unit,
    onLicenses: () -> Unit,
    /** Opens one machine's page. */
    onOpenMachine: (String) -> Unit = {},
    /** The Machines card's last row: "Add another computer", or "Connect a computer" when there is none. */
    onAddMachine: () -> Unit = onMachines,
    /** Cards after Machines: machine defaults and team rules. */
    machineCards: @Composable () -> Unit = {},
    /** Persi's Account card (sign in when signed out) and, signed in, Your phones; first, as on the iPhone. */
    connectSection: @Composable () -> Unit = {},
    /** This phone's own settings after Conversations: dictation language and its name on computers. */
    phoneSection: @Composable () -> Unit = {},
    /** Appearance > "Coordinator beside threads"; null hides the row. */
    coordinatorBeside: Boolean? = null,
    onCoordinatorBeside: (Boolean) -> Unit = {},
) {
    val uriHandler = LocalUriHandler.current
    var leavingSample by remember { mutableStateOf(false) }
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = { com.specwithcode.android.ui.home.LeadingWithSidebar { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } } },
                title = { Text("Settings") },
            )
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                // Dragging the form puts the keyboard away, as the iPhone's Settings sheet does.
                .hidesKeyboardOnDrag()
                .verticalScroll(rememberScrollState())
                .padding(WeaveSpacing.gutter)
                .testTag("settings.screen"),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
        ) {
            connectSection()
            GroupedCard(title = "Machines", modifier = Modifier.testTag("settings.machinesCard")) {
                val now = Instant.now()
                for (machine in ui.machines) {
                    MachineListRow(machine, machine.statusLabel(now), "settings.machine.${machine.id}") { onOpenMachine(machine.id) }
                    HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = 56.dp))
                }
                AddMachineRow(addMachineTitle(ui.machines.isNotEmpty()), Icons.Filled.Add, "settings.machines", onAddMachine)
            }
            machineCards()
            GroupedCard(title = "Appearance") {
                Column(Modifier.selectableGroup()) {
                    AppearancePreference.entries.forEachIndexed { index, option ->
                        if (index > 0) Divider()
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = WeaveSize.minTap)
                                .selectable(ui.appearance == option, role = Role.RadioButton) { onAppearance(option) }
                                .padding(horizontal = WeaveSpacing.s4)
                                .testTag("settings.appearance.${option.name.lowercase()}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(option.label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                            RadioButton(selected = ui.appearance == option, onClick = null)
                        }
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        Divider()
                        SwitchRow("Use wallpaper colors", "Off keeps the Persi colors.", ui.dynamicColor, "settings.dynamicColor", onDynamicColor)
                    }
                    if (coordinatorBeside != null) {
                        Divider()
                        SwitchRow(
                            "Coordinator beside threads",
                            "On an unfolded phone or a wide window, keep the project's coordinator on the left while a thread is open.",
                            coordinatorBeside,
                            "settings.coordinatorBeside",
                            onCoordinatorBeside,
                        )
                    }
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                GroupedCard(title = "Conversations") {
                    Text(
                        "Show",
                        style = MaterialTheme.typography.labelMedium,
                        color = Weave.colors.muted,
                        modifier = Modifier.padding(start = WeaveSpacing.s4, top = WeaveSpacing.s3, end = WeaveSpacing.s4),
                    )
                    Column(Modifier.selectableGroup()) {
                        TimelineDetail.entries.forEachIndexed { index, level ->
                            if (index > 0) Divider()
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 56.dp)
                                    .selectable(ui.timelineDetail == level, role = Role.RadioButton) { onTimelineDetail(level) }
                                    .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                                    .testTag("settings.show.${level.rawValue}"),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(level.label, style = MaterialTheme.typography.bodyLarge)
                                    Text(level.summary, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                                }
                                RadioButton(selected = ui.timelineDetail == level, onClick = null)
                            }
                        }
                    }
                }
                Text(
                    "Every thread on this phone shows this. A thread can have its own from the Show menu in its chat.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Weave.colors.muted,
                    modifier = Modifier.padding(horizontal = WeaveSpacing.s4).testTag("settings.show.footer"),
                )
            }
            phoneSection()
            GroupedCard(title = "Sample data") {
                SwitchRow(
                    "Show sample data",
                    "Try the app with made-up computers and projects. Nothing reaches a computer.",
                    ui.isSample,
                    "settings.sampleData",
                    onSampleData,
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                GroupedCard(title = "About") {
                    ui.thisPhone?.let { phone ->
                        DetailRow("This phone", icon = Icons.Filled.Smartphone, trailingText = phone, tag = "settings.thisPhone")
                        Divider()
                    }
                    DetailRow("Version", icon = Icons.Outlined.Info, trailingText = "${ui.versionName} (${ui.versionCode})", tag = "settings.version")
                    Divider()
                    DetailRow(
                        "Privacy policy",
                        subtitle = if (ui.connectConfigured) null else "Nothing goes through a Persi server.",
                        icon = Icons.Filled.PanTool,
                        showsChevron = true,
                        tag = "settings.privacy",
                    ) { uriHandler.openUri(PRIVACY_POLICY_URL) }
                    Divider()
                    LinkRow("Open-source licenses", "settings.licenses", onLicenses)
                }
                Text(
                    aboutFooter(ui.connectConfigured),
                    style = MaterialTheme.typography.bodySmall,
                    color = Weave.colors.muted,
                    modifier = Modifier.padding(horizontal = WeaveSpacing.s4).testTag("settings.about.footer"),
                )
            }
            if (ui.isSample) {
                GroupedCard {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = WeaveSize.minTap)
                            .clickable(role = Role.Button) { leavingSample = true }
                            .padding(horizontal = WeaveSpacing.s4)
                            .testTag("settings.sampleData.leave"),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Leave sample data", style = MaterialTheme.typography.bodyLarge, color = Weave.colors.fail)
                    }
                }
            }
        }
    }
    if (leavingSample) {
        AlertDialog(
            onDismissRequest = { leavingSample = false },
            title = { Text("Leave sample data?") },
            text = { Text("You go back to your own computers, or to the start to sign in or connect one.") },
            confirmButton = {
                // Leaves sample data only: a Persi account stays signed in.
                TextButton(onClick = { leavingSample = false; onSampleData(false) }, modifier = Modifier.testTag("settings.sampleData.leave.confirm")) {
                    Text("Leave", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { leavingSample = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Divider() = HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))

@Composable
private fun LinkRow(title: String, tag: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = WeaveSize.minTap)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = WeaveSpacing.s4)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = Weave.colors.control)
    }
}

@Composable
private fun SwitchRow(title: String, detail: String, checked: Boolean, tag: String, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .toggleable(checked, role = Role.Switch, onValueChange = onChange)
            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
        }
        Switch(checked = checked, onCheckedChange = null)
    }
}
