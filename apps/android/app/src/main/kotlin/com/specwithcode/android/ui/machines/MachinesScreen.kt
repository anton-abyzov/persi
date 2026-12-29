package com.specwithcode.android.ui.machines

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.EmptyState
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.statusLabel
import java.time.Instant

/** The line under a machine's name: platform, version and how long its direct connection lasts. */
internal fun MachineSummary.detailLine(): String = buildList {
    platform?.let(::add)
    serverVersion?.let { add("v$it") }
    if (viaConnect || connectedViaConnect) add("Persi")
    when {
        viaConnect -> Unit
        tokenDaysLeft != null && tokenDaysLeft!! <= 0 -> add("Direct connection expired")
        tokenDaysLeft == 1 -> add("Direct connection ends within a day")
        tokenDaysLeft != null -> add("Direct connection ends in $tokenDaysLeft days")
    }
}.joinToString(" · ")

/** The status a person reads for a machine: the iPhone's `statusLabel`. */
internal fun MachineSummary.statusText(now: Instant = Instant.now()): String = statusLabel(now)

/** "Online · macOS · arm64": a Machines row's subtitle. */
internal fun MachineSummary.listSubtitle(now: Instant = Instant.now()): String = listOfNotNull(statusLabel(now), platform).joinToString(" · ")

/** The empty Machines screen's message and action, by whether Persi is set up and signed in. */
internal data class MachinesEmptyCopy(val message: String, val action: String)

internal fun machinesEmptyCopy(connectConfigured: Boolean, signedIn: Boolean): MachinesEmptyCopy = when {
    !connectConfigured -> MachinesEmptyCopy("Open Persi on your computer, then connect to it here with its QR code or connection link.", "Connect a computer")
    !signedIn -> MachinesEmptyCopy(
        "Sign in to Persi in Settings with the same account as on your computer, and it appears here. Or connect with its QR code or connection link.",
        "Connect with a QR code or link",
    )
    else -> MachinesEmptyCopy(
        "Turn on Persi remote access on your computer with this account, and it appears here. Or connect with its QR code or connection link.",
        "Connect with a QR code or link",
    )
}

/** Every connected machine, plus adding one. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MachinesScreen(
    machines: List<MachineSummary>,
    onBack: () -> Unit,
    onPair: (MachineSummary?) -> Unit,
    onOpen: (MachineSummary) -> Unit = {},
    /** Set when Persi is available: opens "Add a computer or phone". */
    onAddDevice: (() -> Unit)? = null,
    signedIn: Boolean = false,
) {
    val connectConfigured = onAddDevice != null
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = { com.specwithcode.android.ui.home.LeadingWithSidebar { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } } },
                title = { Text("Machines") },
            )
        },
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().padding(padding).testTag("machines.list"),
            contentPadding = PaddingValues(WeaveSpacing.gutter),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
        ) {
            if (machines.isEmpty()) {
                item("empty") {
                    val copy = machinesEmptyCopy(connectConfigured, signedIn)
                    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                        EmptyState("No machines yet", copy.message)
                        Button(
                            onClick = { onPair(null) },
                            modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("machines.pair"),
                            shape = RoundedCornerShape(WeaveRadius.lg),
                        ) { Text(copy.action) }
                    }
                }
            } else {
                item("machines") {
                    GroupedCard {
                        val now = Instant.now()
                        machines.forEach { machine ->
                            MachineListRow(machine, machine.listSubtitle(now), "machine.open.${machine.id}") { onOpen(machine) }
                            HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = 56.dp))
                        }
                        AddMachineRow(
                            addMachineTitle(hasMachines = true),
                            Icons.Filled.Add,
                            if (connectConfigured) "machines.addDevice" else "machines.pair",
                        ) { onAddDevice?.invoke() ?: onPair(null) }
                    }
                }
            }
        }
    }
}
