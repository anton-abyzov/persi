package com.specwithcode.android.ui.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppState
import com.specwithcode.sync.PersonalContinuationPreview
import com.specwithcode.sync.PersonalConversationDraft
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.launch
import kotlin.coroutines.cancellation.CancellationException

/** The rules of the iPhone `PersonalContinuationSheet`, kept apart from Compose so they can be tested. */
internal object PersonalContinuationRules {
    const val MENU_TITLE = "Continue on another machine…"
    const val TITLE = "Continue on another machine"
    const val INTRO = "Continue in a new topic. Both conversations stay available. Nothing sends until you tap Send."

    /** Why the conversation cannot be copied now: its machine is away, it is not live, or something is still running. */
    fun unavailable(ui: ChatUi, source: String): String? {
        val chat = ui.chat
        return when {
            !chat.machineOnline -> "Reconnect $source to copy this conversation."
            chat.sendBlockedReason != null -> chat.sendBlockedReason
            !chat.isLoaded || chat.isStale -> "Wait for this conversation to reconnect and try again."
            chat.isRunning || chat.queuedCount > 0 -> "Wait for the current reply and queued messages to finish."
            ui.preparingPhotos > 0 -> "Wait for your photos to finish preparing."
            else -> null
        }
    }

    /** The same words and the same photos, by id and content. */
    fun sameDraft(a: PersonalConversationDraft, b: PersonalConversationDraft): Boolean =
        a.text == b.text && a.photos.size == b.photos.size && a.photos.zip(b.photos).all { (x, y) -> x.id == y.id && x.data.contentEquals(y.data) }
}

