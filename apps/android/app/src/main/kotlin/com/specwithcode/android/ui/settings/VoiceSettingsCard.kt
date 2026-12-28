package com.specwithcode.android.ui.settings

import com.specwithcode.android.ui.chat.hidesKeyboardOnDrag
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.app.voice.VoiceCardUi
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.ReportsHidden
import com.specwithcode.android.ui.components.holdsSheet
import com.specwithcode.android.ui.components.rememberOnce
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.LiveVoiceSections
import com.specwithcode.sync.ReplyVoiceEditor
import com.specwithcode.sync.ReplyVoiceEditorState
import com.specwithcode.sync.ReplyVoiceText
import com.specwithcode.sync.VoiceEngineChoice
import com.specwithcode.sync.VoiceSettings
import com.specwithcode.wire.ReplyVoiceEdit
import kotlinx.coroutines.launch

/**
 * Voice with Persi on this phone (1690 AC-08), after Dictation as on the iPhone: the engine,
 * Persi's voice, this month's GPT-Live spend, the Scribe switch and the computer's reply voice.
 * The computer's status is read again on each visit. "Talk while locked" is iPhone only.
 */
@Composable
fun VoiceSettingsCard(host: VoiceTalkHost) {
    val talk by host.ui.collectAsStateWithLifecycle()
    LaunchedEffect(host) { host.refreshVoiceStatus() }
    var editing by remember { mutableStateOf<ReplyVoiceEditor?>(null) }
    VoiceSettingsCardContent(
        ui = talk.settings,
        onEngine = host::chooseEngine,
        onVoice = host::chooseVoice,
        onScribe = host::setScribe,
        onReplyVoice = { editing = host.replyVoiceEditor() },
    )
    editing?.let { editor -> ReplyVoiceEditorSheet(editor) { editing = null } }
}

@Composable
fun VoiceSettingsCardContent(
    ui: VoiceCardUi,
    onEngine: (VoiceEngineChoice) -> Unit,
    onVoice: (String) -> Unit,
    onScribe: (Boolean) -> Unit,
    onReplyVoice: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        GroupedCard(title = "Voice", modifier = Modifier.testTag("settings.voice")) {
            MenuRow(
                title = "Engine",
                value = ui.engine.label,
                subtitle = ui.engineNote,
                enabled = ui.engineChoosable,
                description = "Voice engine, ${ui.engine.label}",
                tag = "settings.voice.engine",
            ) { close ->
                for (choice in VoiceEngineChoice.entries) {
                    DropdownMenuItem(
                        text = { Text(if (choice == ui.engine) "${choice.label} ✓" else choice.label) },
                        onClick = { close(); onEngine(choice) },
                        modifier = Modifier.testTag("settings.voice.engine.${choice.rawValue}"),
                    )
                }
            }
            Divider()
            MenuRow(
                title = "Persi's voice",
                value = ui.voiceLabel,
                enabled = ui.voiceChoosable,
                description = "Persi's voice, ${ui.voiceLabel}",
                tag = "settings.voice.liveVoice",
            ) { close -> VoiceGroups(ui.voiceGroups, ui.chosenVoiceId) { close(); onVoice(it) } }
            ui.replyMachineId?.let {
                Divider()
                ChevronRow(
                    title = ReplyVoiceText.TITLE,
                    subtitle = ui.replyMachineName,
                    enabled = ui.replyMachineOnline,
                    tag = "settings.voice.elevenLabsReplies",
                    onClick = onReplyVoice,
                )
            }
            Divider()
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp)
                    .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                    .semantics(mergeDescendants = true) {}
                    .testTag("settings.voice.spend"),
                verticalArrangement = Arrangement.Center,
            ) {
                Text("GPT-Live spend", style = MaterialTheme.typography.bodyLarge)
                Text(ui.spend, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
            }
            if (ui.scribeShown) {
                Divider()
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .toggleable(ui.scribe, role = Role.Switch, onValueChange = onScribe)
                        .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                        .testTag("settings.voice.scribe"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("Transcribe with ElevenLabs", style = MaterialTheme.typography.bodyLarge)
                        Text(ui.scribeSubtitle, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
                    }
                    Switch(checked = ui.scribe, onCheckedChange = null)
                }
            }
        }
        Text(
            VoiceSettings.CONSENT_LINE,
            style = MaterialTheme.typography.bodySmall,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4).testTag("settings.voice.footer"),
        )
    }
}

