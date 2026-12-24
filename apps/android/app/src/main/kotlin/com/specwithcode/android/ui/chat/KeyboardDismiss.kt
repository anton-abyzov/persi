package com.specwithcode.android.ui.chat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChangeIgnoreConsumed
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import kotlin.math.abs

/**
 * Dragging a form or a sheet puts the keyboard away, as iPhone forms do with
 * `scrollDismissesKeyboard`. It watches without taking the drag, so the content still scrolls.
 */
fun Modifier.hidesKeyboardOnDrag(): Modifier = composed {
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    pointerInput(Unit) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            var moved = 0f
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                if (!change.pressed) break
                moved += change.positionChangeIgnoreConsumed().y
                // Past the touch slop it is a scroll, not a tap.
                if (abs(moved) > viewConfiguration.touchSlop) {
                    focus.clearFocus()
                    keyboard?.hide()
                    break
                }
            }
        }
    }
}
