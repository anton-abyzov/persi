package com.specwithcode.sync

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Port of the iOS `VoiceTextTests`, `DetailRequestTests` and `PhoneVoiceNoteTests`, with the same vectors. */
class VoiceTextTest {
    private val more = SpokenText.MORE

    @Test fun detailRequestReadsPastBothWatchAndPhoneBriefLimits() {
        val reply = "Registration now waits for the device token. ".repeat(24) + "The next push succeeds."
        assertEquals(reply, SpokenText.forListening(reply, answering = "Tell me more"))
        assertEquals(reply, SpokenText.forListening(reply, limit = 700, answering = "Расскажи подробнее"))
        assertTrue(SpokenText.forListening(reply, answering = "What needs me?").endsWith(more))
    }

    @Test fun productWordsAreSpelledRight() {
        assertEquals("ask Persi to open a worktree in SpecWeave", HeardText.corrected("ask percy to open a work tree in spec weave"))
        assertEquals("SpecWithCode and SpecWeave use two worktrees", HeardText.corrected("Spec with code and spec wave use two work trees"))
        assertEquals("run Ultracode with Codex over MCP on GitHub", HeardText.corrected("run ultra code with codex over mcp on git hub"))
    }

    @Test fun ordinaryWordsAreLeftAlone() {
        assertEquals("the homework tree is specific, not codexes", HeardText.corrected("the homework tree is specific, not codexes"))
        assertEquals("keep my words", HeardText.corrected("  keep my words  "))
    }

    @Test fun projectNamesTakeTheAppsSpelling() {
        assertEquals("tell Field Notes app to ship", HeardText.corrected("tell field notes app to ship", listOf("Field Notes app", "EasyChamp")))
        assertEquals("how is EasyChamp doing", HeardText.corrected("how is easychamp doing", listOf("EasyChamp")))
        // Two-letter names are too short to match safely.
        assertEquals("go to it", HeardText.corrected("go to it", listOf("IT")))
    }

    @Test fun russianPassesThroughWithProductWordsFixed() {
        assertEquals("спроси Persi что с SpecWeave", HeardText.corrected("спроси percy что с spec weave"))
    }

    @Test fun namesWithRegexCharactersAreSafe() {
        assertEquals("open C++ (New) now", HeardText.corrected("open c++ (new) now", listOf("C++ (New)")))
        assertEquals("price is $1", HeardText.corrected("price is $1", listOf("$1 Shop")))
    }

    @Test fun aShortReplyIsReadWhole() {
        assertEquals("Three threads are working. One needs you.", SpokenText.forListening("Three threads are working.\nOne needs you"))
        assertEquals("", SpokenText.forListening(""))
    }

    @Test fun codeAndLinksAreNotReadOut() {
        val reply = "Done\n\n(code block)\n\n• see https://example.com/run/1 for the log"
        assertEquals("Done. see a link for the log. $more", SpokenText.forListening(reply))
    }

    @Test fun aLongReplyStopsAtASentence() {
        val sentence = "This sentence is exactly long enough to count."
        val reply = List(20) { sentence }.joinToString(" ")
        assertEquals("$sentence $sentence $more", SpokenText.forListening(reply, limit = 100))
    }

    @Test fun oneEndlessSentenceIsCutAtAWord() {
        val spoken = SpokenText.forListening("word ".repeat(200), limit = 42)
        assertTrue(spoken.endsWith("… $more"))
        assertTrue(spoken.length < 42 + more.length + 4)
        assertFalse(spoken.contains("wor…"))
    }

    @Test fun whatThePersonSpelledWithHyphensOrDotsIsLeftAlone() {
        assertEquals("Open work-tree and remove the literal git-hub key", HeardText.corrected("Open work-tree and remove the literal git-hub key"))
        assertEquals("edit codex.toml in spec-weave/config", HeardText.corrected("edit codex.toml in spec-weave/config"))
        assertEquals("ask Codex. Then stop", HeardText.corrected("ask codex. Then stop"))
    }

    @Test fun tableRowsAreNotReadOut() {
        val spoken = SpokenText.forListening("Here is the status.\n| Project | State |\n|---|---|\n| SpecWeave | green |")
        assertFalse(spoken.contains("|"))
        assertEquals("Here is the status. The rest is on your phone.", spoken)
    }

    @Test fun aRussianReplyEndsInRussian() {
        assertEquals("Готово. Остальное на телефоне.", SpokenText.forListening("Готово.\n(code block)"))
        assertTrue(PhoneVoiceNote.note("Что сейчас запущено?").startsWith("(Сказано"))
        assertEquals(PhoneVoiceNote.ENGLISH, PhoneVoiceNote.note("What is running?"))
    }

    @Test fun russianNamesAreSpelledAsTheAppSpellsThem() {
        assertEquals("спроси у Persi про SpecWeave и SpecWithCode", HeardText.corrected("спроси у перси про спеквив и спек виз код"))
    }

    @Test fun aLinkInARussianReplyIsNamedInRussian() {
        assertEquals("Готово, смотри ссылка.", SpokenText.forListening("Готово, смотри https://example.com/x"))
    }

