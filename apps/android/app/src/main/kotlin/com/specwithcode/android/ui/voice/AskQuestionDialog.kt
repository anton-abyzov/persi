package com.specwithcode.android.ui.voice

import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.sync.AskQuestion

/**
 * The "Ask a question" shortcut's prompt, the Android side of the iPhone's `AskPersiQuestionIntent`
 * dialog: one question, typed, then answered aloud like any other turn. An empty question cannot
 * be asked, so the prompt stays until there are words or the person cancels.
 */
@Composable
fun AskQuestionDialog(onAsk: (String) -> Boolean, onDismiss: () -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    val focus = remember { FocusRequester() }
    val ready = AskQuestion.words(text) != null
    fun ask() {
        if (ready && onAsk(text)) onDismiss()
    }
    LaunchedEffect(Unit) { focus.requestFocus() }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Ask a question") },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                placeholder = { Text(AskQuestion.PROMPT, color = Weave.colors.muted) },
                textStyle = MaterialTheme.typography.bodyLarge,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { ask() }),
                modifier = Modifier.focusRequester(focus).testTag("ask.question.field"),
            )
        },
        confirmButton = {
            TextButton(onClick = { ask() }, enabled = ready, modifier = Modifier.testTag("ask.question.send")) { Text("Ask") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
        modifier = Modifier.testTag("ask.question"),
    )
}
