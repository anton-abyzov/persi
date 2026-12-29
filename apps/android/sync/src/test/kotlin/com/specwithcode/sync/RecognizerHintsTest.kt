package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Round 4, R1: the person's own titles go only to a recognizer on this phone or to their own
 * computer; a system recognizer, which may use the network, gets the product's words only.
 */
class RecognizerHintsTest {
    private val personal = listOf("Persi", "Acme merger plan", "Payroll fix for Dana", "studio-mini")

    /** What Talk hands the recognizer: the product's words, then Persi's seat, projects and chats. */
    private val talkHints = HeardText.listeningHints(personal)

    @Test fun theOnDeviceRecognizerHearsThePersonsTitles() {
        val hints = RecognizerHints.forRecognizer(RecognizerKind.OnDevice, talkHints)
        assertEquals(talkHints, hints)
        assertTrue("Acme merger plan" in hints && "Payroll fix for Dana" in hints && "studio-mini" in hints)
    }

    @Test fun thePersonsOwnComputerHearsThePersonsTitles() {
        assertEquals(talkHints, RecognizerHints.forRecognizer(RecognizerKind.OwnComputer, talkHints))
    }

    @Test fun aSystemRecognizerHearsTheProductsWordsOnly() {
        val hints = RecognizerHints.forRecognizer(RecognizerKind.System, talkHints)
        assertEquals(HeardText.hints, hints)
        for (title in personal.drop(1)) assertTrue(title !in hints, "$title went to the system recognizer")
    }

    /** The on-device recognizer lacks the language: the retry with the system service gets the product's words only. */
    @Test fun theLanguageFallbackToTheSystemRecognizerDropsThePersonsTitles() {
        val first = RecognizerKind.android(onDevice = true)
        assertEquals(RecognizerKind.OnDevice, first)
        assertTrue("Acme merger plan" in RecognizerHints.forRecognizer(first, talkHints))
        assertEquals(VoiceRecognizerOutcome.TrySystemRecognizer, VoiceRecognizerOutcome.of(VoiceRecognizerError.Language, "", onDevice = true))
        val retry = RecognizerKind.android(onDevice = false)
        assertEquals(RecognizerKind.System, retry)
        val hints = RecognizerHints.forRecognizer(retry, talkHints)
        for (title in personal.drop(1)) assertTrue(title !in hints, "$title went to the system recognizer on the retry")
    }

    /** Dictation's fixed words are product words: the system recognizer keeps all of them. */
    @Test fun dictationsProductWordsReachEitherRecognizer() {
        val dictation = listOf("Persi", "SpecWeave", "SpecWithCode", "coordinator", "increment")
        assertEquals(dictation, RecognizerHints.forRecognizer(RecognizerKind.System, dictation))
        assertEquals(dictation, RecognizerHints.forRecognizer(RecognizerKind.OnDevice, dictation))
    }

    /** A title spelled like a product word is still only the product word. */
    @Test fun aTitleThatOnlyRepeatsAProductWordIsKeptAsThatWord() {
        val hints = RecognizerHints.forRecognizer(RecognizerKind.System, listOf("github", "My GitHub notes"))
        assertEquals(listOf("github"), hints)
    }

    @Test fun noRecognizerGetsMoreThanTheLimit() {
        val many = (1..200).map { "Project $it" }
        assertEquals(HeardText.MAX_HINTS, RecognizerHints.forRecognizer(RecognizerKind.OnDevice, many).size)
        assertTrue(RecognizerHints.forRecognizer(RecognizerKind.System, many).isEmpty())
    }
}