/** The live voices in their groups, with a check on the chosen one. */
@Composable
private fun VoiceGroups(groups: List<LiveVoiceSections.Group>, chosen: String?, onVoice: (String) -> Unit) {
    for (group in groups) {
        Text(
            group.title,
            style = MaterialTheme.typography.labelMedium,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s1),
        )
        for (voice in group.voices) {
            DropdownMenuItem(
                text = {
                    Column {
                        Text(voice.name)
                        voice.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
                    }
                },
                trailingIcon = if (voice.id == chosen) ({ Icon(Icons.Filled.Check, contentDescription = "Chosen") }) else null,
                onClick = { onVoice(voice.id) },
                modifier = Modifier.testTag("settings.voice.liveVoice.${voice.id}"),
            )
        }
    }
}

@Composable
private fun MenuRow(
    title: String,
    value: String,
    enabled: Boolean,
    description: String,
    tag: String,
    subtitle: String? = null,
    items: @Composable (close: () -> Unit) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = WeaveSize.minTap)
                .clickable(enabled = enabled, role = Role.Button) { open = true }
                .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                .semantics(mergeDescendants = true) { contentDescription = description }
                .testTag(tag),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.bodyLarge)
                subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
            }
            Text(value, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, maxLines = 1)
            Icon(Icons.Filled.ArrowDropDown, contentDescription = null, tint = if (enabled) Weave.colors.muted else Weave.colors.line)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) { items { open = false } }
    }
}

@Composable
private fun ChevronRow(title: String, subtitle: String, enabled: Boolean, tag: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = if (enabled) Weave.colors.ink else Weave.colors.muted)
            if (subtitle.isNotEmpty()) Text(subtitle, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = Weave.colors.control)
    }
}

@Composable
private fun Divider() = HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))

