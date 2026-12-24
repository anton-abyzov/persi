package com.specwithcode.android

import com.specwithcode.android.ui.chat.ComposerRules
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The composer reads first and types on intent, as the iPhone's `ComposerBar` since #1987. */
class ComposerIntentTest {
    /** With nothing to send the mic stands where Send does; Stop and text take the slot back. */
    @Test fun theMicIsTheMainControlOnlyWithNothingToSend() {
        assertTrue(ComposerRules.micIsMain(hasMic = true, held = false, empty = true, showsStop = false))
        assertFalse(ComposerRules.micIsMain(hasMic = true, held = false, empty = false, showsStop = false), "text brings Send")
        assertFalse(ComposerRules.micIsMain(hasMic = true, held = false, empty = true, showsStop = true), "a run brings Stop")
        assertFalse(ComposerRules.micIsMain(hasMic = false, held = true, empty = true, showsStop = false), "no mic, no main mic")
    }

    /** A dictation begun in the main slot keeps it while words arrive and a reply starts. */
    @Test fun aDictationBegunThereKeepsTheSlotUntilItStops() {
        val held = ComposerRules.micHeld(listening = true, micIsMain = true)
        assertTrue(held)
        assertTrue(ComposerRules.micIsMain(hasMic = true, held = held, empty = false, showsStop = false), "words arrived")
        assertTrue(ComposerRules.micIsMain(hasMic = true, held = held, empty = true, showsStop = true), "a reply started")
        assertFalse(ComposerRules.micHeld(listening = true, micIsMain = false), "begun beside Send")
        assertFalse(ComposerRules.micHeld(listening = false, micIsMain = true), "stopped")
    }
}
