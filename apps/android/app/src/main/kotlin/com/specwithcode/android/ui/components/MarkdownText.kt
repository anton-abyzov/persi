package com.specwithcode.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.MarkdownParser.Block
import com.specwithcode.android.ui.components.MarkdownParser.ListItem
import com.specwithcode.android.ui.components.markdown.HostFileLink
import com.specwithcode.android.ui.components.markdown.MarkdownChartView
import com.specwithcode.android.ui.components.markdown.MarkdownImageSource
import com.specwithcode.android.ui.components.markdown.MarkdownImageView
import com.specwithcode.android.ui.components.markdown.MarkdownMedia
import com.specwithcode.android.ui.components.markdown.MarkdownPropertiesView
import com.specwithcode.android.ui.components.markdown.MarkdownTableView
import com.specwithcode.android.ui.components.markdown.MarkdownThreadLink
import com.specwithcode.android.ui.components.markdown.MermaidDiagramView
import com.specwithcode.android.ui.components.markdown.copyText
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveCodeStyle
import com.specwithcode.android.ui.theme.WeaveColors
import com.specwithcode.android.ui.theme.WeaveMono
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import kotlinx.coroutines.delay

/** Replies longer than this collapse behind "Show more". */
const val COLLAPSE_THRESHOLD = 1_200

/**
 * Where taps on links go. Web, mail and phone links open in the system; everything else needs a
 * handler here, or it stays plain text. Nothing in a reply can reach the app's pairing links.
 *
 * @param onOpenThread A `studio://thread/...` link, as written, with the label the reader tapped.
 * @param onOpenFile An absolute path on the conversation's machine a reply links to. Null leaves
 *   such links as text, never handing the path to the system.
 */
class MarkdownLinks(
    val onOpenThread: ((url: String, label: String?) -> Unit)? = null,
    val onOpenFile: ((String) -> Unit)? = null,
) {
    companion object {
        val None = MarkdownLinks()
    }
}

/**
 * Renders Markdown with selectable text, tappable links, scrollable code blocks, tables,
 * pictures and Mermaid diagrams. Reusable anywhere Markdown is shown (replies, plans, documents).
 *
 * @param collapsible A reply taller than [collapsedHeight] shows only its opening, fading out
 *   above "Show more". Only its opening is laid out, never the whole reply clipped.
 * @param collapsedHeight 420 dp for replies, 320 dp for messages and proposed plans.
 * @param streaming The text is still arriving: it is parsed fresh each time and not cached.
 * @param mediaFallback A finished reply that names a picture only by path shows it as a thumbnail.
 * @param selectable False where a long press means something else, such as Copy on a message.
 * @param surface The colour behind the text, which a collapsed reply fades into.
 */
