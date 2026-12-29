package com.specwithcode.android.app.voice

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.specwithcode.android.ui.voice.LocalTalk

/**
 * A screen's own use of the microphone (search dictation, a voice memo): stopped when the app
 * leaves the screen, as Android gives a background app only silence and the person no sign it
 * still listens, and before a Talk turn starts, so two microphone users never overlap. The
 * other way round, each screen calls the Talk host's `microphoneWanted` before it starts.
 */
object MicrophoneUser {
    /**
     * Wires [stop] to [lifecycle]'s `ON_STOP` and to Talk's start through [register] (the Talk
     * host's `stopsDictation`, absent without Talk). Returns what undoes both.
     */
    fun attach(lifecycle: Lifecycle, register: ((() -> Unit) -> () -> Unit)?, stop: () -> Unit): () -> Unit {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) stop() }
        lifecycle.addObserver(observer)
        val unregister = register?.invoke(stop)
        return {
            lifecycle.removeObserver(observer)
            unregister?.invoke()
        }
    }
}

/** [MicrophoneUser.attach] for the composition it is called in, with the screen's lifecycle and Talk. */
@Composable
fun StopsWithScreenAndTalk(stop: () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val talk = LocalTalk.current
    val latest = rememberUpdatedState(stop)
    DisposableEffect(lifecycle, talk) {
        val detach = MicrophoneUser.attach(lifecycle, talk?.let { host -> { stop: () -> Unit -> host.stopsDictation(stop) } }) { latest.value() }
        onDispose { detach() }
    }
}
