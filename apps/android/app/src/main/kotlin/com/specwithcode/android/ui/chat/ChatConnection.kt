package com.specwithcode.android.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.ChatState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.LinkedProjectResolver
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.canRetryConnection
import com.specwithcode.sync.recoveryMessage
import com.specwithcode.sync.recoveryTitle
import java.time.Instant

/** What a connection notice's button does. */
sealed interface ConnectionAction {
    val title: String

    data object Reconnect : ConnectionAction {
        override val title: String get() = "Reconnect"
    }

    data object ConnectionOptions : ConnectionAction {
        override val title: String get() = "Connection options"
    }

    /** Persi's settings, to sign in again or reach a machine through the account. */
    data object Persi : ConnectionAction {
        override val title: String get() = "Persi"
    }

    data object Machines : ConnectionAction {
        override val title: String get() = "Machines"
    }

    /** Opens another machine's copy of this project, whose coordinator is reachable. */
    data class ContinueOn(val member: ProjectMember) : ConnectionAction {
        override val title: String get() = continueOnTitle(member.machineLabel)
    }
}

/** "Continue on M4's coordinator". */
internal fun continueOnTitle(machine: String): String = "Continue on $machine's coordinator"

/**
 * The notice above the composer about this chat's machine. [coveredMachine] is set when the
 * notice already says the coordinator's machine is unreachable, so the linked banner need not.
 */
data class ConnectionNotice(
    val message: String,
    val kind: ChatBannerKind,
    val action: ConnectionAction? = null,
    val coveredMachine: String? = null,
)

/** What the transcript shows while its machine is down and nothing has loaded. */
sealed interface OfflineTranscript {
    /** The machine waits for its owner to allow this phone: its code, and the others waiting. */
    data class Approval(val machine: MachineSummary, val code: String, val others: List<MachineSummary>, val continueOn: ProjectMember?) : OfflineTranscript

    data class Placeholder(val title: String, val message: String, val action: ConnectionAction?, val connectionOptions: Boolean) : OfflineTranscript
}

/** Approval wording for a machine waiting to allow this phone. Ported from the iPhone `MachineRecovery`. */
internal object ApprovalWording {
    const val OTHERS_HEADER = "Also waiting for this phone. Type each code on its own machine; each connects on its own."

    fun title(machine: MachineSummary): String = "Allow this phone on ${machine.displayName}"

    fun instruction(machine: MachineSummary): String = "Open Persi on ${machine.displayName} and type this code:"

    fun progress(machine: MachineSummary): String = "Connects on its own once ${machine.displayName} allows it."

    fun banner(machine: MachineSummary, code: String): String = "Waiting for approval. Type $code on ${machine.displayName}."
}

/**
 * The connection rules of the iPhone `ChatView`: the notice above the composer and the offline
 * transcript. Kept apart from Compose so they can be tested.
 */
internal object ChatConnection {
    /** The machine's name in a sentence; "This machine" when it has none. */
    fun machineLabel(chat: ChatState): String = chat.machineLabel.ifEmpty { "This machine" }

    /** "<name> is not answering. It may be asleep or its lid may be closed. Last seen 2:05 PM." */
    fun asleep(name: String, lastSeen: Instant?, now: Instant = Instant.now()): String {
        val message = "$name is not answering. It may be asleep or its lid may be closed."
        return if (lastSeen == null) message else "$message Last seen ${LinkedProjectResolver.seenTime(lastSeen, now)}."
    }

    private val MachineStatus.isConnecting: Boolean get() = this == MachineStatus.Connecting || this == MachineStatus.Reconnecting

    /** This chat's machine while it waits for its owner to allow this phone. */
    fun approvalMachine(machine: MachineSummary?): MachineSummary? =
        machine?.takeIf { it.deviceApprovalCode != null && !it.isDisconnected && !it.status.isOnline }

    /** The machine is down and nothing has loaded: a spinner would spin until it comes back, so say so instead. */
    fun showsOfflineTranscript(chat: ChatState, machine: MachineSummary?): Boolean {
        if (chat.isLoaded || chat.rows.isNotEmpty()) return false
        if (machine != null) return !machine.status.isOnline && !machine.status.isConnecting
        return !chat.machineOnline
    }

    /**
     * The notice above the composer. Nothing while the machine is still on its first attempt or
     * while the transcript itself explains the outage. A coordinator or Persi says its machine
     * may be asleep; a thread says it shows saved messages, unless the composer already says why
     * sending is blocked. With another machine's coordinator reachable, the way to keep working wins.
     */
    fun notice(
        target: ChatTarget,
        chat: ChatState,
        machine: MachineSummary?,
        reachable: ProjectMember?,
        standInLine: String?,
        now: Instant = Instant.now(),
    ): ConnectionNotice? {
        val label = machineLabel(chat)
        val machineId = target.environmentId
        if (chat.machineSettling) return null
        if (!chat.machineOnline) {
            if (showsOfflineTranscript(chat, machine)) return null
            val waiting = approvalMachine(machine)
            val code = waiting?.deviceApprovalCode
            if (waiting != null && code != null) {
                if (reachable != null) {
                    return ConnectionNotice(
                        "${ApprovalWording.banner(waiting, code)} ${reachable.machineLabel}'s coordinator is available.",
                        ChatBannerKind.Info,
                        ConnectionAction.ContinueOn(reachable),
                    )
                }
                return ConnectionNotice(ApprovalWording.banner(waiting, code), ChatBannerKind.Info, ConnectionAction.ConnectionOptions)
            }
            if (machine != null && (machine.isDisconnected || !machine.canRetryConnection)) {
                return ConnectionNotice(machine.recoveryTitle, ChatBannerKind.Info, ConnectionAction.ConnectionOptions)
            }
            val message = when {
                target !is ChatTarget.Thread -> asleep(label, chat.machineLastSeenAt, now)
                chat.rows.isEmpty() -> "$label is offline."
                chat.sendBlockedReason == null -> "$label is offline. Showing saved messages."
                else -> "Showing saved messages."
            }
            if (reachable != null) return ConnectionNotice(message, ChatBannerKind.Warn, ConnectionAction.ContinueOn(reachable), coveredMachine = machineId)
            return ConnectionNotice(message, ChatBannerKind.Warn, ConnectionAction.Reconnect)
        }
        if (chat.isStale) return ConnectionNotice("Showing saved messages. Live updates resume when $label reconnects.", ChatBannerKind.Info)
        return standInLine?.let { ConnectionNotice(it, ChatBannerKind.Info) }
    }