@Composable
fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    collapsible: Boolean = false,
    collapsedHeight: Dp = 420.dp,
    streaming: Boolean = false,
    mediaFallback: Boolean = false,
    selectable: Boolean = true,
    links: MarkdownLinks = MarkdownLinks.None,
    surface: Color = Weave.colors.canvas,
) {
    val all = remember(markdown, streaming) { if (streaming) MarkdownParser.parse(markdown) else MarkdownParser.cachedParse(markdown) }
    // Keyed on the text, so a reused row never carries another reply's open state.
    var expanded by rememberSaveable(markdown) { mutableStateOf(false) }
    val collapsed = collapsible && !expanded
    val opening = remember(all, collapsed) { if (collapsed) MarkdownCollapse.opening(all) else MarkdownCollapse.Opening(all, cut = false) }
    var fullHeight by remember(markdown) { mutableIntStateOf(0) }
    val density = LocalDensity.current
    val capPx = with(density) { collapsedHeight.roundToPx() }
    val isLong = collapsible && (opening.cut || fullHeight > with(density) { (collapsedHeight + 80.dp).roundToPx() })
    // Clipped until measured, so a long reply never lays out at full height first and then shrinks.
    val isClipped = collapsed && (isLong || fullHeight == 0)
    val fades = isClipped && isLong
    val fallback = remember(markdown, mediaFallback, streaming) { if (mediaFallback && !streaming) MarkdownMedia.fallbackImage(markdown) else null }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(if (collapsed && isLong) 0.dp else WeaveSpacing.s2)) {
        val content: @Composable () -> Unit = {
            Column(
                // Clip and fade sit outside the height cap: inside it they would see the full reply.
                Modifier
                    .then(if (isClipped) Modifier.clipToBounds() else Modifier)
                    .then(if (fades) Modifier.drawWithContent { drawContent(); drawCollapseFade(surface) } else Modifier)
                    .layout { measurable, constraints ->
                        val placeable = measurable.measure(constraints.copy(minHeight = 0, maxHeight = Constraints.Infinity))
                        if (collapsible && fullHeight != placeable.height) fullHeight = placeable.height
                        val height = if (isClipped) minOf(placeable.height, capPx) else placeable.height
                        layout(placeable.width, height.coerceIn(constraints.minHeight, constraints.maxHeight)) { placeable.place(0, 0) }
                    },
            ) {
                MarkdownBlocks(opening.blocks, links = links)
            }
        }
        if (selectable) SelectionContainer { content() } else content()
        if (isLong) {
            val label = if (expanded) "Show less" else "Show more"
            Box(
                Modifier
                    .heightIn(min = WeaveSize.minTap)
                    .clickable(role = Role.Button, onClickLabel = label) { expanded = !expanded }
                    .testTag("markdown.showMore"),
                contentAlignment = Alignment.CenterStart,
            ) {
                Text(label, style = MaterialTheme.typography.bodyMedium, color = Weave.colors.muted)
            }
        }
        if (fallback != null) {
            MarkdownImageView(
                fallback.substringAfterLast('/'),
                MarkdownImageSource.Host(fallback),
                Modifier.padding(top = if (collapsed && isLong) WeaveSpacing.s2 else 0.dp),
                isFallback = true,
                onOpenHost = links.onOpenFile,
            )
        }
    }
}

/** How far above "Show more" a collapsed reply starts to fade. */
private val CollapseFadeHeight = 64.dp

/** The bottom stretch that is fully clear, so a line cut by the clip edge never shows. */
private val CollapseClearHeight = 14.dp

/** Steps in the fade, each a few dp tall: too small to see over text. */
internal const val CollapseFadeBands = 16

/**
 * Fades out the last [CollapseFadeHeight] of what was drawn into [surface], as the iPhone's
 * `CollapseFade` mask. It paints the surface colour over the text rather than masking it, so no
 * offscreen layer or blend mode is needed.
 *
 * The fade is solid bands, not a gradient brush: with the gradient the API 35 CI emulator went
 * offline in 4 of 5 runs, with the bands in none of 5.
 */
private fun DrawScope.drawCollapseFade(surface: Color) {
    val edges = collapseFadeEdges(size.height, CollapseFadeHeight.toPx(), CollapseClearHeight.toPx())
    for (band in 0 until CollapseFadeBands) {
        val top = edges[band].toFloat()
        val height = edges[band + 1] - top
        if (height <= 0f) continue
        val alpha = (band + 0.5f) / CollapseFadeBands
        drawRect(surface.copy(alpha = alpha), topLeft = Offset(0f, top), size = Size(size.width, height))
    }
    val clearTop = edges.last().toFloat()
    drawRect(surface, topLeft = Offset(0f, clearTop), size = Size(size.width, size.height - clearTop))
}

/**
 * The top of each fade band, then the top of the clear strip, in whole pixels. Two bands sharing
 * a part-covered pixel row would both blend weakly there and let a line of text show through.
 */
internal fun collapseFadeEdges(height: Float, fade: Float, clear: Float): IntArray {
    val top = (height - fade).coerceAtLeast(0f)
    val bottom = (height - clear).coerceAtLeast(top)
    return IntArray(CollapseFadeBands + 1) { (top + (bottom - top) * it / CollapseFadeBands).toInt() }
}

/** Parsed blocks, one after another. Reusable by viewers that parse once and render in pieces. */
@Composable
fun MarkdownBlocks(blocks: List<Block>, modifier: Modifier = Modifier, links: MarkdownLinks = MarkdownLinks.None) {
    val colors = Weave.colors
    Column(modifier, verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3)) {
        blocks.forEachIndexed { index, block -> MarkdownBlock(block, colors, links, isFirst = index == 0) }
    }
}

