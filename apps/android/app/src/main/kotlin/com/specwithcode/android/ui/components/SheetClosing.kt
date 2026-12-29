package com.specwithcode.android.ui.components

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SheetState
import androidx.compose.material3.SheetValue
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * A sheet's `onDismiss` that tells the screen once per closing. Material reports a second Back
 * again, and [ReportsHidden] may report what Material just did. Once the sheet is open or
 * opening again, because the screen kept it, the screen can be told again.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun rememberOnce(sheet: SheetState, onDismiss: () -> Unit): () -> Unit {
    val dismiss by rememberUpdatedState(onDismiss)
    var told by remember { mutableStateOf(false) }
    LaunchedEffect(sheet, told) {
        if (told) {
            // Time for the screen to take the sheet away, which ends this.
            delay(REST_MILLIS)
            snapshotFlow { sheet.rest(held = false) }.first { it.isOpen || (it.moving && it.target != SheetValue.Hidden) }
            told = false
        }
    }
    return remember {
        {
            if (!told) {
                told = true
                dismiss()
            }
        }
    }
}

/**
 * Tells the screen that a sheet with a text field has closed, when Material does not.
 *
 * Material asks once, as its closing animation ends, whether the sheet is hidden. The hidden
 * position sits at the top of the keyboard, so a keyboard that moves on that last frame makes the
 * answer no: the sheet is off the screen, but the screen still holds it open and it takes every
 * tap. A keyboard on the last frame of the opening leaves an open sheet "hidden" the same way.
 *
 * So this remembers where the last animation was going and finishes it. Pass the sheet's
 * `onDismissRequest`, made with [rememberOnce], as [onHidden]. A sheet the screen keeps, because
 * [keepsOpen] or it was opened again at once, comes back. While [held], by a finger on the sheet's
 * content ([holdsSheet]), it waits.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReportsHidden(sheet: SheetState, held: State<Boolean>, keepsOpen: () -> Boolean = { false }, onHidden: () -> Unit) {
    val hidden by rememberUpdatedState(onHidden)
    val stays by rememberUpdatedState(keepsOpen)
    LaunchedEffect(sheet, held) {
        val scope = this
        // Where the last animation was going; null once it got there open. Then only a finger
        // moves the sheet, and letting go of it starts an animation again.
        var going: SheetValue? = null
        snapshotFlow { sheet.rest(held.value) }
            .collectLatest { rest ->
                if (rest.moving) {
                    going = rest.target
                    return@collectLatest
                }
                if (going != SheetValue.Hidden && rest.isOpen) going = null
                val goal = going ?: return@collectLatest
                // Letting go starts an animation, or this again.
                if (rest.held) return@collectLatest
                delay(REST_MILLIS)
                if (goal != SheetValue.Hidden) {
                    scope.launch { sheet.show() }
                } else if (rest.visible) {
                    // A finger on the handle that caught the sheet as it closed has priority.
                    scope.launch { if (stays()) sheet.show() else sheet.hide() }
                } else {
                    hidden()
                    delay(REST_MILLIS)
                    scope.launch { sheet.show() }
                }
            }
    }
}

/** Notes in [held] whether a finger is on this part of a sheet. Goes on the sheet's content. */
fun Modifier.holdsSheet(held: MutableState<Boolean>): Modifier = pointerInput(held) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        held.value = true
        try {
            while (awaitPointerEvent(PointerEventPass.Initial).changes.any { it.pressed }) Unit
        } finally {
            held.value = false
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
private data class SheetRest(val moving: Boolean, val target: SheetValue, val visible: Boolean, val held: Boolean) {
    val isOpen: Boolean get() = visible && target != SheetValue.Hidden
}

@OptIn(ExperimentalMaterial3Api::class)
private fun SheetState.rest(held: Boolean) = SheetRest(isAnimationRunning, targetValue, isVisible, held)

/** Long enough for a layout pass to replace the sheet's positions. */
private const val REST_MILLIS = 100L
