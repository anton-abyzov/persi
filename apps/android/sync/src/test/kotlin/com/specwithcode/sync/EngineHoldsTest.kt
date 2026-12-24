package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertFailsWith
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Port of the iPhone's `EngineHoldsTests`, same vectors: the engine stays up in the background while something holds it. */
class EngineHoldsTest {
    private fun make(): Pair<EngineHolds, MutableList<Boolean>> {
        val told = mutableListOf<Boolean>()
        return EngineHolds { told += it } to told
    }

    @Test fun scenePhasesAloneBehaveAsBefore() {
        val (holds, told) = make()
        holds.scene(true)
        holds.scene(null)
        holds.scene(false)
        holds.scene(true)
        assertEquals(listOf(true, false, true), told)
    }

    @Test fun aVoiceHoldKeepsTheEngineUpInTheBackground() {
        val (holds, told) = make()
        holds.scene(true)
        holds.hold("voice")
        holds.scene(false)
        assertTrue(holds.isActive)
        assertEquals(listOf(true), told)
        holds.release("voice")
        assertEquals(listOf(true, false), told)
    }

    @Test fun aLockedColdLaunchParksUntilAHoldOrTheForeground() {
        val (holds, told) = make()
        holds.park()
        assertEquals(listOf(false), told)
        holds.scene(true)
        assertEquals(listOf(false, true), told)
        holds.park()
        assertEquals(listOf(false, true), told, "Never parks a running foreground")
    }

    @Test fun aColdLaunchWithNoWindowConnectsForTheHold() {
        val (holds, told) = make()
        holds.hold("carplay")
        assertEquals(listOf(true), told)
        holds.release("carplay")
        assertEquals(listOf(true, false), told)
    }

    @Test fun theEngineClosesOnlyWhenTheLastHoldGoes() {
        val (holds, told) = make()
        holds.hold("voice")
        holds.hold("watch")
        holds.release("voice")
        assertEquals(listOf(true), told)
        holds.release("watch")
        assertEquals(listOf(true, false), told)
    }

    @Test fun releasingInTheForegroundKeepsTheEngineUp() {
        val (holds, told) = make()
        holds.scene(true)
        holds.hold("voice")
        holds.release("voice")
        assertEquals(listOf(true), told)
    }

    @Test fun anUnknownReleaseChangesNothing() {
        val (holds, told) = make()
        holds.scene(false)
        holds.release("never-held")
        assertEquals(listOf(false), told)
    }

    @Test fun unlockedHoldsGoWhenThePhoneStartsLocking() {
        val (holds, told) = make()
        holds.scene(false)
        assertTrue(holds.holdUnlocked("watch", locked = false))
        assertTrue(holds.holdUnlocked("watch-live", locked = false))
        holds.hold("voice")
        holds.protectedData(going = true)
        assertEquals(setOf("voice"), holds.holds, "A voice turn's hold stays")
        holds.release("voice")
        assertEquals(listOf(false, true, false), told)
        assertFalse(holds.holdUnlocked("watch", locked = false), "Not taken again while locking")
        assertFalse(holds.isActive)
        holds.protectedData(going = false)
        assertTrue(holds.holdUnlocked("watch", locked = false), "Unlocked again")
    }

    @Test fun anUnlockedHoldIsRefusedAndLetGoWhileLocked() {
        val holds = make().first
        holds.scene(false)
        assertTrue(holds.holdUnlocked("watch-live", locked = false))
        assertFalse(holds.holdUnlocked("watch-live", locked = true))
        assertTrue(holds.holds.isEmpty())
    }

    /** The voice hooks hold the engine from the turn's start to its end, around the app's own hooks. */
    @Test fun voiceHooksHoldTheEngineForTheWholeTurn() {
        val (holds, told) = make()
        val events = mutableListOf<String>()
        val hooks = holds.holdingVoice(VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" }))
        holds.scene(true)
        hooks.began()
        holds.scene(false)
        assertTrue(holds.isActive)
        assertEquals(listOf(true), told)
        hooks.ended()
        assertEquals(listOf("began", "ended"), events)
        assertEquals(listOf(true, false), told)
    }

    /** The app's own end throwing (the microphone service) still lets the engine go. */
    @Test fun theVoiceHoldGoesEvenWhenTheAppsEndThrows() {
        val (holds, told) = make()
        val hooks = holds.holdingVoice(VoiceTalk.Hooks(ended = { throw IllegalStateException("service already gone") }))
        hooks.began()
        assertEquals(setOf(EngineHolds.VOICE), holds.holds)
        assertFailsWith<IllegalStateException> { hooks.ended() }
        assertTrue(holds.holds.isEmpty(), "the voice hold was kept")
        assertEquals(listOf(true, false), told)
    }
}
