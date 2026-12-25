package com.specwithcode.android

import com.specwithcode.android.app.voice.MicrophoneFeature
import com.specwithcode.android.app.voice.MicrophoneFeature.TalkLink
import com.specwithcode.android.ui.chat.ComposerRules
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** A device without a microphone installs Persi; nothing on it offers to listen. */
class MicrophoneFeatureTest {
    @Test fun talkIsOfferedOnlyWhereATurnCanHear() {
        assertTrue(MicrophoneFeature.talkShown(available = true, needsMicrophone = true, hasMicrophone = true))
        assertFalse(MicrophoneFeature.talkShown(available = true, needsMicrophone = true, hasMicrophone = false), "no microphone, no Talk button")
        // Sample data hears scripted words, so its Talk needs no microphone.
        assertTrue(MicrophoneFeature.talkShown(available = true, needsMicrophone = false, hasMicrophone = false))
        assertFalse(MicrophoneFeature.talkShown(available = false, needsMicrophone = true, hasMicrophone = true), "Persi not set up")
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
