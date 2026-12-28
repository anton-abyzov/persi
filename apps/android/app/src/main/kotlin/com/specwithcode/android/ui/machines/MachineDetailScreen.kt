package com.specwithcode.android.ui.machines

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.dotColor
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.sync.recoveryMessage
import com.specwithcode.sync.recoveryTitle
import com.specwithcode.sync.showsRecovery
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.PauseCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Laptop
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.QrCode
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import com.specwithcode.android.ui.chat.readable
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.EmptyState
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.settings.TeamRulesCard
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import kotlinx.coroutines.launch

/** Below this many days the pairing gets a warning. */
internal const val EXPIRY_WARNING_DAYS = 5

/** "today", "in 1 day", "in 5 days", or "Unknown". */
internal fun expiryText(days: Int?): String = when {
    days == null -> "Unknown"
    days < 1 -> "today"
    days == 1 -> "in 1 day"
    else -> "in $days days"
}

/** The notice a machine shows above its details, as the iPhone shows it; null when all is well. */
internal data class MachineNotice(val title: String?, val message: String, val tone: Tone, val pairAgain: Boolean = false)

internal fun MachineSummary.notice(): MachineNotice? = when {
    // Paused, or not online once the connecting grace is over: what to do about it.
    showsRecovery -> MachineNotice(recoveryTitle, recoveryMessage, Tone.Neutral)
    needsSignIn -> MachineNotice("Sign in again", "You signed out, so this phone can't reach $displayName. Sign in again in Settings.", Tone.Fail)
    status == MachineStatus.NeedsRepair && !hasDirectPairing && viaConnect -> MachineNotice(
        "Can't reach $displayName",
        "Persi couldn't open a connection to $displayName. Make sure Persi remote access is on in its Settings > Machines.",
        Tone.Fail,
    )
    status == MachineStatus.NeedsRepair -> MachineNotice(
        "Connect again",
        reapprovalNotice ?: "The direct connection to $displayName has expired. Connect again to keep using it from this phone.",
        Tone.Fail,
        pairAgain = true,
    )
    status == MachineStatus.Unsupported -> MachineNotice("Update needed", "Update Persi on $displayName to use it from this phone.", Tone.Warn)
    hasDirectPairing && tokenDaysLeft != null && tokenDaysLeft!! < EXPIRY_WARNING_DAYS -> MachineNotice(
        "Connect again soon",
        "The direct connection to $displayName expires ${expiryText(tokenDaysLeft)}. Connect again to keep using it from this phone.",
        Tone.Warn,
        pairAgain = true,
    )
    isStale -> MachineNotice(null, "Catching up with $displayName. Its projects and threads may be a little behind for a moment.", Tone.Neutral)
    else -> null
}

/** A server icon for Linux and Windows machines, else a laptop. */
internal fun MachineSummary.usesServerIcon(): Boolean {
    val platform = platform?.lowercase().orEmpty()
    return "linux" in platform || "windows" in platform
}

