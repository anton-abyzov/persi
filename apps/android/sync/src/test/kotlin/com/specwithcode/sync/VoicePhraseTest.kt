package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** When a Talk phrase ends, and what a recognizer error does to it. Port of the iOS listener's timing. */
class VoicePhraseTest {
    @Test fun aSlowStartIsNotTakenForSilence() {
        val phrase = VoicePhrase(startedAt = 1_000)
        assertFalse(phrase.isOver(1_000 + 5_999))
        assertTrue(phrase.isOver(1_000 + 6_000))
    }

    @Test fun thePhraseEndsOneAndAHalfSecondsAfterTheLastNewWords() {
        val phrase = VoicePhrase(startedAt = 0)
        phrase.words("What", 500)
        phrase.words("What needs", 1_200)
        assertFalse(phrase.isOver(2_699))
        // The same words again are not new words.
        phrase.words("What needs ", 2_000)
        assertTrue(phrase.isOver(2_700))
        assertEquals("What needs", phrase.heard)
    }

    @Test fun aPhraseNeverRunsPastThirtySeconds() {
        val phrase = VoicePhrase(startedAt = 0)
        var now = 0L
        var words = ""
        while (now < 29_500) {
            now += 1_000
            words += " word"
            phrase.words(words, now)
        }
        assertEquals(30_000, phrase.deadline)
    }

    @Test fun recognizerErrorsKeepWhatWasHeardAndSayWhyOtherwise() {
        assertEquals(VoiceRecognizerOutcome.Heard(""), VoiceRecognizerOutcome.of(VoiceRecognizerError.Silence, "", onDevice = true))
        assertEquals(VoiceRecognizerOutcome.Heard("Hello"), VoiceRecognizerOutcome.of(VoiceRecognizerError.Other, "Hello", onDevice = false))
        assertEquals(
            VoiceRecognizerOutcome.Refused(VoiceListenException.Reason.Unavailable),
            VoiceRecognizerOutcome.of(VoiceRecognizerError.Other, "", onDevice = false),
        )
        assertEquals(
            VoiceRecognizerOutcome.Refused(VoiceListenException.Reason.NotAllowed),
            VoiceRecognizerOutcome.of(VoiceRecognizerError.NotAllowed, "Hello", onDevice = true),
        )
        assertEquals(VoiceRecognizerOutcome.TrySystemRecognizer, VoiceRecognizerOutcome.of(VoiceRecognizerError.Language, "", onDevice = true))
        assertEquals(
            VoiceRecognizerOutcome.Refused(VoiceListenException.Reason.Unavailable),
            VoiceRecognizerOutcome.of(VoiceRecognizerError.Language, "", onDevice = false),
        )
    }

    /** A network, server or audio error after listening started ends the phrase silently with what was heard (iPhone parity). */
    @Test fun aRecognizerLostAfterStartEndsSilently() {
        assertEquals(VoiceRecognizerOutcome.Heard(""), VoiceRecognizerOutcome.of(VoiceRecognizerError.Lost, "", onDevice = false))
        assertEquals(VoiceRecognizerOutcome.Heard("Hello"), VoiceRecognizerOutcome.of(VoiceRecognizerError.Lost, "Hello", onDevice = true))
    }
}
