package com.specwithcode.android.ui.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput

/** How far a picture opened from a message can zoom, as the iPhone's `ImageZoom`. */
object ImageZoom {
    const val MIN = 1f
    const val MAX = 5f

    /** The zoom a double tap lands on from rest. */
    const val DOUBLE_TAP = 2.5f

    fun clamped(scale: Float, max: Float = MAX): Float = scale.coerceIn(MIN, max)

    /** A double tap zooms in, and zooms back out from any zoomed state. */
    fun afterDoubleTap(from: Float): Float = if (from > MIN) MIN else DOUBLE_TAP
}

/**
 * A full-screen picture's frame: pinch to zoom up to [max], double tap to zoom in or back out,
 * drag to move while zoomed. Back at 1x the picture returns to the middle. [content] gets the
 * modifier that scales and moves the picture.
 */
@Composable
fun ZoomableBox(
    modifier: Modifier = Modifier,
    max: Float = ImageZoom.MAX,
    content: @Composable BoxScope.(Modifier) -> Unit,
) {
    var scale by remember { mutableFloatStateOf(ImageZoom.MIN) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    // Only a double tap animates; a pinch follows the fingers.
    var tapped by remember { mutableStateOf(false) }
    val shown by animateFloatAsState(scale, animationSpec = if (tapped) spring() else snap(), label = "zoom")
    Box(
        modifier
            .pointerInput(Unit) {
                detectTapGestures(onDoubleTap = {
                    tapped = true
                    scale = ImageZoom.afterDoubleTap(scale)
                    offset = Offset.Zero
                })
            }
            .pointerInput(max) {
                detectTransformGestures { _, pan, zoom, _ ->
                    tapped = false
                    scale = ImageZoom.clamped(scale * zoom, max)
                    offset = if (scale == ImageZoom.MIN) Offset.Zero else offset + pan
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        content(
            Modifier.graphicsLayer {
                scaleX = shown
                scaleY = shown
                translationX = offset.x
                translationY = offset.y
            },
        )
    }
}
