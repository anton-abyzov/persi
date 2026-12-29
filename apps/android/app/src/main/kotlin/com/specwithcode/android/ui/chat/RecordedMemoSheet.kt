package com.specwithcode.android.ui.chat

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.MediaStore
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SheetValue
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
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.specwithcode.android.app.voice.AndroidMemoRecorder
import com.specwithcode.android.app.voice.AndroidMemoTranscriber
import com.specwithcode.android.app.voice.AndroidVoiceSpeaker
import com.specwithcode.android.app.voice.MemoFiles
import com.specwithcode.android.app.voice.MemoTranscriber
import com.specwithcode.android.app.voice.VoiceMemoRecorder
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.ReportsHidden
import com.specwithcode.android.ui.components.holdsSheet
import com.specwithcode.android.ui.components.rememberOnce
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.MemoSheetState
import com.specwithcode.sync.RecordedMemo
import com.specwithcode.sync.RecordedMemoFlow
import kotlinx.coroutines.launch

/** The phone's parts behind the memo sheet; screen tests pass fakes. */
class MemoParts(
    val recorder: (Context) -> VoiceMemoRecorder = ::AndroidMemoRecorder,
    val transcriber: (Context) -> MemoTranscriber = ::AndroidMemoTranscriber,
)

/** "Record video": the camera app, stopped at six minutes, writing to a file this app shares with it. */
private class CaptureMemoVideo : ActivityResultContract<Uri, Boolean>() {
    override fun createIntent(context: Context, input: Uri): Intent = Intent(MediaStore.ACTION_VIDEO_CAPTURE)
        .putExtra(MediaStore.EXTRA_OUTPUT, input)
        .putExtra(MediaStore.EXTRA_DURATION_LIMIT, RecordedMemo.MAX_SECONDS)
        // Low quality, as the iPhone's medium: six minutes of it stays under 50 MB with sound.
        .putExtra(MediaStore.EXTRA_VIDEO_QUALITY, 0)
        .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)

    override fun parseResult(resultCode: Int, intent: Intent?): Boolean = resultCode == Activity.RESULT_OK
}