@Composable
private fun MarkdownBlock(block: Block, colors: WeaveColors, links: MarkdownLinks, isFirst: Boolean) {
    val type = MaterialTheme.typography
    when (block) {
        is Block.Heading -> Text(
            inlineString(block.text, colors, links),
            style = if (block.level == 1) type.titleLarge else type.titleMedium,
            color = colors.ink,
            modifier = Modifier.padding(top = if (isFirst) 0.dp else WeaveSpacing.s2).semantics { heading() },
        )
        is Block.Paragraph -> Text(inlineString(block.text, colors, links), style = type.bodyLarge, color = colors.ink)
        is Block.Image -> MarkdownImageView(block.alt, block.source, onOpenHost = links.onOpenFile)
        is Block.ListBlock -> MarkdownList(block.items, colors, links)
        is Block.Quote -> Row(Modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(3.dp).fillMaxHeight().clip(RoundedCornerShape(1.5.dp)).background(colors.line))
            Column(Modifier.padding(start = WeaveSpacing.s3), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s3)) {
                block.blocks.forEachIndexed { index, inner -> MarkdownBlock(inner, colors.copy(ink = colors.muted), links, isFirst = index == 0) }
            }
        }
        is Block.Code -> CodeBlock(block.code, language = block.language)
        is Block.Table -> MarkdownTableView(block.header, block.rows, cell = { inlineString(it, colors, links) })
        is Block.Chart -> MarkdownChartView(block.chart)
        is Block.Diagram -> MermaidDiagramView(block.source)
        Block.Rule -> HorizontalDivider(color = colors.line, modifier = Modifier.padding(vertical = WeaveSpacing.s1))
        is Block.Properties -> MarkdownPropertiesView(block.items, links, Modifier.fillMaxWidth())
    }
}