/**
 * Continues a Persi conversation in a new topic on another linked machine. Both chats stay; the
 * draft follows only when nothing changed. Port of the iPhone `PersonalContinuationSheet`.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PersonalContinuationSheet(
    viewModel: ChatViewModel,
    ui: ChatUi,
    state: AppState,
    onContinue: (ThreadRef, String?) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var selection by remember { mutableStateOf<Triple<ProjectMember, PersonalContinuationPreview, PersonalConversationDraft>?>(null) }
    var progress by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != SheetValue.Hidden || progress == null })
    val source = state.machine(viewModel.target.environmentId)?.displayName ?: ui.chat.machineLabel
    val unavailable = viewModel.personalUnavailable(source)
    fun run(message: String, action: suspend () -> Unit) {
        if (progress != null) return
        problem = null
        progress = message
        scope.launch {
            try {
                action()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                selection = null
                problem = error.readable()
            } finally {
                progress = null
            }
        }
    }
    ModalBottomSheet(onDismissRequest = { if (progress == null) onDismiss() }, sheetState = sheet, containerColor = Weave.colors.canvas, modifier = Modifier.testTag("personal.sheet")) {
        Column(
            Modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = WeaveSpacing.gutter),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onDismiss, enabled = progress == null, modifier = Modifier.testTag("personal.cancel")) { Text("Cancel") }
                Text(PersonalContinuationRules.TITLE, style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, modifier = Modifier.weight(1f).padding(horizontal = WeaveSpacing.s2))
            }
            Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s1), modifier = Modifier.padding(horizontal = WeaveSpacing.s2)) {
                Text("Original stays on $source", style = MaterialTheme.typography.titleSmall, color = Weave.colors.ink)
                Text(PersonalContinuationRules.INTRO, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
            }
            val chosen = selection
            when {
                unavailable != null -> GroupedCard {
                    Row(Modifier.padding(WeaveSpacing.s4), horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3)) {
                        Icon(Icons.Outlined.Info, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(20.dp))
                        Text(unavailable, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.ink, modifier = Modifier.testTag("personal.unavailable"))
                    }
                }
                chosen != null -> Confirmation(chosen.first, chosen.second, chosen.third, source, enabled = progress == null, onConfirm = {
                    run("Copying to ${chosen.first.machineLabel}…") {
                        val (next, toast) = viewModel.continuePersonal(chosen.first, chosen.second, chosen.third, source)
                        onDismiss()
                        onContinue(next, toast)
                    }
                }, onBack = { selection = null })
                else -> Destinations(viewModel.personalDestinations(), state, enabled = progress == null) { peer ->
                    run("Checking ${peer.machineLabel}…") {
                        val draft = viewModel.personalDraft()
                        val preview = viewModel.previewPersonal(peer.ref)
                        selection = Triple(peer, preview, draft)
                    }
                }
            }
            progress?.let { message ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3), modifier = Modifier.padding(horizontal = WeaveSpacing.s2)) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = Weave.colors.muted)
                    Text(message, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
                }
            }
            problem?.let { text ->
                GroupedCard(title = "Couldn’t continue") {
                    Column(Modifier.padding(WeaveSpacing.s4), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                        Text(text, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.ink, modifier = Modifier.testTag("personal.problem"))
                        Text(
                            "Check that both machines are online, updated and signed in as the owner. Choose the same machine to retry.",
                            style = MaterialTheme.typography.bodySmall,
                            color = Weave.colors.muted,
                        )
                    }
                }
            }
            Spacer(Modifier.height(WeaveSpacing.s4))
        }
    }
}

@Composable
private fun Destinations(peers: List<ProjectMember>, state: AppState, enabled: Boolean, onChoose: (ProjectMember) -> Unit) {
    GroupedCard(title = "Choose a machine") {
        if (peers.isEmpty()) {
            Text(
                "Turn on Persi on another machine in Settings › Persi, then reopen this conversation.",
                style = MaterialTheme.typography.bodyMedium,
                color = Weave.colors.ink,
                modifier = Modifier.padding(WeaveSpacing.s4),
            )
        }
        peers.forEachIndexed { index, peer ->
            if (index > 0) RowDivider()
            val online = peer.machineOnline && state.machine(peer.ref.environmentId)?.status?.isOnline == true
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = WeaveSize.minTap)
                    .clickable(enabled = online && enabled, role = Role.Button) { onChoose(peer) }
                    .semantics(mergeDescendants = true) { contentDescription = if (online) "Check ${peer.machineLabel}" else "${peer.machineLabel} is offline" }
                    .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                    .testTag("personal.machine.${peer.ref.environmentId}"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
            ) {
                StatusDot(if (online) Tone.Pass else Tone.Neutral)
                Column(Modifier.weight(1f)) {
                    Text(peer.machineLabel, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink)
                    if (!online) Text("Reconnect ${peer.machineLabel} to continue there.", style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                }
                if (online) {
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = Weave.colors.muted)
                } else {
                    Text("Offline", style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
                }
            }
        }
    }
}

@Composable
private fun Confirmation(
    peer: ProjectMember,
    preview: PersonalContinuationPreview,
    draft: PersonalConversationDraft,
    source: String,
    enabled: Boolean,
    onConfirm: () -> Unit,
    onBack: () -> Unit,
) {
    val name = peer.machineLabel
    GroupedCard(title = "New topic on $name") {
        CountRow("Messages", preview.messageCount)
        RowDivider()
        CountRow("Sent attachments", preview.attachmentCount)
        if (preview.skippedCount > 0) {
            RowDivider()
            CountRow("Items staying on $source", preview.skippedCount)
        }
        Column(Modifier.padding(WeaveSpacing.s4), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
            if (!draft.isEmpty) Text("Your draft and any photos will be editable here and in the new topic.", style = MaterialTheme.typography.bodyMedium, color = Weave.colors.ink)
            Text("Replies may contain private information.", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = Weave.colors.ink)
            Text(
                "The next reply uses the model, connected accounts and permissions on $name. Local files, tool activity and pending requests stay on $source.",
                style = MaterialTheme.typography.bodyMedium,
                color = Weave.colors.muted,
            )
        }
    }
    GroupedCard {
        TextButton(onClick = onConfirm, enabled = enabled, modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).testTag("personal.confirm")) {
            Text("Continue on $name", modifier = Modifier.fillMaxWidth())
        }
        RowDivider()
        TextButton(onClick = onBack, enabled = enabled, modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap)) {
            Text("Choose another machine", modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun CountRow(title: String, count: Int) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f))
        Text(count.toString(), style = MaterialTheme.typography.bodyLarge, color = Weave.colors.muted)
    }
}
