package com.specwithcode.android

import android.content.res.Configuration
import com.specwithcode.android.ui.chat.ComposerFocusPolicy
import com.specwithcode.android.ui.chat.ComposerFocusReason
import com.specwithcode.android.ui.chat.ComposerKey
import com.specwithcode.android.ui.chat.ComposerKeyAction
import com.specwithcode.android.ui.chat.ComposerRules
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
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

    /**
     * As the iPhone's `ComposerBar`, where `onKeyPress` hears only a hardware keyboard: an Enter
     * an input method or accessibility service sends without the soft-keyboard flag still adds a
     * line, since it comes from the virtual keyboard device. A physical keyboard's Enter sends.
     */
    @Test fun onlyAPhysicalKeyboardsEnterCountsAsHardware() {
        val soft = android.view.KeyEvent.FLAG_SOFT_KEYBOARD
        val virtual = android.view.KeyCharacterMap.VIRTUAL_KEYBOARD
        assertTrue(ComposerRules.isSoftKey(soft, deviceId = 7, deviceIsVirtual = false), "flagged by the input method")
        assertTrue(ComposerRules.isSoftKey(0, deviceId = virtual, deviceIsVirtual = null), "sent through the input connection without the flag")
        assertTrue(ComposerRules.isSoftKey(0, deviceId = 12, deviceIsVirtual = true), "a virtual device")
        assertTrue(ComposerRules.isSoftKey(0, deviceId = 12, deviceIsVirtual = null), "a device Android does not know")
        assertFalse(ComposerRules.isSoftKey(0, deviceId = 7, deviceIsVirtual = false), "a physical keyboard")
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
     * The iPhone gives focus freely with a hardware keyboard because it raises no software one.
     * Android's "Show on-screen keyboard" keeps the software keyboard up beside a physical one, so
     * focus is then given as without one: not on open, not from a suggestion.
     */
    @Test fun showOnScreenKeyboardBesideAPhysicalOneCountsAsNoHardwareKeyboard() {
        val attached = ComposerFocusPolicy.hardwareKeyboard(Configuration.KEYBOARD_QWERTY, Configuration.HARDKEYBOARDHIDDEN_NO, showsSoftwareKeyboard = true)
        assertFalse(attached)
        assertFalse(ComposerFocusPolicy.focusesOnOpen(attached, inColumn = false, threadBeside = false))
        assertFalse(ComposerFocusPolicy.focusesOnSuggestion(attached))
        assertTrue(ComposerFocusPolicy.resignsOnReturn(awayMillis = 61_000, hasDraft = false, hardwareKeyboard = attached))
        assertEquals("show_ime_with_hard_keyboard", ComposerFocusPolicy.SHOW_IME_WITH_HARD_KEYBOARD)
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

    /** As the iPhone's `aRequestIsGrantedOnlyOnIntent`, row for row. */
    @Test fun aRequestIsGrantedOnlyOnIntent() {
        data class Row(val reason: ComposerFocusReason, val isEmpty: Boolean?, val wide: Boolean, val hardware: Boolean, val granted: Boolean)
        val rows = listOf(
            Row(ComposerFocusReason.NewChat, true, false, false, true),
            Row(ComposerFocusReason.NewChat, false, false, false, false), // Persi with history
            Row(ComposerFocusReason.NewChat, null, false, false, false), // history not known yet
            Row(ComposerFocusReason.NewChat, true, true, false, false), // a wide screen
            Row(ComposerFocusReason.NewChat, false, true, true, true),
            Row(ComposerFocusReason.ThreadLine, true, true, false, false),
            Row(ComposerFocusReason.ThreadLine, false, true, true, true),
        )
        for (row in rows) {
            assertEquals(row.granted, ComposerFocusPolicy.grants(row.reason, row.isEmpty, row.wide, row.hardware), row.toString())
        }
    }

    /** As the iPhone's `aHardwareKeyboardFocusesTheOpenedPaneOnly`. */
    @Test fun aHardwareKeyboardFocusesTheOpenedPaneOnly() {
        assertFalse(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard = false, inColumn = false, threadBeside = false))
        assertTrue(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard = true, inColumn = false, threadBeside = true))
        assertTrue(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard = true, inColumn = true, threadBeside = false))
        assertFalse(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard = true, inColumn = true, threadBeside = true))
    }

    /** Navigation puts the software keyboard away; unplugging a keyboard drops focus unless a draft waits. */
    @Test fun navigationAndUnpluggingPutTheKeyboardAway() {
        assertTrue(ComposerFocusPolicy.resignsOnNavigation(hardwareKeyboard = false))
        assertFalse(ComposerFocusPolicy.resignsOnNavigation(hardwareKeyboard = true))
        assertTrue(ComposerFocusPolicy.resignsOnDisconnect(hasDraft = false))
        assertFalse(ComposerFocusPolicy.resignsOnDisconnect(hasDraft = true))
    }

    /** As the iPhone's `ChatView.placeholder`: the coordinator beside a thread and a thread beside the sidebar name the machine. */
    @Test fun thePlaceholderNamesTheMachineWhereThatHelps() {
        val project = ChatTarget.Project(ProjectRef("m", "p"))
        val thread = ChatTarget.Thread(ThreadRef("m", "t"))
        assertEquals("Ask Persi anything…", ComposerRules.placeholder(ChatTarget.Aide(ProjectRef("m", "p")), running = false))
        assertEquals("Message the coordinator…", ComposerRules.placeholder(project, running = false))
        assertEquals("Message the coordinator on M4…", ComposerRules.placeholder(project, false, besideCoordinator = true, coordinatorChoices = 2, machine = "M4"))
        assertEquals("Message the coordinator…", ComposerRules.placeholder(project, false, besideCoordinator = true, coordinatorChoices = 1, machine = "M4"), "one machine needs no name")
        assertEquals("Message the coordinator…", ComposerRules.placeholder(project, false, besideCoordinator = false, coordinatorChoices = 2, machine = "M4"))
        assertEquals("Message the coordinator…", ComposerRules.placeholder(project, false, besideCoordinator = true, coordinatorChoices = 2, machine = ""))
        assertEquals("Work on M4", ComposerRules.placeholder(thread, false, machine = "M4", sidebarVisible = true))
        assertEquals("Message…", ComposerRules.placeholder(thread, false, machine = "M4", sidebarVisible = false))
        assertEquals("Message…", ComposerRules.placeholder(thread, false, machine = "", sidebarVisible = true))
        assertEquals("Queue a message…", ComposerRules.placeholder(thread, true, machine = "M4", sidebarVisible = true))
    }

    /** One error banner per failure, as the iPhone's `ChatView`: a send the chat already shows as its last error adds no second one. */
    @Test fun aFailedSendShowsOneErrorBanner() {
        assertNull(ComposerRules.sendFailureNotice(sessionError = "Usage limit reached", failure = "Usage limit reached"))
        assertEquals("Machine refused the message", ComposerRules.sendFailureNotice(sessionError = null, failure = "Machine refused the message"))
    }

    /** As the iPhone's `-SWCHardwareKeyboard YES|NO`: a UI test fixes the answer, anything else reads the phone. */
    @Test fun aTestCanFixWhetherAHardwareKeyboardIsAttached() {
        assertEquals(true, ComposerFocusPolicy.fixedHardwareKeyboard("yes"))
        assertEquals(false, ComposerFocusPolicy.fixedHardwareKeyboard("no"))
        assertNull(ComposerFocusPolicy.fixedHardwareKeyboard(null))
        assertNull(ComposerFocusPolicy.fixedHardwareKeyboard("maybe"))
    }
}