/** One machine: status, address, versions, direct connection expiry, team rules and actions. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MachineDetailScreen(
    machine: MachineSummary?,
    engine: AppEngine,
    onBack: () -> Unit,
    onPair: (String) -> Unit,
    onMachines: () -> Unit,
    onAccount: () -> Unit,
    /** The Persi row's subtitle; null hides the row (no Persi in this build, or sample data). */
    connectSubtitle: String? = null,
    /** Opened from Device requests: "Allow a device" leads the page. */
    approvalFirst: Boolean = false,
    /** "Allow a device": above Details, or above everything with [approvalFirst]. */
    allowCard: @Composable (MachineSummary) -> Unit = {},
    /** Shown after Team rules, e.g. the machine's devices. */
    extra: @Composable (MachineSummary) -> Unit = {},
    /** Unpairs the machine; the app also forgets its unsent drafts. */
    onRemove: (String) -> Unit = engine::removeMachine,
) {
    val scope = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var changing by remember { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf(false) }
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = { com.specwithcode.android.ui.home.LeadingWithSidebar { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } } },
                title = { Text(machine?.displayName ?: "Machine") },
            )
        },
    ) { padding ->
        if (machine == null) {
            EmptyState("Machine removed", "This phone is no longer connected to it.", Modifier.padding(padding))
            return@Scaffold
        }
        fun setEnabled(enabled: Boolean) {
            changing = true
            scope.launch {
                try {
                    engine.setConnectionEnabled(enabled, machine.id)
                } catch (e: Exception) {
                    error = e.readable()
                } finally {
                    changing = false
                }
            }
        }
        Column(
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(WeaveSpacing.gutter).testTag("machine.detail"),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
        ) {
            if (approvalFirst) allowCard(machine)
            Hero(machine)
            error?.let { Banner(it, Tone.Fail, actionLabel = "Dismiss", onAction = { error = null }) }
            GroupedCard {
                if (connectSubtitle != null) {
                    DetailRow("Persi", subtitle = connectSubtitle, icon = Icons.Filled.AccountCircle, showsChevron = true, tag = "machine.connect", onClick = onAccount)
                    RowDivider()
                }
                if (machine.isDisconnected) {
                    DetailRow("Reconnect", icon = Icons.Filled.Refresh, enabled = !changing, tag = "machine.reconnect") { setEnabled(true) }
                } else {
                    DetailRow("Reconnect", icon = Icons.Filled.Refresh, tag = "machine.reconnect") { engine.reconnect(machine.id) }
                    RowDivider()
                    DetailRow(
                        "Disconnect", subtitle = "Pause on this phone. Keep the connection and drafts.", icon = Icons.Filled.PauseCircle,
                        enabled = !changing, tag = "machine.disconnect",
                    ) { setEnabled(false) }
                }
                RowDivider()
                DetailRow(
                    if (machine.hasDirectPairing) "Connect again" else "Connect with a QR code or link",
                    subtitle = "Works without an account, on the same Wi-Fi or over Tailscale", icon = Icons.Filled.QrCode, showsChevron = true, tag = "machine.pairAgain",
                ) { onPair(machine.id) }
                RowDivider()
                DetailRow("Choose another machine", icon = Icons.Filled.Laptop, showsChevron = true, tag = "machine.choose", onClick = onMachines)
            }
            machine.notice()?.let { notice ->
                Banner(
                    notice.message, notice.tone, Modifier.testTag("machine.notice"), title = notice.title,
                    actionLabel = if (notice.pairAgain) "Connect again" else null,
                    onAction = if (notice.pairAgain) ({ onPair(machine.id) }) else null,
                )
            }
            if (!approvalFirst) allowCard(machine)
            GroupedCard(title = "Details") {
                DetailRow("Status", trailing = {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                        StatusDot(machine.displayTone())
                        Text(machine.statusText(), style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
                    }
                })
                machine.address?.let { RowDivider(); DetailRow("Address", subtitle = it) }
                machine.platform?.let { RowDivider(); DetailRow("Platform", trailingText = it) }
                machine.serverVersion?.let { RowDivider(); DetailRow("Server version", trailingText = it) }
                if (machine.viaConnect) {
                    RowDivider()
                    DetailRow("Preferred connection", trailingText = "Persi")
                }
                if (machine.hasDirectPairing) {
                    RowDivider()
                    DetailRow("Direct connection expires", trailingText = expiryText(machine.tokenDaysLeft).replaceFirstChar { it.uppercase() })
                }
            }
            TeamRulesCard(machine.teamRules)
            extra(machine)
            if (!machine.viaConnect) {
                GroupedCard {
                    DetailRow("Remove machine", icon = Icons.Filled.Delete, destructive = true, tag = "machine.remove") { confirmRemove = true }
                }
            }
        }
    }
    if (confirmRemove && machine != null) {
        AlertDialog(
            onDismissRequest = { confirmRemove = false },
            title = { Text("Remove ${machine.displayName}?") },
            text = { Text("This phone forgets the machine and how to reach it. Persi keeps running on it, and you can connect again later.") },
            confirmButton = {
                TextButton(onClick = { confirmRemove = false; onRemove(machine.id); onBack() }, modifier = Modifier.testTag("machine.remove.confirm")) {
                    Text("Remove machine", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { confirmRemove = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Hero(machine: MachineSummary) {
    Row(
        Modifier.fillMaxWidth().padding(top = WeaveSpacing.s4).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
    ) {
        Box(
            Modifier.size(64.dp).clip(RoundedCornerShape(WeaveRadius.lg)).background(Weave.colors.panel).clearAndSetSemantics {},
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                if (machine.usesServerIcon()) Icons.Filled.Dns else Icons.Filled.Laptop,
                contentDescription = null,
                tint = machine.displayTone().dotColor(),
                modifier = Modifier.size(30.dp),
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                MachineSwatch(machine.color)
                Text(machine.displayName, style = MaterialTheme.typography.headlineSmall, color = Weave.colors.ink)
            }
            if (machine.displayName != machine.label) Text(machine.label, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
            Text(machine.statusText(), style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
        }
    }
}
