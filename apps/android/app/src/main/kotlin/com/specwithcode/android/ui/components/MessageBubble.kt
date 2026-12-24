package com.specwithcode.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.markdown.copyText
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing

/** How tall a long message stands before it collapses behind "Show more". */
val MessageCollapsedHeight = 320.dp

/**
 * The person's own message, as the iPhone's `MessageBubble`: right aligned in a rounded bubble,
 * full Markdown, and a pasted log or routed brief collapses behind "Show more" like a long reply.
 * A long press offers Copy. Assistant replies are not bubbled; they use [MarkdownText].
 *
 * @param footnote A short line under the bubble, for example "Queued".
 * @param isPending Dims the bubble while the message is not confirmed.
 */
@Composable
fun MessageBubble(
    text: String,
    modifier: Modifier = Modifier,
    footnote: String? = null,
    isPending: Boolean = false,
    links: MarkdownLinks = MarkdownLinks.None,
) {
    val colors = Weave.colors
    val context = LocalContext.current
    var menu by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(WeaveRadius.bubble)
    Column(
        modifier.fillMaxWidth().padding(start = 56.dp),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s1),
    ) {
        Box(
            Modifier
                .clip(shape)
                .background(colors.bubble)
                .then(if (colors.isDark) Modifier.border(WeaveSize.hairline, colors.line, shape) else Modifier)
                .alpha(if (isPending) 0.65f else 1f)
                .pointerInput(Unit) { detectTapGestures(onLongPress = { menu = true }) }
                .semantics {
                    isTraversalGroup = true
                    contentDescription = "Your message"
                    onLongClick("Copy") {
                        menu = true
                        true
                    }
                }
                .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s3 - 1.dp)
                .testTag("message.user"),
        ) {
            // Not selectable: a long press anywhere on the bubble is Copy, as on the iPhone.
            MarkdownText(
                text,
                collapsible = text.length > COLLAPSE_THRESHOLD,
                collapsedHeight = MessageCollapsedHeight,
                selectable = false,
                links = links,
                surface = colors.bubble,
            )
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(
                    text = { Text("Copy") },
                    leadingIcon = { Icon(Icons.Filled.ContentCopy, contentDescription = null, modifier = Modifier.size(18.dp)) },
                    onClick = {
                        menu = false
                        copyText(context, "Message", text)
                    },
                    modifier = Modifier.testTag("message.user.copy"),
                )
            }
        }
        if (footnote != null) {
            Text(footnote, style = MaterialTheme.typography.bodySmall, color = colors.muted, modifier = Modifier.padding(end = WeaveSpacing.s2))
        }
    }
}
