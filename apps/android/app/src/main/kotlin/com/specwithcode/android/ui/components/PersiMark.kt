package com.specwithcode.android.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.sync.PersiMarkTone
import com.specwithcode.sync.ProjectIcon
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.persiMarkTone

/**
 * Persi's mark: the prompt, a sweep of the rising ring and the body, in the brand colours. The
 * same drawing as the iPhone's `PersiMark` and the web's `PersiGlyph`.
 */
@Composable
fun PersiMark(tone: PersiMarkTone, modifier: Modifier = Modifier) {
    val dark = Weave.colors.isDark
    val g = PersiMarkGeometry
    Canvas(
        modifier
            // The ring's cuts erase only the ring, so it draws on its own layer.
            .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .clearAndSetSemantics {},
    ) {
        val side = minOf(size.width, size.height)
        val unit = side / g.GRID
        translate((size.width - side) / 2, (size.height - side) / 2) {
            scale(unit, unit, pivot = Offset.Zero) {
                val chevron = polyline(g.chevron, close = false)
                val ring = polyline(g.ring, close = true)
                val round = { width: Float -> Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round) }
                drawPath(ring, color(g.ringColor, dark))
                // The ring keeps a gap where it passes under the prompt and the body.
                drawCircle(Color.Black, g.BODY_CUT_RADIUS, Offset(g.BODY_X, g.BODY_Y), blendMode = BlendMode.DstOut)
                drawPath(chevron, Color.Black, style = round(g.CUT), blendMode = BlendMode.DstOut)
                pill(g.barCut, Color.Black, BlendMode.DstOut)
                val ink = color(g.ink, dark)
                drawPath(chevron, ink, style = round(g.STROKE))
                pill(g.bar, ink)
                val body = color(if (tone == PersiMarkTone.Gold) g.gold else g.lavender, dark)
                drawCircle(body, g.BODY_RADIUS, Offset(g.BODY_X, g.BODY_Y))
                if (tone == PersiMarkTone.Gold && !dark) {
                    drawCircle(rgb(g.GOLD_EDGE), g.BODY_RADIUS, Offset(g.BODY_X, g.BODY_Y), style = Stroke(g.BODY_EDGE))
                }
            }
        }
    }
}

private fun polyline(points: FloatArray, close: Boolean): Path = Path().apply {
    moveTo(points[0], points[1])
    var i = 2
    while (i + 1 < points.size) {
        lineTo(points[i], points[i + 1])
        i += 2
    }
    if (close) close()
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.pill(rect: FloatArray, color: Color, blendMode: BlendMode = BlendMode.SrcOver) {
    drawRoundRect(color, Offset(rect[0], rect[1]), Size(rect[2], rect[3]), CornerRadius(rect[3] / 2), blendMode = blendMode)
}

private fun color(pair: Pair<Int, Int>, dark: Boolean): Color = rgb(if (dark) pair.second else pair.first)

private fun rgb(hex: Int): Color = Color(0xFF000000.toInt() or hex)

/**
 * A project's avatar in rows, search and titles: Persi's bell and sparkles draw as the Persi mark
 * (lavender and gold), every other icon as its own ([ProjectAvatar]).
 */
@Composable
fun ProjectSummaryAvatar(project: ProjectSummary, modifier: Modifier = Modifier, size: Dp = 28.dp) {
    val tone = project.persiMarkTone
    if (tone != null) PersiMark(tone, modifier.size(size)) else ProjectAvatar(project.icon, project.title, modifier, size)
}

/**
 * An icon as a personal assistant ([personal]) or a project draws it, where only the icon is at
 * hand: the icon button in project settings and the icon picker.
 */
@Composable
fun ProjectIconAvatar(icon: ProjectIcon, title: String, personal: Boolean, modifier: Modifier = Modifier, size: Dp = 28.dp) {
    val tone = icon.persiMarkTone(personal)
    if (tone != null) PersiMark(tone, modifier.size(size)) else ProjectAvatar(icon, title, modifier, size)
}
