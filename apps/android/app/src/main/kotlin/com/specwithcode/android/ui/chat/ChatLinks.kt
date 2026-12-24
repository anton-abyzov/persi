package com.specwithcode.android.ui.chat

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Group
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.ProjectRef

/** Where a chat's buttons lead outside it. A null way is not offered. */
data class ChatLinks(
    /** Shows another chat in place of this one, with the draft: another machine's coordinator, or Persi's seat. */
    val replace: ((ChatTarget) -> Unit)? = null,
    /** A machine's page, for its connection. */
    val openMachine: ((String) -> Unit)? = null,
    val openMachines: (() -> Unit)? = null,
    /** Persi's settings, to sign in again; null where Persi accounts are not set up. */
    val openPersiSettings: (() -> Unit)? = null,
    /** A project's threads, from "N agents". */
    val openOverview: ((ProjectRef) -> Unit)? = null,
) {
    fun go(destination: CoordinatorDestinations.Go) {
        when (destination) {
            is CoordinatorDestinations.Go.Open -> replace?.invoke(destination.target)
            is CoordinatorDestinations.Go.Machine -> openMachine?.invoke(destination.environmentId)
        }
    }
}

/**
 * Keeps a linked Persi's chat on the right machine: it stays on its seat while that machine is
 * reachable, shows the seat that answers once it is offline, and goes back to the machine
 * chosen on this phone when that one is connected again and [held] does not keep it. Runs only
 * while the screen is resumed. Port of the iPhone `AideSeatWatcher`.
 */
@Composable
internal fun PersiSeatWatcher(target: ChatTarget, state: AppState, held: Boolean, replace: ((ChatTarget) -> Unit)?) {
    if (target !is ChatTarget.Aide || replace == null) return
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val active = lifecycle.isAtLeast(Lifecycle.State.RESUMED)
    val context = LocalContext.current
    val latest by rememberUpdatedState(state)
    val onReplace by rememberUpdatedState(replace)
    LaunchedEffect(target, active, held, state.aideSeats, state.aideSeatPicks, state.isLoading) {
        if (!active) return@LaunchedEffect
        val now = latest
        val landing = PersiRouting.landing(target, null, now)
        val settle = PersiRouting.settleAideSeat(target, null, landing, now, null) { it == target.project && held }
        val root = settle.root
        if (root != null && root != target) {
            settle.toast?.let { Toast.makeText(context, it, Toast.LENGTH_SHORT).show() }
            onReplace(root)
        }
    }
}

/** "3 agents" beside the sidebar: a coordinator's working threads, or a thread's running subagents. */
@Composable
internal fun AgentsButton(count: Int, onClick: () -> Unit) {
    val colors = Weave.colors
    Box(
        Modifier
            .heightIn(min = WeaveSize.minTap)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = ChatRules.agentsSpoken(count) }
            .testTag("chat.agents"),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier.heightIn(min = 32.dp).clip(CircleShape).background(colors.panel).padding(horizontal = WeaveSpacing.s3),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1),
        ) {
            Icon(Icons.Filled.Group, contentDescription = null, tint = colors.muted, modifier = Modifier.size(16.dp))
            Text(ChatRules.agentsLabel(count), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium, color = colors.muted)
        }
    }
}