/**
 * "Recorded memo" (1810): record a voice memo, record or choose a video, then let the computer
 * (Astra) analyse it with the person's consent, or transcribe it on this phone. The reviewed
 * request goes to the chat as a plain message or into the draft; the recording itself never
 * shows in the transcript. Port of the iOS `RecordedMemo` sheet.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecordedMemoSheet(
    flow: RecordedMemoFlow,
    parts: MemoParts,
    onAddToDraft: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var state by remember(flow) { mutableStateOf(flow.state) }
    val recorder = remember { parts.recorder(context) }
    val speaker = remember { AndroidVoiceSpeaker(context) }
    var captureUri by rememberSaveable { mutableStateOf<String?>(null) }
    val keepsOpen by rememberUpdatedState(state.keepsOpenOnSwipe)
    // A video left behind when the app was gone while the camera recorded is deleted now.
    LaunchedEffect(Unit) {
        if (captureUri == null) kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { MemoFiles.sweep(context) }
    }
    DisposableEffect(flow) {
        flow.onChange = { state = it }
        onDispose {
            flow.onChange = {}
            recorder.discard()
            speaker.stop()
            speaker.shutdown()
            flow.discard()
        }
    }

    fun finishRecording() {
        if (flow.state.stage != MemoSheetState.Stage.Recording) return
        // The microphone goes now; stopping the recorder and reading the file run off the main
        // thread, so leaving the app or a Talk tap never waits for a long memo.
        flow.loading(RecordedMemo.SAVING_RECORDING)
        com.specwithcode.android.app.voice.MemoStop.finish(recorder, scope) { flow.select(it, RecordedMemo.AUDIO_MIME) }
    }

    val talk = com.specwithcode.android.ui.voice.LocalTalk.current

    fun record() {
        // A Talk turn that listens ends first, so the recorder and Talk never share the microphone.
        talk?.microphoneWanted()
        if (recorder.start(onLimit = { scope.launch { finishRecording() } })) flow.recordingStarted() else flow.failed(RecordedMemo.MICROPHONE_FAILED)
    }

    // Leaving the app (Home, another app, the screen off) stops the recorder and lets the
    // microphone go; what was recorded so far waits for review, as when the iPhone's recording
    // stops by itself. Android gives an app in the background only silence anyway.
    // Talk started from anywhere (a launcher shortcut over this sheet) stops the recording the same way first.
    com.specwithcode.android.app.voice.StopsWithScreenAndTalk { finishRecording() }

    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) record() else flow.failed(RecordedMemo.MICROPHONE_DENIED)
    }

    fun selectVideo(uri: Uri, delete: Boolean) {
        flow.loading()
        scope.launch {
            val data = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                try {
                    MemoFiles.read(context, uri, RecordedMemo.MAX_VIDEO_BYTES)
                } finally {
                    if (delete) runCatching { context.contentResolver.delete(uri, null, null) }
                }
            }
            flow.select(data, RecordedMemo.videoMime(data?.copyOf(minOf(12, data.size)) ?: ByteArray(0)))
        }
    }

    val camera = rememberLauncherForActivityResult(CaptureMemoVideo()) { saved ->
        val uri = captureUri?.let(Uri::parse)
        captureUri = null
        if (uri == null) return@rememberLauncherForActivityResult
        if (saved) selectVideo(uri, delete = true) else runCatching { context.contentResolver.delete(uri, null, null) }
    }

    fun captureVideo() {
        val uri = runCatching { FileProvider.getUriForFile(context, "${context.packageName}.attachments", MemoFiles.newFile(context, ".mp4")) }.getOrNull()
        if (uri == null) {
            flow.failed("The camera could not be opened. Try again.")
            return
        }
        captureUri = uri.toString()
        runCatching { camera.launch(uri) }.onFailure {
            captureUri = null
            runCatching { context.contentResolver.delete(uri, null, null) }
            flow.failed("The camera could not be opened. Try again.")
        }
    }

    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) captureVideo() else flow.failed(CAMERA_DENIED)
    }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) selectVideo(uri, delete = false)
    }
    val hasCamera = remember { context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) }
    val hasMicrophone = com.specwithcode.android.app.voice.rememberHasMicrophone()

    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != SheetValue.Hidden || !keepsOpen })
    val close = rememberOnce(sheet, onDismiss)
    val held = remember { mutableStateOf(false) }
    val closeUnlessKept = { if (!keepsOpen) close() }
    ReportsHidden(sheet, held, { keepsOpen }, closeUnlessKept)
    ModalBottomSheet(
        onDismissRequest = closeUnlessKept,
        sheetState = sheet,
        containerColor = Weave.colors.canvas,
        modifier = Modifier.testTag("memo.sheet"),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .holdsSheet(held)
                // Dragging puts the keyboard away; a transcript being edited still keeps the sheet open.
                .hidesKeyboardOnDrag()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = WeaveSpacing.gutter)
                .padding(bottom = WeaveSpacing.s8),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(RecordedMemo.TITLE, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = close, modifier = Modifier.testTag("memo.cancel")) { Text("Cancel") }
            }
            when (state.stage) {
                MemoSheetState.Stage.Working -> Row(
                    Modifier.fillMaxWidth().padding(vertical = WeaveSpacing.s4).testTag("memo.working"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
                ) {
                    CircularProgressIndicator(Modifier.padding(2.dp))
                    Text(state.status, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
                }
                MemoSheetState.Stage.Reviewing -> {
                    if (state.reply.isNotEmpty()) {
                        GroupedCard(title = RecordedMemo.ASTRA_SECTION) {
                            SelectionContainer {
                                Text(state.reply, modifier = Modifier.padding(WeaveSpacing.s4).testTag("memo.reply"))
                            }
                        }
                    }
                    GroupedCard(title = state.status) {
                        Column(Modifier.padding(WeaveSpacing.s4), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                            OutlinedTextField(
                                value = state.words,
                                onValueChange = flow::editWords,
                                modifier = Modifier.fillMaxWidth().heightIn(min = 160.dp).testTag("memo.words"),
                            )
                            MemoButton(RecordedMemo.READ_ALOUD, "memo.readAloud") {
                                speaker.stop()
                                speaker.speak(state.readAloud)
                            }
                            MemoButton(RecordedMemo.SEND_TO_CHAT, "memo.send", enabled = state.canUseWords) {
                                scope.launch { if (flow.sendRequest()) close() }
                            }
                            MemoButton(RecordedMemo.ADD_TO_DRAFT, "memo.addToDraft", enabled = state.canUseWords) {
                                onAddToDraft(state.words)
                                close()
                            }
                        }
                    }
                }
                MemoSheetState.Stage.Picked -> {
                    GroupedCard {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = WeaveSize.minTap)
                                .toggleable(state.consent, role = Role.Switch, onValueChange = flow::consent)
                                .padding(horizontal = WeaveSpacing.s4)
                                .testTag("memo.consent"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(RecordedMemo.CONSENT, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                            Switch(checked = state.consent, onCheckedChange = null)
                        }
                        Divider()
                        MemoRow(RecordedMemo.ANALYZE, "memo.analyze", enabled = state.canAnalyze) { scope.launch { flow.analyze() } }
                        Divider()
                        MemoRow(RecordedMemo.TRANSCRIBE_HERE, "memo.transcribeHere") { scope.launch { flow.analyze(local = true) } }
                        Divider()
                        MemoRow(RecordedMemo.DISCARD, "memo.discard", destructive = true) { flow.discard() }
                    }
                    Footnote(RecordedMemo.ANALYZE_FOOTER)
                    if (state.status.isNotEmpty()) Text(state.status, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("memo.status"))
                }
                MemoSheetState.Stage.Recording -> GroupedCard {
                    MemoRow(RecordedMemo.STOP_RECORDING, "memo.stop", destructive = true) { finishRecording() }
                }
                MemoSheetState.Stage.Choosing -> {
                    GroupedCard {
                        MemoRow(RecordedMemo.RECORD_VOICE, "memo.recordVoice", enabled = hasMicrophone) {
                            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                                record()
                            } else {
                                microphone.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        }
                        Divider()
                        MemoRow(RecordedMemo.RECORD_VIDEO, "memo.recordVideo", enabled = hasCamera) {
                            if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                captureVideo()
                            } else {
                                cameraPermission.launch(Manifest.permission.CAMERA)
                            }
                        }
                        Divider()
                        MemoRow(RecordedMemo.CHOOSE_VIDEO, "memo.chooseVideo") {
                            picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.VideoOnly))
                        }
                    }
                    Footnote(RecordedMemo.LIMITS_FOOTER)
                    if (state.status.isNotEmpty()) Text(state.status, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("memo.status"))
                }
            }
        }
    }
}

@Composable
private fun MemoRow(title: String, tag: String, enabled: Boolean = true, destructive: Boolean = false, onClick: () -> Unit) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).padding(horizontal = WeaveSpacing.s2).testTag(tag),
    ) {
        Box(Modifier.fillMaxWidth()) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = if (!enabled) Weave.colors.muted else if (destructive) Weave.colors.fail else Weave.colors.iris)
        }
    }
}

@Composable
private fun MemoButton(title: String, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    TextButton(onClick = onClick, enabled = enabled, modifier = Modifier.testTag(tag)) { Text(title) }
}

@Composable
private fun Divider() = HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))

@Composable
private fun Footnote(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
}
