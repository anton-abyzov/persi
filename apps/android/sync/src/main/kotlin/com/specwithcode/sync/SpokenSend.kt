package com.specwithcode.sync

import com.specwithcode.wire.EnvironmentCapabilities
import com.specwithcode.wire.SpokenOrigin

/**
 * Words said aloud on the phone (1886). A machine reporting `spokenCoordinatorSend` gets the
 * words alone with [origin] beside them and adds a short-reply instruction to the turn itself. An
 * older machine, and any thread, gets the words with [note], the written note it has always read.
 * Port of the iOS `SpokenSend`.
 */
data class SpokenSend(
    val origin: SpokenOrigin,
    /** The written note; null when the person asked for the full answer. */
    val note: String?,
) {
    /** The text for a machine that reads the note from the message. */
    fun written(words: String): String = note?.let { "$words\n\n$it" } ?: words

    companion object {
        /** Said on the phone. */
        fun phone(words: String): SpokenSend {
            // Asked for more: the whole answer, with nothing that keeps it short (1702 AC-07).
            val detail = asksForDetail(words)
            val origin = SpokenOrigin(
                surface = "phone",
                locale = if (PhoneVoiceNote.isRussian(words)) "ru" else "en",
                reply = if (detail) SpokenOrigin.Reply.Full else SpokenOrigin.Reply.Short,
            )
            return SpokenSend(origin, if (detail) null else PhoneVoiceNote.note(words))
        }

        /** Whether this machine takes the words alone with `origin` beside them. */
        fun understood(capabilities: EnvironmentCapabilities?): Boolean = capabilities?.spokenCoordinatorSend == true

        /** The same phrases as `asksForDetail` in the server's `spokenTurnNote.ts`. */
        private val detailPhrases = listOf(
            "tell me more", "more detail", "in detail", "full answer", "whole answer", "explain", "elaborate",
            "подробнее", "подробно", "расскажи больше", "объясни", "полный ответ",
        )

        /** Words that ask for the full answer: such a message goes without the listening note. */
        fun asksForDetail(text: String): Boolean {
            val lowered = text.lowercase()
            return detailPhrases.any { it in lowered }
        }
    }
}

/**
 * The note for Persi added to words said by voice on the phone, so the answer is short enough to
 * listen to. Only a machine that does not report `spokenCoordinatorSend`, or a thread, gets it.
 * The text is byte for byte the phone note the server strips (`LEGACY_LISTENING_NOTES` in
 * `spokenTurnNote.ts`), which names the phone surface that way.
 */
object PhoneVoiceNote {
    const val ENGLISH = "(Sent by voice from iPhone. Answer first in two or three short sentences that work read aloud; " +
        "give detail only when asked. To find a thread or project, search for it, then name the best match or ask one clarifying question.)"
    const val RUSSIAN = "(Сказано голосом с iPhone. Сначала ответь двумя-тремя короткими фразами, которые удобно слушать; " +
        "подробности давай, только когда попросят. Если просят найти тред или проект, найди его и назови лучшее совпадение или задай один уточняющий вопрос.)"

    fun note(words: String): String = if (isRussian(words)) RUSSIAN else ENGLISH

    /** Mostly Cyrillic letters. */
    fun isRussian(words: String): Boolean {
        var letters = 0
        var cyrillic = 0
        var index = 0
        while (index < words.length) {
            val codePoint = words.codePointAt(index)
            if (Character.isLetter(codePoint)) {
                letters += 1
                if (codePoint in 0x0400..0x04FF) cyrillic += 1
            }
            index += Character.charCount(codePoint)
        }
        return cyrillic * 2 > letters
    }
}
