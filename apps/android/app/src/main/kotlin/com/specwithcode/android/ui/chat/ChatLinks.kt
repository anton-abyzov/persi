package com.specwithcode.android.ui.chat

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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ProjectRef

/** Where a chat's buttons lead outside it. A null way is not offered. */
data class ChatLinks(
    /**
     * Shows another chat in place of this one: another machine's coordinator, or Persi's seat.
     * With `carriesDraft` the unsent text and photos go along, which only "Continue on
     * <machine>'s coordinator" asks for; a choice in the coordinator sheet leaves them in place.
     */
    val replace: ((target: ChatTarget, carriesDraft: Boolean) -> Unit)? = null,
    /** A machine's page, for its connection. */
    val openMachine: ((String) -> Unit)? = null,
    val openMachines: (() -> Unit)? = null,
    /** Persi's settings, to sign in again; null where Persi accounts are not set up. */
    val openPersiSettings: (() -> Unit)? = null,
    /** A project's threads, from "N agents". */
    val openOverview: ((ProjectRef) -> Unit)? = null,
    /**
     * Carries out a coordinator choice made from the chat of a project ([ProjectRef]): the app's
     * router keeps it and navigates. Null resolves it in the chat itself and uses [replace].
     * `carriesDraft` as for [replace].
     */
    val choose: ((destination: CoordinatorDestination, from: ProjectRef, carriesDraft: Boolean) -> Unit)? = null,
    /**
     * Whether something keeps this chat on the seat it shows (a draft, photos still being
     * prepared, a send going out, a reply running), for the app's Persi seat watcher.
     */
    val holdSeat: ((reporter: Any, held: Boolean) -> Unit)? = null,
) {
    fun go(destination: CoordinatorDestinations.Go, carriesDraft: Boolean = false) {
        when (destination) {
            is CoordinatorDestinations.Go.Open -> replace?.invoke(destination.target, carriesDraft)
            is CoordinatorDestinations.Go.Machine -> openMachine?.invoke(destination.environmentId)
            // Only the app's router waits for the engine; a chat on its own stays where it is.
            is CoordinatorDestinations.Go.AwaitSeat -> Unit
        }
    }
}

/**
 * Tells the app whether this chat holds Persi's seat ([held]), while it is on screen. The app's
 * seat watcher (`RootEffects`) moves a linked Persi only when nothing holds it.
 */
@Composable
internal fun SeatHoldReport(target: ChatTarget, held: Boolean, report: ((Any, Boolean) -> Unit)?) {
    if (report == null) return
    val latest by rememberUpdatedState(report)
    // This chat on screen, told apart from the same chat open in the wide column.
    val reporter = remember { Any() }
    // Per target: a screen reused for another chat first lets go of the one it showed, through
    // the way it reported that chat by, so no hold outlives its chat.
    DisposableEffect(target) {
        val reported = latest
        onDispose { reported(reporter, false) }
    }
    LaunchedEffect(target, held) { latest(reporter, held) }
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
