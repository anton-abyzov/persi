package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The microphone service is never stopped before it went to the foreground, and only it posts the notification. */
class VoiceServiceLifecycleTest {
    @Test fun aTurnThatEndsBeforeTheServiceStartedStopsItOnceInTheForeground() {
        val life = VoiceServiceLifecycle()
        assertTrue(life.begin(), "the service is asked to start")
        assertFalse(life.end(), "not stopped before startForeground")
        assertFalse(life.postsNotification)
        assertEquals(VoiceServiceLifecycle.Started.StopNow, life.startedForeground())
        assertEquals(VoiceServiceLifecycle.Stage.Idle, life.stage)
    }

    @Test fun aNormalTurnStaysInTheForegroundUntilItEnds() {
        val life = VoiceServiceLifecycle()
        assertTrue(life.begin())
        assertFalse(life.postsNotification, "the service posts its own first notification")
        assertEquals(VoiceServiceLifecycle.Started.Stay, life.startedForeground())
        assertTrue(life.postsNotification)
        assertTrue(life.end())
        assertFalse(life.postsNotification)
        assertFalse(life.end(), "ending twice stops nothing")
    }

    @Test fun aTurnThatBeginsAgainWhileStartingKeepsTheService() {
        val life = VoiceServiceLifecycle()
        assertTrue(life.begin())
        assertFalse(life.end())
        assertFalse(life.begin(), "the starting service is reused")
        assertEquals(VoiceServiceLifecycle.Started.Stay, life.startedForeground())
        assertTrue(life.postsNotification)
    }

    @Test fun aRefusedForegroundOwnsNoNotification() {
        val life = VoiceServiceLifecycle()
        life.begin()
        life.foregroundRefused()
        assertFalse(life.postsNotification, "no ongoing notification without a service")
        assertFalse(life.end())
        assertTrue(life.begin(), "the next turn tries again")
    }

    @Test fun aServiceTheSystemStoppedIsStartedAgainByTheNextTurn() {
        val life = VoiceServiceLifecycle()
        life.begin()
        life.startedForeground()
        life.destroyed()
        assertFalse(life.postsNotification)
        assertTrue(life.begin())
    }

    /** No microphone-type service starts without the microphone or from the background; a running one is reused. */
    @Test fun aServiceStartsOnlyWithTheMicrophoneAndTheAppInFront() {
        val life = VoiceServiceLifecycle()
        assertEquals(VoiceServiceLifecycle.Refusal.NoMicrophone, life.refusal(microphoneGranted = false, inFront = true))
        assertEquals(VoiceServiceLifecycle.Refusal.NotInFront, life.refusal(microphoneGranted = true, inFront = false))
        assertNull(life.refusal(microphoneGranted = true, inFront = true))
        assertTrue(life.begin())
        assertEquals(VoiceServiceLifecycle.Started.Stay, life.startedForeground())
        assertNull(life.refusal(microphoneGranted = true, inFront = false), "the service already in the foreground carries the next turn")
        assertEquals(VoiceServiceLifecycle.Refusal.NoMicrophone, life.refusal(microphoneGranted = false, inFront = false))
    }
}
