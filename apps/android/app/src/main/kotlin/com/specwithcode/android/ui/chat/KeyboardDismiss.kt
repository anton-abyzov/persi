package com.specwithcode.android.ui.chat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChangeIgnoreConsumed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import android.content.Context
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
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

/** A fixed answer for [hardwareKeyboardAttached], set by UI tests; null reads the phone. */
val LocalFixedHardwareKeyboard = staticCompositionLocalOf<Boolean?> { null }

/**
 * Whether a hardware keyboard is attached and keeps the software one away, kept current as one
 * connects or disconnects and as "Show on-screen keyboard" changes (as the iPhone's
 * `HardwareKeyboard`).
 */
@Composable
fun hardwareKeyboardAttached(): Boolean {
    LocalFixedHardwareKeyboard.current?.let { return it }
    val configuration = LocalConfiguration.current
    val context = LocalContext.current
    val showsSoftwareKeyboard by produceState(initialValue = showsImeWithHardKeyboard(context) == true, context) {
        val resolver = context.contentResolver
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                value = showsImeWithHardKeyboard(context) == true
            }
        }
        val watching = runCatching {
            resolver.registerContentObserver(Settings.Secure.getUriFor(ComposerFocusPolicy.SHOW_IME_WITH_HARD_KEYBOARD), false, observer)
        }.isSuccess
        awaitDispose { if (watching) resolver.unregisterContentObserver(observer) }
    }
    return ComposerFocusPolicy.hardwareKeyboard(configuration.keyboard, configuration.hardKeyboardHidden, showsSoftwareKeyboard)
}

/** Whether "Show on-screen keyboard" is on beside a physical keyboard; null when the phone does not say. Off by default. */
internal fun showsImeWithHardKeyboard(context: Context): Boolean? =
    runCatching { Settings.Secure.getInt(context.contentResolver, ComposerFocusPolicy.SHOW_IME_WITH_HARD_KEYBOARD, 0) != 0 }.getOrNull()
