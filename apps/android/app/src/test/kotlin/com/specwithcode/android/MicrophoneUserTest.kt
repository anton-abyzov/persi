package com.specwithcode.android

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import com.specwithcode.android.app.voice.MicrophoneUser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** A screen's microphone (search dictation, a memo) stops when the app leaves the screen and before Talk starts. */
class MicrophoneUserTest {
    private class Screen : LifecycleOwner {
        val registry: LifecycleRegistry = LifecycleRegistry.createUnsafe(this)
        override val lifecycle: Lifecycle get() = registry
    }

    @Test
    fun leavingTheScreenAndStartingTalkStopTheMicrophoneUntilDetached() {
        val screen = Screen().apply { registry.currentState = Lifecycle.State.RESUMED }
        // The Talk host's stopsDictation list: Talk runs every stop in it before a turn.
        val talkStops = mutableListOf<() -> Unit>()
        val register: (() -> Unit) -> () -> Unit = { stop -> talkStops += stop; { talkStops.remove(stop) } }
        var stops = 0
        val detach = MicrophoneUser.attach(screen.lifecycle, register) { stops += 1 }

        talkStops.toList().forEach { it() }
        assertEquals("starting Talk stops it", 1, stops)

        screen.registry.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE)
        assertEquals("pausing alone keeps listening (a dialog over the screen)", 1, stops)
        screen.registry.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        assertEquals("leaving the app stops it", 2, stops)

        detach()
        assertTrue(talkStops.isEmpty())
        screen.registry.handleLifecycleEvent(Lifecycle.Event.ON_START)
        screen.registry.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        assertEquals("a closed finder or sheet is not stopped again", 2, stops)
    }
}
