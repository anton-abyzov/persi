package com.specwithcode.android.ui.components

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SheetState
import androidx.compose.material3.SheetValue
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * A sheet's `onDismiss` that tells the screen once per closing. Material reports a second Back
 * again, and [ReportsHidden] may report what Material just did. A screen that keeps the sheet
 * after all can be told again.
 */
@Composable
fun rememberOnce(onDismiss: () -> Unit): () -> Unit {
    val dismiss by rememberUpdatedState(onDismiss)
    var told by remember { mutableStateOf(false) }
    LaunchedEffect(told) {
        if (told) {
            // Still here: the screen kept the sheet. Longer than [ReportsHidden] takes to ask.
            delay(2 * REST_MILLIS)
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
 * [keepsOpen] or it was opened again at once, comes back.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReportsHidden(sheet: SheetState, keepsOpen: () -> Boolean = { false }, onHidden: () -> Unit) {
    val hidden by rememberUpdatedState(onHidden)
    val stays by rememberUpdatedState(keepsOpen)
    LaunchedEffect(sheet) {
        val scope = this
        // Where the last animation was going; null once it got there open. Then only a finger
        // moves the sheet, and letting go of it starts an animation again.
        var going: SheetValue? = null
        snapshotFlow { SheetRest(sheet.isAnimationRunning, sheet.targetValue, sheet.isVisible) }
            .collectLatest { rest ->
                if (rest.moving) {
                    going = rest.target
                    return@collectLatest
                }
                if (going != SheetValue.Hidden && rest.isOpen) going = null
                val goal = going ?: return@collectLatest
                delay(REST_MILLIS)
                if (goal != SheetValue.Hidden) {
                    scope.launch { sheet.show() }
                } else if (rest.visible) {
                    // A finger that caught the sheet as it closed has priority over this.
                    scope.launch { if (stays()) sheet.show() else sheet.hide() }
                } else {
                    hidden()
                    delay(REST_MILLIS)
                    scope.launch { sheet.show() }
                }
            }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
private data class SheetRest(val moving: Boolean, val target: SheetValue, val visible: Boolean) {
    val isOpen: Boolean get() = visible && target != SheetValue.Hidden
}

/** Long enough for a layout pass to replace the sheet's positions. */
private const val REST_MILLIS = 100L
