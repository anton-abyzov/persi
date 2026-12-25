package com.specwithcode.android.ui.voice

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag

/**
 * Talk, ready: a `specwithcode://talk` link from another app opens Persi here instead of opening
 * the microphone. Only the Talk tap starts the turn; only the app's own launcher shortcut starts
 * one without it.
 */
@Composable
fun TalkReadyDialog(onTalk: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(TalkLabels.TALK) },
        text = { Text(TALK_READY_LINE) },
        confirmButton = {
            TextButton(onClick = onTalk, modifier = Modifier.testTag("talk.ready.talk")) { Text(TALK_READY_START) }
        },
        dismissButton = { TextButton(onClick = onDismiss, modifier = Modifier.testTag("talk.ready.cancel")) { Text("Not now") } },
        modifier = Modifier.testTag("talk.ready"),
    )
}

/** What the ready prompt says: nothing listens until the person taps Talk. */
const val TALK_READY_LINE = "Persi listens on this phone only after you tap Talk."
const val TALK_READY_START = "Talk"