@Composable
private fun MarkdownList(items: List<ListItem>, colors: WeaveColors, links: MarkdownLinks) {
    val type = MaterialTheme.typography
    val largest = items.maxOfOrNull { (it.marker as? ListItem.Marker.Number)?.value ?: 0 } ?: 0
    val markerWidth = if (largest >= 100) 34.dp else if (largest >= 10) 26.dp else 18.dp
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        for (item in items) {
            Row(Modifier.padding(start = (item.level * 20).dp), horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                Box(Modifier.widthIn(min = markerWidth), contentAlignment = Alignment.TopEnd) {
                    when (val marker = item.marker) {
                        // A bullet is decoration; TalkBack reads the item alone.
                        ListItem.Marker.Bullet -> Text(
                            if (item.level == 0) "•" else "◦",
                            style = type.bodyLarge,
                            color = colors.muted,
                            modifier = Modifier.clearAndSetSemantics {},
                        )
                        is ListItem.Marker.Number -> Text("${marker.value}.", style = type.bodyLarge.copy(fontFeatureSettings = "tnum"), color = colors.muted)
                        is ListItem.Marker.Task -> TaskBox(marker.done, colors)
                    }
                }
                val done = (item.marker as? ListItem.Marker.Task)?.done == true
                Text(
                    inlineString(item.text, colors, links),
                    style = type.bodyLarge.copy(textDecoration = if (done) TextDecoration.LineThrough else null),
                    color = colors.ink,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun TaskBox(done: Boolean, colors: WeaveColors) {
    val shape = RoundedCornerShape(WeaveRadius.xs)
    Box(
        Modifier
            .padding(top = 4.dp)
            .size(15.dp)
            .clip(shape)
            .then(if (done) Modifier.background(colors.iris) else Modifier.border(1.5.dp, colors.control, shape))
            .semantics { contentDescription = if (done) "Done" else "Not done" },
        contentAlignment = Alignment.Center,
    ) {
        if (done) Icon(Icons.Filled.Check, contentDescription = null, tint = colors.onIris, modifier = Modifier.size(12.dp))
    }
}

/**
 * A fenced code block: its language (or "Code") over a copy button, then monospace text that
 * scrolls sideways instead of wrapping. A copy shows a check for two seconds.
 */
@Composable
fun CodeBlock(code: String, modifier: Modifier = Modifier, language: String? = null) {
    val colors = Weave.colors
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000)
            copied = false
        }
    }
    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(WeaveRadius.md))
            .background(colors.sunken),
    ) {
        Row(Modifier.fillMaxWidth().padding(start = WeaveSpacing.s3), verticalAlignment = Alignment.CenterVertically) {
            Text(
                language?.takeIf { it.isNotBlank() } ?: "Code",
                style = MaterialTheme.typography.labelMedium,
                color = colors.muted,
                modifier = Modifier.weight(1f),
            )
            Box(
                Modifier
                    .size(WeaveSize.minTap)
                    .clickable(role = Role.Button) {
                        copyText(context, "Code", code)
                        copied = true
                    }
                    .semantics { contentDescription = "Copy code" }
                    .testTag("markdown.code.copy"),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    if (copied) Icons.Filled.Check else Icons.Filled.ContentCopy,
                    contentDescription = null,
                    tint = if (copied) colors.pass else colors.muted,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        Text(
            code,
            style = WeaveCodeStyle,
            color = colors.ink,
            softWrap = false,
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(start = WeaveSpacing.s3, end = WeaveSpacing.s3, bottom = WeaveSpacing.s3),
        )
    }
}

/**
 * Inline Markdown as styled text, ~~struck~~ text included. Web, mail and phone links, written or
 * bare, open in the system; thread links and
 * host files (linked, or a backticked absolute path) go to [links]; any other target, including the app's own `studio://`, `studio-dev://`
 * and `specwithcode://` links, renders as plain text.
 */
fun inlineString(text: String, colors: WeaveColors, links: MarkdownLinks = MarkdownLinks.None): AnnotatedString = buildAnnotatedString {
    val linkStyle = TextLinkStyles(SpanStyle(color = colors.iris, textDecoration = TextDecoration.Underline))
    // Bare web, mail and phone addresses are tappable too, in replies and in a person's own messages.
    for (span in MarkdownParser.autolinked(MarkdownParser.inline(text))) {
        val style = SpanStyle(
            fontWeight = if (span.bold) FontWeight.SemiBold else null,
            fontStyle = if (span.italic) FontStyle.Italic else null,
            fontFamily = if (span.code) WeaveMono else null,
            background = if (span.code) colors.sunken else Color.Unspecified,
            textDecoration = if (span.strike) TextDecoration.LineThrough else null,
        )
        val url = span.url
        val annotation = when {
            // A backticked absolute path to a viewable file is tappable too.
            url == null && span.code -> links.onOpenFile?.let { open ->
                HostFileLink.hostPath(span.text, decode = false)?.let { path -> LinkAnnotation.Clickable(path, linkStyle) { open(path) } }
            }
            url == null -> null
            isSafeLink(url) -> LinkAnnotation.Url(url.trim(), linkStyle)
            else -> when (val target = linkTarget(url)) {
                is LinkTarget.Thread -> links.onOpenThread?.let { open ->
                    // The tapped link's own label is the last resort for a stale ID.
                    val label = span.text.trim().takeIf { it.isNotEmpty() && it != url }
                    LinkAnnotation.Clickable(url, linkStyle) { open(target.url, label) }
                }
                is LinkTarget.File -> links.onOpenFile?.let { open -> LinkAnnotation.Clickable(url, linkStyle) { open(target.path) } }
                null -> null
            }
        }
        if (annotation != null) {
            withLink(annotation) { withStyle(style) { append(span.text) } }
        } else {
            withStyle(style) { append(span.text) }
        }
    }
}

/** Only web, mail and phone links open in the system; anything else stays inside the app or plain text. */
internal fun isSafeLink(url: String): Boolean {
    val lower = url.trim().lowercase()
    return lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:") || lower.startsWith("tel:")
}

/** An in-app link target a reply may carry. */
sealed interface LinkTarget {
    data class Thread(val url: String) : LinkTarget
    data class File(val path: String) : LinkTarget
}

/** What a non-web link names inside the app, or null when it must stay plain text. */
fun linkTarget(url: String): LinkTarget? {
    if (MarkdownThreadLink.route(url) != null) return LinkTarget.Thread(url)
    return HostFileLink.pathForTarget(url)?.let(LinkTarget::File)
}
