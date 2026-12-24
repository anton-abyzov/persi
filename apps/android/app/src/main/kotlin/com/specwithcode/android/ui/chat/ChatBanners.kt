package com.specwithcode.android.ui.chat

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.SubdirectoryArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.foundation.Canvas
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.specwithcode.android.R
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.CoordinatorRecovery

/** How loud a chat notice is. */
enum class ChatBannerKind { Info, Warn, Fail }

/**
 * A notice in the chat: a title, the message, one action and, when it can go away, a close
 * button. Notices stack; none replaces another. [maxLines] keeps them short on a landscape phone.
 */
@Composable
fun ChatBanner(
    message: String,
    kind: ChatBannerKind,
    modifier: Modifier = Modifier,
    title: String? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
    maxLines: Int = Int.MAX_VALUE,
) {
    val colors = Weave.colors
    val (tint, background) = when (kind) {
        ChatBannerKind.Info -> colors.muted to colors.sunken
        ChatBannerKind.Warn -> colors.warn to colors.warnTint
        ChatBannerKind.Fail -> colors.fail to colors.failTint
    }
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(WeaveRadius.lg))
            .background(background)
            .padding(start = WeaveSpacing.s3, top = WeaveSpacing.s3, bottom = WeaveSpacing.s3, end = if (onDismiss != null) 0.dp else WeaveSpacing.s3),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(if (kind == ChatBannerKind.Info) Icons.Filled.Info else Icons.Filled.Warning, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(WeaveSpacing.s3))
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
            if (title != null) Text(title, style = MaterialTheme.typography.labelLarge, color = tint, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
            Text(message, style = MaterialTheme.typography.bodyMedium, color = colors.ink, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
            if (actionLabel != null && onAction != null) {
                TextButton(onClick = onAction, modifier = Modifier.defaultMinSize(minHeight = WeaveSize.minTap)) { Text(actionLabel) }
            }
        }
        if (onDismiss != null) {
            IconButton(onClick = onDismiss, modifier = Modifier.size(WeaveSize.minTap).padding(start = 4.dp).testTag("banner.dismiss")) {
                Icon(Icons.Filled.Close, contentDescription = "Dismiss", tint = colors.muted, modifier = Modifier.size(18.dp))
            }
        }
    }
}

/**
 * A failure in the chat. A usage limit reads "This model reached its usage limit. It resets at
 * 3:00 PM." with Change model when [changeModel] is set; anything else shows as it came.
 */
@Composable
fun ChatErrorBanner(
    message: String,
    modifier: Modifier = Modifier,
    limited: Boolean = false,
    resetAt: String? = null,
    changeModel: (() -> Unit)? = null,
    dismiss: (() -> Unit)? = null,
) {
    val locale = LocalConfiguration.current.locales[0]
    val limit = remember(message, limited, resetAt, locale) { CoordinatorRecovery.limitMessage(message, limited, resetAt, locale = locale) }
    if (limit != null) {
        ChatBanner(limit, ChatBannerKind.Fail, modifier, actionLabel = if (changeModel != null) "Change model" else null, onAction = changeModel, onDismiss = dismiss)
    } else {
        ChatBanner(message, ChatBannerKind.Fail, modifier, onDismiss = dismiss)
    }
}

/** Why sending is off, above the field: an outlined mark and the reason, muted. */
@Composable
internal fun ComposerLineView(line: String) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = WeaveSpacing.s4).testTag("composer.blocked"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
    ) {
        Icon(Icons.Outlined.Info, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(18.dp))
        Text(line, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
    }
}