    /**
     * The offline transcript: the approval wait, another machine's coordinator, or what is wrong
     * with the machine and the way back. [connect] is whether Persi accounts are set up here.
     */
    fun offlineTranscript(
        target: ChatTarget,
        chat: ChatState,
        machine: MachineSummary?,
        waitingMachines: List<MachineSummary>,
        reachable: ProjectMember?,
        connect: Boolean,
        now: Instant = Instant.now(),
    ): OfflineTranscript {
        machine ?: return OfflineTranscript.Placeholder("Machine unavailable", "Choose a machine or connect again.", ConnectionAction.Machines, connectionOptions = false)
        val code = machine.deviceApprovalCode
        if (code != null && !machine.isDisconnected) {
            return OfflineTranscript.Approval(machine, code, waitingMachines.filter { it.id != machine.id && it.deviceApprovalCode != null }, reachable)
        }
        val asleep = asleep(machineLabel(chat), chat.machineLastSeenAt, now)
        if (reachable != null && machine.canRetryConnection) {
            return OfflineTranscript.Placeholder("Machine unavailable", asleep, ConnectionAction.ContinueOn(reachable), connectionOptions = true)
        }
        val coordinator = target !is ChatTarget.Thread
        val usesAsleep = coordinator && machine.canRetryConnection && !machine.needsSignIn && machine.teamRulesRefusal == null && !machine.isRefusingSignIns
        val persi = connect && (!machine.viaConnect || machine.needsSignIn)
        val action = when {
            persi -> ConnectionAction.Persi
            machine.canRetryConnection -> ConnectionAction.Reconnect
            else -> null
        }
        return OfflineTranscript.Placeholder(machine.recoveryTitle, if (usesAsleep) asleep else machine.recoveryMessage, action, connectionOptions = true)
    }
}

/** The transcript while its machine is down: a title, what happened, and the way to keep working. */
@Composable
internal fun OfflineTranscriptView(
    state: OfflineTranscript,
    thisPhoneLine: String?,
    onAction: (ConnectionAction) -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = WeaveSpacing.s6)
            .padding(top = WeaveSpacing.s8 * 3)
            .testTag(if (state is OfflineTranscript.Approval) "chat.approval-wait" else "chat.offline"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
    ) {
        when (state) {
            is OfflineTranscript.Approval -> {
                PlaceholderTitle(ApprovalWording.title(state.machine))
                Text(ApprovalWording.instruction(state.machine), style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, textAlign = TextAlign.Center)
                Text(state.code, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.headlineMedium, color = Weave.colors.ink, modifier = Modifier.testTag("chat.approval-code"))
                if (state.others.isNotEmpty()) {
                    Text(ApprovalWording.OTHERS_HEADER, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, textAlign = TextAlign.Center)
                    for (other in state.others) {
                        Row(horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3)) {
                            Text(other.displayName, style = MaterialTheme.typography.bodySmall, color = Weave.colors.ink)
                            Text(other.deviceApprovalCode.orEmpty(), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = Weave.colors.ink)
                        }
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                    CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = Weave.colors.muted)
                    Text(ApprovalWording.progress(state.machine), style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, textAlign = TextAlign.Center)
                }
                thisPhoneLine?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.testTag("chat.approval-this-phone")) }
                state.continueOn?.let { member -> SecondaryButton(continueOnTitle(member.machineLabel), "chat.continue-coordinator") { onAction(ConnectionAction.ContinueOn(member)) } }
                SecondaryButton("Connection options", "chat.connection-options-body") { onAction(ConnectionAction.ConnectionOptions) }
            }
            is OfflineTranscript.Placeholder -> {
                PlaceholderTitle(state.title)
                Text(state.message, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, textAlign = TextAlign.Center, modifier = Modifier.widthIn(max = 420.dp))
                state.action?.let { action ->
                    val tag = if (action is ConnectionAction.ContinueOn) "chat.continue-coordinator" else "chat.offline.action"
                    SecondaryButton(action.title, tag) { onAction(action) }
                }
                if (state.connectionOptions) SecondaryButton("Connection options", "chat.connection-options-body") { onAction(ConnectionAction.ConnectionOptions) }
            }
        }
    }
}

@Composable
private fun PlaceholderTitle(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.titleLarge,
        color = Weave.colors.ink,
        textAlign = TextAlign.Center,
        modifier = Modifier.semantics { heading() },
    )
}

@Composable
private fun SecondaryButton(label: String, tag: String, onClick: () -> Unit) {
    OutlinedButton(onClick = onClick, modifier = Modifier.heightIn(min = WeaveSize.minTap).padding(top = WeaveSpacing.s1).testTag(tag)) { Text(label) }
}
