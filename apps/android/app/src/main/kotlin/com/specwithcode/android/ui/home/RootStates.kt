package com.specwithcode.android.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.allMachinesLoaded
import com.specwithcode.sync.canRetryConnection
import com.specwithcode.sync.recoveryTitle

/**
 * What the main screen shows when there is no chat to land on, as the iPhone's `RootContent`:
 * nothing special while Persi or a project is there to open, the loading screen while machines
 * connect, the offline screen while one that may hold Persi or a project is away, and the
 * set-up offer once every machine has answered.
 */
enum class RootEmpty {
    /** Something to open, or no machines and nothing loading (pairing and the empty state cover it). */
    None,
    Loading,
    Offline,
    SetUp,
    ;

    companion object {
        fun of(state: AppState): RootEmpty {
            if (state.machines.isEmpty()) return if (state.isLoading) Loading else None
            val aide = state.aide
            if (aide != null && !aide.archived) return None
            if (state.projects.any { !it.archived && !it.isAutomated }) return None
            // A machine still on its first attempt is connecting, not offline.
            if (state.isLoading || state.machines.any { it.isSettling }) return Loading
            // An offline machine may hold Persi and the projects.
            if (!state.allMachinesLoaded) return Offline
            return SetUp
        }

        /** The offline screen's title: the one machine's own words, else how many are away. */
        fun offlineTitle(machines: List<MachineSummary>): String {
            val offline = machines.filter { !it.status.isOnline }
            if (offline.size == 1) return offline[0].recoveryTitle
            return if (offline.size == machines.size) "Your machines are offline" else "Some machines are offline"
        }

        fun offlineMessage(machines: List<MachineSummary>): String =
            "Persi and your projects appear when ${if (machines.count { !it.status.isOnline } == 1) "it reconnects" else "they reconnect"}."

        /** Persi goes on the machine with the lowest environment id, the same one every client picks. */
        fun setUpMessage(machines: List<MachineSummary>): String =
            "Persi is your personal assistant. It answers questions and starts work in your projects on ${machines.minByOrNull { it.id }?.displayName ?: "your machine"}."
    }
}

/** "Connecting to your machines", with the ways out. [onPersi] is the account, shown only with Persi set up. */
@Composable
internal fun RootLoading(onPersi: (() -> Unit)?, onMachines: () -> Unit, onSettings: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(top = WeaveSpacing.s8 * 2).semantics(mergeDescendants = true) {}.testTag("root.loading"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
    ) {
        CircularProgressIndicator()
        Text("Connecting to your machines", style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
        onPersi?.let { OutlinedButton(onClick = it, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Persi") } }
        OutlinedButton(onClick = onMachines, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Machines") }
        TextButton(onClick = onSettings, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Settings") }
    }
}

/** Machines are paired, none shows Persi or a project, and at least one is offline. */
@Composable
internal fun RootOffline(machines: List<MachineSummary>, onPersi: (() -> Unit)?, onReconnect: () -> Unit, onMachines: () -> Unit) {
    val canRetry = machines.any { !it.status.isOnline && it.canRetryConnection }
    Column(
        Modifier.fillMaxWidth().padding(top = WeaveSpacing.s8 * 2, start = WeaveSpacing.s4, end = WeaveSpacing.s4).testTag("root.offline"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
    ) {
        Text(RootEmpty.offlineTitle(machines), style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, textAlign = TextAlign.Center)
        Text(RootEmpty.offlineMessage(machines), style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, textAlign = TextAlign.Center)
        if (onPersi != null) {
            OutlinedButton(onClick = onPersi, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Persi") }
            if (canRetry) OutlinedButton(onClick = onReconnect, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Reconnect") }
        } else if (canRetry) {
            OutlinedButton(onClick = onReconnect, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("root.reconnect")) { Text("Reconnect") }
        }
        TextButton(onClick = onMachines, modifier = Modifier.heightIn(min = WeaveSize.minTap)) { Text("Machines") }
    }
}
