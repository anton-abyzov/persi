package com.specwithcode.android

import com.specwithcode.android.app.voice.MicrophoneFeature
import com.specwithcode.android.app.voice.MicrophoneFeature.TalkLink
import com.specwithcode.android.ui.chat.ComposerRules
import com.specwithcode.android.ui.voice.TalkTaps
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A device without a microphone installs Persi; nothing on it offers to listen. */
class MicrophoneFeatureTest {
    @Test fun talkIsOfferedOnlyWhereATurnCanHear() {
        assertTrue(MicrophoneFeature.talkShown(available = true, needsMicrophone = true, hasMicrophone = true, isRunning = false))
        assertFalse(MicrophoneFeature.talkShown(available = true, needsMicrophone = true, hasMicrophone = false, isRunning = false), "no microphone, no Talk button")
        // Sample data hears scripted words, so its Talk needs no microphone.
        assertTrue(MicrophoneFeature.talkShown(available = true, needsMicrophone = false, hasMicrophone = false, isRunning = false))
        assertFalse(MicrophoneFeature.talkShown(available = false, needsMicrophone = true, hasMicrophone = true, isRunning = false), "Persi not set up")
    }

    /** "What needs me" or "Ask a question" on a device without a microphone: Persi reads the answer aloud. */
    @Test fun aQuestionReadAloudWithoutAMicrophoneCanStillBeStopped() {
        // The Talk buttons stay while the turn runs, so the person can stop the speech.
        assertTrue(MicrophoneFeature.talkShown(available = true, needsMicrophone = true, hasMicrophone = false, isRunning = true), "a running turn keeps its button")
        assertFalse(MicrophoneFeature.talkShown(available = false, needsMicrophone = true, hasMicrophone = false, isRunning = true), "Persi not set up")
        // The button beside Persi's row stops the turn rather than open a microphone that is not there.
        fun tap(isRunning: Boolean, canListen: Boolean): String {
            var did = ""
            TalkTaps.talkButton(isRunning, canListen, stop = { did = "stop" }) { did = "talk" }
            return did
        }
        val noMicrophone = MicrophoneFeature.canListen(needsMicrophone = true, hasMicrophone = false)
        assertFalse(noMicrophone)
        assertEquals("stop", tap(isRunning = true, canListen = noMicrophone))
        // With a microphone the turn's own tap rules apply, as before.
        assertEquals("talk", tap(isRunning = true, canListen = true))
        assertEquals("talk", tap(isRunning = false, canListen = true))
        // The composer's control ends a running turn in every case.
        var composer = ""
        TalkTaps.composer(isRunning = true, stop = { composer = "stop" }) { composer = "talk" }
        assertEquals("stop", composer)
    }

    @Test fun aTalkLinkOrShortcutSaysWhyOnADeviceWithoutAMicrophone() {
        assertEquals(TalkLink.Start, MicrophoneFeature.talkLink(needsMicrophone = true, hasMicrophone = true))
        assertEquals(TalkLink.Missing, MicrophoneFeature.talkLink(needsMicrophone = true, hasMicrophone = false))
        assertEquals(TalkLink.Start, MicrophoneFeature.talkLink(needsMicrophone = false, hasMicrophone = false))
        // The message names what is missing and what still works, and says Persi.
        assertTrue("microphone" in MicrophoneFeature.MISSING, MicrophoneFeature.MISSING)
        assertTrue("Persi" in MicrophoneFeature.MISSING, MicrophoneFeature.MISSING)
    }

    @Test fun withoutAMicrophoneTheComposerOffersSendInTheMicsPlace() {
        assertFalse(ComposerRules.micIsMain(hasMic = false, held = false, empty = true, showsStop = false))
    }
}
