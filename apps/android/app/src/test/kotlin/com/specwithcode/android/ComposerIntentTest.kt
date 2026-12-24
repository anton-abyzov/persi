package com.specwithcode.android

import android.content.res.Configuration
import com.specwithcode.android.ui.chat.ComposerFocusPolicy
import com.specwithcode.android.ui.chat.ComposerKey
import com.specwithcode.android.ui.chat.ComposerKeyAction
import com.specwithcode.android.ui.chat.ComposerRules
import kotlin.test.Test
import kotlin.test.assertEquals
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

    /**
     * A hardware keyboard: Enter sends, Shift+Enter adds a line, Ctrl or Meta+Enter is the
     * iPhone's Command+Return, other chords are left to the field, and Escape leaves the field. A
     * software keyboard's Enter adds a line.
     */
    @Test fun hardwareEnterSendsAndEscapeLeavesTheField() {
        fun enter(shift: Boolean = false, ctrl: Boolean = false, alt: Boolean = false, meta: Boolean = false, soft: Boolean = false) =
            ComposerRules.keyAction(ComposerKey.Enter, shift, ctrl, alt, meta, soft)
        assertEquals(ComposerKeyAction.Send, enter())
        assertEquals(ComposerKeyAction.None, enter(shift = true))
        assertEquals(ComposerKeyAction.Send, enter(ctrl = true))
        assertEquals(ComposerKeyAction.Send, enter(meta = true))
        assertEquals(ComposerKeyAction.None, enter(alt = true), "Option+Return is not a chord the iPhone sends on")
        assertEquals(ComposerKeyAction.None, enter(ctrl = true, shift = true))
        assertEquals(ComposerKeyAction.None, enter(ctrl = true, meta = true))
        assertEquals(ComposerKeyAction.None, enter(soft = true), "the software Enter adds a line")
        assertEquals(ComposerKeyAction.LeaveField, ComposerRules.keyAction(ComposerKey.Escape, shift = false, ctrl = false, alt = false, meta = false))
        assertEquals(ComposerKeyAction.None, ComposerRules.keyAction(ComposerKey.Other, shift = false, ctrl = false, alt = false, meta = false))
    }

    /** A suggestion fills the draft; the next tap is Send, so only a hardware keyboard takes focus. */
    @Test fun aSuggestionFocusesTheFieldOnlyWithAHardwareKeyboard() {
        assertFalse(ComposerFocusPolicy.focusesOnSuggestion(hardwareKeyboard = false))
        assertTrue(ComposerFocusPolicy.focusesOnSuggestion(hardwareKeyboard = true))
        assertTrue(ComposerFocusPolicy.hardwareKeyboard(Configuration.KEYBOARD_QWERTY, Configuration.HARDKEYBOARDHIDDEN_NO))
        assertFalse(ComposerFocusPolicy.hardwareKeyboard(Configuration.KEYBOARD_QWERTY, Configuration.HARDKEYBOARDHIDDEN_YES), "folded away")
        assertFalse(ComposerFocusPolicy.hardwareKeyboard(Configuration.KEYBOARD_NOKEYS, Configuration.HARDKEYBOARDHIDDEN_NO))
    }

    /**
     * As the iPhone's `onlyALongAbsenceWithNothingTypedReturnsToReading`: a dictation keyboard
     * leaves for its own app for a moment, and that return must find the keyboard still up. So
     * must a return to a draft.
     */
    @Test fun onlyALongAbsenceWithNothingTypedReturnsToReading() {
        assertEquals(60_000L, ComposerFocusPolicy.AWAY_LIMIT_MILLIS)
        assertTrue(ComposerFocusPolicy.resignsOnReturn(awayMillis = 61_000, hasDraft = false, hardwareKeyboard = false))
        assertFalse(ComposerFocusPolicy.resignsOnReturn(awayMillis = 5_000, hasDraft = false, hardwareKeyboard = false))
        assertFalse(ComposerFocusPolicy.resignsOnReturn(awayMillis = 600_000, hasDraft = true, hardwareKeyboard = false))
        assertFalse(ComposerFocusPolicy.resignsOnReturn(awayMillis = 600_000, hasDraft = false, hardwareKeyboard = true))
    }
}