    @Test fun codeTablesAndNamesDoNotMakeARussianReplyEnglish() {
        assertEquals("Готово: ссылка. Остальное на телефоне.", SpokenText.forListening("Готово: https://example.com/a\n(code block)"))
        assertEquals("Готово. Остальное на телефоне.", SpokenText.forListening("Готово.\n| Project | State |\n|---|---|\n| SpecWeave | green |"))
        assertTrue(SpokenText.isRussian("Спроси Persi про SpecWithCode"))
        assertFalse(SpokenText.isRussian("Ask Persi about the word привет"))
        assertEquals(
            "Done. The label says Привет мир. The rest is on your phone.",
            SpokenText.forListening("Done. The label says Привет мир.\n(code block)"),
        )
    }

    @Test fun detailRequestsAreRecognized() {
        for (words in listOf("Tell me more", "Give me the full answer", "Explain the release failure", "Расскажи подробнее", "more detail please")) {
            assertTrue(SpokenText.asksForDetail(words), words)
        }
        for (words in listOf("What needs me?", "What is going on with the release?", "Find the notifications thread")) {
            assertFalse(SpokenText.asksForDetail(words), words)
        }
    }

    @Test fun marksAVoiceWouldReadAsSymbolsAreLeftOut() {
        val reply = """
            ## Board status
            - **3 items** are idle, see [the board](https://example.com/board).
            1. `release_build` is _green_.
            > Nothing needs you.
            ---
            ```
        """.trimIndent()
        assertEquals(
            "Board status. 3 items are idle, see the board. release_build is green. Nothing needs you.",
            SpokenText.forListening(reply, limit = 700),
        )
        assertEquals("2 * 3 = 6 and a_b_c stay", SpokenText.withoutMarks("2 * 3 = 6 and a_b_c stay"))
    }

    @Test fun aVoiceMessageShowsOnlyThePersonsWords() {
        val watch = "(Sent by voice from Apple Watch. Answer first in two or three short sentences that work read aloud; " +
            "give detail only when asked. To find a thread or project, search for it, then name the best match or ask one clarifying question.)"
        assertEquals("How many items are idle?", SpokenText.withoutListeningNote("How many items are idle?\n\n$watch"))
        assertEquals("Is it green?", SpokenText.withoutListeningNote("Is it green?\n\n" + PhoneVoiceNote.ENGLISH))
        assertEquals("Что нового?", SpokenText.withoutListeningNote("Что нового?\n\n" + PhoneVoiceNote.note("Что нового?")))
        assertEquals("Typed (with a note in brackets).", SpokenText.withoutListeningNote("Typed (with a note in brackets)."))
    }

    @Test fun theNoteFollowsTheLanguage() {
        assertEquals(PhoneVoiceNote.ENGLISH, PhoneVoiceNote.note("what is running"))
        assertEquals(PhoneVoiceNote.RUSSIAN, PhoneVoiceNote.note("что сейчас работает"))
    }

    /** The recognizer gets the product's words first, then the person's titles, once each and at most 80. */
    @Test fun listeningHintsKeepTheProductWordsFirstAndDropRepeats() {
        val hints = HeardText.listeningHints(listOf("Persi", "", "Recipe app", "recipe APP") + List(100) { "Project $it" })
        assertEquals(HeardText.hints, hints.take(HeardText.hints.size))
        assertEquals(1, hints.count { it.equals("persi", ignoreCase = true) })
        assertEquals(1, hints.count { it.equals("recipe app", ignoreCase = true) })
        assertEquals(HeardText.MAX_HINTS, hints.size)
    }

    /** The system voice reads a reply in its own language among the phone's, English and Russian, not just the phone's language. */
    @Test fun theSystemVoiceReadsTheRepliesLanguage() {
        // A Russian phone hears an English reply in English.
        assertEquals("en", SpokenLanguage.of("Two threads need you. The release is waiting for approval.", listOf("ru-RU")))
        assertEquals("ru", SpokenLanguage.of("Два потока ждут тебя.", listOf("en-US")))
        // A French phone with a French reply stays French; an English reply is English.
        assertEquals("fr", SpokenLanguage.of("Deux fils attendent votre réponse, rien d'autre.", listOf("fr-FR", "en-US")))
        assertEquals("en", SpokenLanguage.of("The build is green and the release is ready for you.", listOf("fr-FR")))
        // A Japanese reply on a Japanese phone stays Japanese.
        assertEquals("ja", SpokenLanguage.of("リリースの準備ができました。", listOf("ja-JP")))
        assertEquals("en", SpokenLanguage.of("", emptyList()))
    }

    /** The iPhone's AskPersiQuestionIntent: trimmed, an empty question asks again, and the words are spelled as the app spells them. */
    @Test fun aTypedQuestionIsTrimmedCorrectedAndNeverEmpty() {
        assertEquals(null, AskQuestion.words(""))
        assertEquals(null, AskQuestion.words("  \n "))
        assertEquals("Where is the SpecWeave thread?", AskQuestion.words("  Where is the spec weave thread?\n"))
        assertEquals("What would you like to ask Persi?", AskQuestion.PROMPT)
    }
}