/**
 * "ElevenLabs voice for replies" on the voice computer: the reply voice, the account voice and
 * the API key. Each edit saves only its own field. A typed key is cleared when the app goes to
 * the background or the sheet closes, and is never kept on this phone.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReplyVoiceEditorSheet(editor: ReplyVoiceEditor, onDismiss: () -> Unit) {
    var state by remember(editor) { mutableStateOf(editor.state) }
    var key by remember(editor) { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    DisposableEffect(editor) {
        editor.onChange = { state = it }
        onDispose {
            editor.onChange = {}
            key = ""
        }
    }
    LaunchedEffect(editor) { editor.load() }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) key = "" }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    fun submit(edit: ReplyVoiceEdit) = scope.launch { editor.submit(edit) }
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val close = rememberOnce(sheet, onDismiss)
    val held = remember { mutableStateOf(false) }
    ReportsHidden(sheet, held, onHidden = close)
    ModalBottomSheet(onDismissRequest = close, sheetState = sheet, containerColor = Weave.colors.canvas, modifier = Modifier.testTag("replyVoice.sheet")) {
        Column(
            Modifier
                .fillMaxWidth()
                .holdsSheet(held)
                .hidesKeyboardOnDrag()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = WeaveSpacing.gutter)
                .padding(bottom = WeaveSpacing.s8),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(ReplyVoiceText.TITLE, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = close, modifier = Modifier.testTag("replyVoice.done")) { Text("Done") }
            }
            val saved = state.saved
            if (saved != null) {
                ReplyVoiceChoices(editor, state, enabled = !state.busy, onEdit = ::submit)
                GroupedCard(title = ReplyVoiceText.KEY_SECTION) {
                    Column(Modifier.padding(WeaveSpacing.s4), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                        if (saved.hasKey) {
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.testTag("replyVoice.saved")) {
                                Icon(Icons.Filled.Check, contentDescription = null, tint = Weave.colors.pass)
                                Text(ReplyVoiceEditor.SAVED, modifier = Modifier.padding(start = WeaveSpacing.s2))
                            }
                        }
                        OutlinedTextField(
                            value = key,
                            onValueChange = { key = it },
                            label = { Text(if (saved.hasKey) ReplyVoiceEditor.REPLACEMENT_KEY else ReplyVoiceEditor.API_KEY) },
                            singleLine = true,
                            enabled = !state.busy,
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                            modifier = Modifier.fillMaxWidth().testTag("replyVoice.key"),
                        )
                        TextButton(
                            onClick = {
                                val value = key.trim()
                                key = ""
                                submit(ReplyVoiceEdit.Key(value))
                            },
                            enabled = !state.busy && key.isNotBlank(),
                            modifier = Modifier.testTag("replyVoice.saveKey"),
                        ) { Text(if (saved.hasKey) ReplyVoiceEditor.REPLACE_KEY else ReplyVoiceEditor.ADD_KEY) }
                        if (saved.hasKey) {
                            TextButton(
                                onClick = { key = ""; submit(ReplyVoiceEdit.Key("")) },
                                enabled = !state.busy,
                                modifier = Modifier.testTag("replyVoice.removeKey"),
                            ) { Text(ReplyVoiceEditor.REMOVE_KEY, color = Weave.colors.fail) }
                        }
                    }
                }
            } else if (state.error == null) {
                Box(Modifier.fillMaxWidth().padding(WeaveSpacing.s6), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            }
            state.error?.let { error ->
                Text(error, color = Weave.colors.fail, modifier = Modifier.testTag("replyVoice.error"))
                TextButton(onClick = { scope.launch { editor.load() } }, modifier = Modifier.testTag("replyVoice.reload")) { Text(ReplyVoiceEditor.RELOAD) }
            }
        }
    }
}

/** The machine's section: "Reply voice", and the account voice once a key is saved. */
@Composable
private fun ReplyVoiceChoices(editor: ReplyVoiceEditor, state: ReplyVoiceEditorState, enabled: Boolean, onEdit: (ReplyVoiceEdit) -> Unit) {
    val saved = state.saved ?: return
    // Headed by the computer's name, as the iPhone's section is.
    GroupedCard(title = editor.machineName.ifEmpty { null }) {
        Text(
            ReplyVoiceText.REPLY_VOICE,
            style = MaterialTheme.typography.labelMedium,
            color = Weave.colors.muted,
            modifier = Modifier.padding(start = WeaveSpacing.s4, top = WeaveSpacing.s3, end = WeaveSpacing.s4),
        )
        Column(Modifier.selectableGroup()) {
            ReplyVoiceEditor.providers.forEachIndexed { index, (value, label) ->
                if (index > 0) Divider()
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = WeaveSize.minTap)
                        .selectable(saved.provider == value, enabled = enabled, role = Role.RadioButton) { if (saved.provider != value) onEdit(ReplyVoiceEdit.Provider(value)) }
                        .padding(horizontal = WeaveSpacing.s4)
                        .testTag("replyVoice.provider.$value"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                    RadioButton(selected = saved.provider == value, onClick = null)
                }
            }
            if (saved.hasKey) {
                Divider()
                MenuRow(
                    title = ReplyVoiceText.ELEVENLABS_VOICE,
                    value = state.voiceLabel,
                    enabled = enabled,
                    description = "${ReplyVoiceText.ELEVENLABS_VOICE}, ${state.voiceLabel}",
                    tag = "replyVoice.voice",
                ) { close ->
                    for (option in state.voiceOptions) {
                        DropdownMenuItem(
                            text = {
                                Column {
                                    Text(option.label)
                                    option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
                                }
                            },
                            trailingIcon = if (option.id == saved.elevenLabsVoiceId) ({ Icon(Icons.Filled.Check, contentDescription = "Chosen") }) else null,
                            onClick = { close(); if (option.id != saved.elevenLabsVoiceId) onEdit(ReplyVoiceEdit.Voice(option.id)) },
                            modifier = Modifier.testTag("replyVoice.voice.${option.id.ifEmpty { "default" }}"),
                        )
                    }
                }
            }
        }
    }
}