/** The suggested next prompt. A tap fills the message; it never sends. */
@Composable
internal fun SuggestionChip(text: String, onAccept: () -> Unit) {
    Row(
        Modifier
            .padding(horizontal = WeaveSpacing.s2)
            .heightIn(min = WeaveSize.minTap)
            .clip(RoundedCornerShape(50))
            .clickable(role = Role.Button, onClickLabel = "Fills the message", onClick = onAccept)
            .semantics(mergeDescendants = true) { contentDescription = "Suggested prompt: $text" }
            .testTag("composer.suggestion"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier
                .clip(RoundedCornerShape(50))
                .background(Weave.colors.sunken)
                .padding(horizontal = WeaveSpacing.s3, vertical = WeaveSpacing.s2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
        ) {
            // The iPhone's "arrow.turn.down.right": use this as the reply.
            Icon(Icons.Filled.SubdirectoryArrowRight, contentDescription = null, tint = Weave.colors.ink, modifier = Modifier.size(16.dp))
            Text(text, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** Three dots that pulse while a reply is on its way; still when animations are off. */
@Composable
internal fun TypingIndicator(modifier: Modifier = Modifier) {
    val still = animationsOff()
    val transition = rememberInfiniteTransition(label = "typing")
    val phase by transition.animateFloat(0f, 3f, infiniteRepeatable(tween(750, easing = LinearEasing), RepeatMode.Restart), label = "phase")
    Row(
        modifier
            .heightIn(min = 24.dp)
            .clearAndSetSemantics { contentDescription = "Working" }
            .testTag("chat.typing"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        for (index in 0 until 3) {
            val lit = phase.toInt().coerceIn(0, 2) == index
            Box(
                Modifier
                    .size(8.dp)
                    .alpha(if (still) 0.7f else if (lit) 1f else 0.35f)
                    .clip(CircleShape)
                    .background(Weave.colors.muted),
            )
        }
    }
}

/** A partial iris ring that turns around the stop button while a run works; still when animations are off. */
@Composable
internal fun RunningRing(modifier: Modifier = Modifier) {
    val iris = Weave.colors.iris
    val still = animationsOff()
    val transition = rememberInfiniteTransition(label = "ring")
    val angle by transition.animateFloat(0f, 360f, infiniteRepeatable(tween(1100, easing = LinearEasing)), label = "angle")
    Canvas(modifier.rotate(if (still) 0f else angle)) {
        val stroke = 2.dp.toPx()
        drawArc(
            color = iris,
            startAngle = -90f,
            sweepAngle = 0.28f * 360f,
            useCenter = false,
            topLeft = androidx.compose.ui.geometry.Offset(stroke / 2, stroke / 2),
            size = androidx.compose.ui.geometry.Size(size.width - stroke, size.height - stroke),
            style = Stroke(width = stroke, cap = StrokeCap.Round),
        )
    }
}

/** Whether the phone has animations switched off (the Reduce Motion counterpart). */
@Composable
internal fun animationsOff(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
}

/** A new conversation: the Persi mark and a serif question. */
@Composable
internal fun EmptyTranscript(title: String, message: String) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = WeaveSpacing.s6)
            .padding(top = WeaveSpacing.s8 * 3)
            .testTag("chat.empty"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
    ) {
        Box(
            Modifier
                .size(52.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(Brush.linearGradient(listOf(colorResource(R.color.brand_tile_top), colorResource(R.color.brand_tile_center), colorResource(R.color.brand_tile_bottom))))
                .clearAndSetSemantics {},
            contentAlignment = Alignment.Center,
        ) { Image(painterResource(R.drawable.ic_launcher_foreground), contentDescription = null, modifier = Modifier.requiredSize(78.dp)) }
        Text(
            title,
            fontFamily = FontFamily.Serif,
            fontSize = 28.sp,
            lineHeight = 34.sp,
            color = Weave.colors.ink,
            textAlign = TextAlign.Center,
            modifier = Modifier.semantics { heading() },
        )
        Text(message, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, textAlign = TextAlign.Center, modifier = Modifier.widthIn(max = 420.dp))
    }
}

/** Nothing has loaded yet: a spinner, and the way to the machine's connection options. */
@Composable
internal fun LoadingTranscript(onConnectionOptions: (() -> Unit)?) {
    Column(
        Modifier.fillMaxWidth().padding(top = WeaveSpacing.s8),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
    ) {
        CircularProgressIndicator(
            Modifier.size(28.dp).semantics { contentDescription = "Loading messages" }.testTag("chat.loading"),
            strokeWidth = 2.5.dp,
            color = Weave.colors.muted,
        )
        if (onConnectionOptions != null) {
            TextButton(onClick = onConnectionOptions, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("chat.connectionOptions")) {
                Text("Connection options")
            }
        }
    }
}

/** The machine answered, but not with this conversation. */
@Composable
internal fun LoadFailedTranscript(error: String, onRetry: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = WeaveSpacing.s6).padding(top = WeaveSpacing.s8 * 3).testTag("chat.loadFailed"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2),
    ) {
        Text("Couldn't load messages", style = MaterialTheme.typography.titleMedium, color = Weave.colors.ink, textAlign = TextAlign.Center, modifier = Modifier.semantics { heading() })
        Text(error, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted, textAlign = TextAlign.Center)
        TextButton(onClick = onRetry, modifier = Modifier.heightIn(min = WeaveSize.minTap).padding(top = WeaveSpacing.s2)) { Text("Try again") }
    }
}
