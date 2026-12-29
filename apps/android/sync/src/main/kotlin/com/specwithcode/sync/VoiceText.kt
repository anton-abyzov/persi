package com.specwithcode.sync

import java.util.regex.Matcher
import java.util.regex.Pattern

/**
 * Fixes what dictation commonly gets wrong before the person sees it: the product's own words and
 * the names of their projects. The same terms as the desktop's product vocabulary
 * (`apps/desktop/src/voice/productVocabulary.ts`). Port of the iOS `HeardText`.
 */
object HeardText {
    /** Spoken forms and how they are written. Only forms that are not ordinary English by themselves. */
    internal val vocabulary: List<Pair<String, String>> = listOf(
        "spec with code" to "SpecWithCode", "specwithcode" to "SpecWithCode",
        "spec weave" to "SpecWeave", "spec wave" to "SpecWeave", "specweave" to "SpecWeave",
        "work trees" to "worktrees", "work tree" to "worktree",
        "v skill" to "vskill", "ultra code" to "Ultracode",
        "claude code" to "Claude Code", "codex" to "Codex", "github" to "GitHub", "git hub" to "GitHub",
        "mcp" to "MCP", "percy" to "Persi",
        // The same names as Russian dictation writes them.
        "перси" to "Persi", "спеквив" to "SpecWeave", "спек вив" to "SpecWeave", "спек уив" to "SpecWeave",
        "спеквизкод" to "SpecWithCode", "спек виз код" to "SpecWithCode", "спек визкод" to "SpecWithCode",
        "клод код" to "Claude Code", "кодекс" to "Codex", "гитхаб" to "GitHub", "гит хаб" to "GitHub",
    )

    /** The product's words as a recognizer should hear them. */
    val hints: List<String> = listOf(
        "SpecWithCode", "SpecWeave", "Persi", "coordinator", "increment", "worktree", "vskill", "Claude Code",
        "Codex", "Ultracode", "MCP", "GitHub", "pull request", "handoff", "TestFlight",
    )

    /** At most this many hints go to a recognizer. */
    const val MAX_HINTS = 80

    /**
     * The words a recognizer should know: [hints], then the person's own coordinator, project and
     * chat titles, without blanks or a second spelling of one word, at most [MAX_HINTS].
     */
    fun listeningHints(own: List<String>): List<String> {
        val seen = mutableSetOf<String>()
        return (hints + own).filter { it.isNotEmpty() && seen.add(it.lowercase()) }.take(MAX_HINTS)
    }

    /** [names] are the person's own coordinators and projects, spelled as the app spells them. */
    fun corrected(text: String, names: List<String> = emptyList()): String {
        var out = text.trim()
        // Longer phrases first, so "work trees" is not caught by "work tree".
        val own = names.map { it.trim(' ', '\t') }.filter { it.codePointCount(0, it.length) >= 3 }.map { it.lowercase() to it }
        for ((heard, written) in (own + vocabulary).sortedByDescending { it.first.codePointCount(0, it.first.length) }) {
            out = replacingWholeWords(heard, written, out)
        }
        return out
    }

    private fun replacingWholeWords(heard: String, written: String, text: String): String {
        val words = heard.split(" ").filter { it.isNotEmpty() }.map { Pattern.quote(it) }
        if (words.isEmpty()) return text
        // Spaces only between the words, and no hyphen, dot, slash or underscore beside them:
        // "work-tree" or "git-hub.key" is something the person spelled.
        val pattern = "(?<![\\p{L}\\p{N}._/-])" + words.joinToString("\\s+") + "(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])"
        val regex = Pattern.compile(pattern, Pattern.CASE_INSENSITIVE or Pattern.UNICODE_CASE)
        return regex.matcher(text).replaceAll(Matcher.quoteReplacement(written))
    }
}

/**
 * A reply as it is read aloud: the opening sentences, without what does not work by ear. Port of
 * the iOS `SpokenText`; the closing line names this phone, not an iPhone.
 */
object SpokenText {
    /** The Watch's brief limit on iPhone; the phone reads up to [PHONE_LIMIT]. */
    const val LIMIT = 320

    /** Read-aloud length on the phone, as the desktop's `speakableText` (VOICE_CALL_SPOKEN_CHARACTER_LIMIT). */
    const val PHONE_LIMIT = 700

    /** The limit when the person asked for detail (`WatchLimits.reply` on iPhone). */
    const val DETAIL_LIMIT = 4_000
    const val MORE = "The rest is on your phone."
    const val MORE_IN_RUSSIAN = "Остальное на телефоне."

    private val newline = Regex("\r\n|[\n\r\u000B\u000C\u0085\u2028\u2029]")
    private val url = Regex("https?://\\S+")

    private fun lines(text: String): List<String> = text.split(newline).filter { it.isNotEmpty() }

    private fun isCyrillic(codePoint: Int): Boolean = codePoint in 0x0400..0x04FF

    /** Letters as Foundation's `CharacterSet.letters` counts them: letters and marks. */
    private fun isLetter(codePoint: Int): Boolean = Character.isLetter(codePoint) || when (Character.getType(codePoint).toByte()) {
        Character.NON_SPACING_MARK, Character.ENCLOSING_MARK, Character.COMBINING_SPACING_MARK -> true
        else -> false
    }

    /**
     * Whether a reply is Russian: mostly Cyrillic, or opening in Cyrillic with a quarter of it. Link
     * addresses, code and table rows never decide it; product names stay Latin in a Russian sentence.
     * The system voice reads the reply in this language.
     */
    fun isRussian(text: String): Boolean {
        val prose = lines(text).filter { !it.trim().startsWith("|") }.joinToString("\n")
            .replace("(code block)", "")
            .replace(url, "")
        var letters = 0
        var cyrillic = 0
        var first: Int? = null
        var index = 0
        while (index < prose.length) {
            val codePoint = prose.codePointAt(index)
            if (isLetter(codePoint)) {
                if (first == null) first = codePoint
                letters += 1
                if (isCyrillic(codePoint)) cyrillic += 1
            }
            index += Character.charCount(codePoint)
        }
        val opensInCyrillic = first?.let(::isCyrillic) ?: false
        return cyrillic * 2 > letters || (opensInCyrillic && cyrillic * 4 >= letters)
    }

    /** The closing sentence in the reply's own script, so one voice reads it all. */
    internal fun more(text: String): String = if (isRussian(text)) MORE_IN_RUSSIAN else MORE

    /**
     * A voice message as the person said it: without the note for the agent that it carries at its
     * end, from any surface, in English or Russian.
     */
    fun withoutListeningNote(text: String): String = RoutedMessageDisplay.withoutListeningNote(text)

    private val rule = Regex("[-*_=`~\\s]{3,}")
    private val leadingMark = Regex("^(#{1,6}|>+|[-*+]|\\d{1,2}[.)])\\s+")
    private val checkbox = Regex("^\\[[ xX]\\]\\s+")
    private val link = Regex("!?\\[([^\\]]*)\\]\\([^)]*\\)")
    private val strongMarks = Regex("(\\*\\*|__|~~|`)")
    private val emphasis = Regex("(^|\\s)[*_]([^*_\\s][^*_]*)[*_](?=\\s|[.,!?:;]|$)")

    /**
     * A line without the marks a voice would read out as symbols: headings, list bullets, quotes,
     * emphasis, code ticks and link syntax (1886 AC-14).
     */
    fun withoutMarks(raw: String): String {
        // A rule or a code fence carries no words.
        if (rule.matches(raw) || raw.startsWith("```")) return ""
        var line = raw
        line = leadingMark.replace(line, "")
        line = checkbox.replace(line, "")
        line = link.replace(line) { it.groupValues[1] }
        line = strongMarks.replace(line, "")
        // A lone * or _ around a word is emphasis; inside a word (snake_case) it stays.
        line = emphasis.replace(line) { it.groupValues[1] + it.groupValues[2] }
        return line.trim(' ', '\t')
    }

    /**
     * Whole sentences up to [limit] characters. Code blocks and link addresses are left out; when
     * something was cut, the last sentence says where it is. A [question] asking for detail reads
     * up to [DETAIL_LIMIT].
     */
    fun forListening(reply: String, limit: Int = LIMIT, answering: String? = null): String {
        val max = if (answering?.let(::asksForDetail) == true) DETAIL_LIMIT else limit
        var cut = false
        val kept = mutableListOf<String>()
        // Words this adds are in the reply's language, so one voice reads it all.
        val russian = isRussian(reply)
        for (raw in lines(reply)) {
            var line = raw.trim()
            if (line == "(code block)") { cut = true; continue }
            // A table row does not work by ear.
            if (line.startsWith("|")) { cut = true; continue }
            if (line.startsWith("• ")) line = line.substring(2)
            line = withoutMarks(line)
            line = url.replace(line, if (russian) "ссылка" else "a link")
            if (line.isEmpty()) continue
            if (line.last() !in ".!?:;…") line += "."
            kept += line
        }
        val whole = kept.joinToString(" ")
        val more = more(whole)
        if (whole.length <= max) return if (cut && whole.isNotEmpty()) "$whole $more" else whole
        var spoken = ""
        for (sentence in sentences(whole)) {
            if (spoken.length + sentence.length + 1 > max) break
            spoken += if (spoken.isEmpty()) sentence else " $sentence"
        }
        // One sentence longer than the limit is cut at a word.
        if (spoken.isEmpty()) {
            val head = whole.take(max)
            val space = head.lastIndexOf(' ')
            spoken = (if (space >= 0) head.substring(0, space) else head) + "…"
        }
        return "$spoken $more"
    }

    internal fun sentences(text: String): List<String> {
        val out = mutableListOf<String>()
        val current = StringBuilder()
        for ((index, character) in text.withIndex()) {
            current.append(character)
            val next = if (index + 1 < text.length) text[index + 1] else ' '
            if (character in ".!?…" && next == ' ') {
                out += current.toString().trim(' ', '\t')
                current.clear()
            }
        }
        val rest = current.toString().trim(' ', '\t')
        if (rest.isNotEmpty()) out += rest
        return out
    }

    /**
     * Words that ask for the full answer: such a message goes without the listening note, so the
     * detail is not cut short again (1702 AC-07). The same phrases as `asksForDetail` in the
     * server's `spokenTurnNote.ts`.
     */
    val detailPhrases: List<String> = listOf(
        "tell me more", "more detail", "in detail", "full answer", "whole answer", "explain", "elaborate",
        "подробнее", "подробно", "расскажи больше", "объясни", "полный ответ",
    )

    fun asksForDetail(text: String): Boolean {
        val lowered = text.lowercase()
        return detailPhrases.any { it in lowered }
    }
}

/**
 * Which language the phone's own voice reads a reply in: among the person's languages, English
 * and Russian, as the iPhone's `SystemVoiceSpeaker.language(of:)` limits its recognizer. A
 * Russian reply is Russian; a reply in Latin letters is read in the person's first language
 * that writes in them, or in English when it reads as English or none of theirs does; anything
 * else in their first language.
 */
object SpokenLanguage {
    /** Languages that do not write in Latin letters, so a Latin reply is not theirs. */
    private val notLatin = setOf(
        "ru", "uk", "be", "bg", "sr", "mk", "kk", "ky", "mn", "tg", "el", "he", "iw", "yi", "ar", "fa", "ur", "ps",
        "hi", "bn", "ta", "te", "mr", "gu", "kn", "ml", "pa", "or", "ne", "si", "th", "lo", "km", "my", "ja", "zh",
        "ko", "ka", "hy", "am",
    )

    /** Short words that are English and rarely anything else. */
    private val englishWords = setOf(
        "the", "and", "is", "are", "was", "were", "you", "your", "this", "that", "with", "for", "have", "has",
        "what", "it's", "i'm", "there", "of", "to", "be", "will", "can", "not", "it", "on", "from", "need", "needs",
    )
    private val word = Regex("[\\p{L}']+")

    /** [preferred] are the phone's languages as BCP 47 tags, first is most preferred. Returns a language code. */
    fun of(text: String, preferred: List<String>): String {
        val own = preferred.map { it.substringBefore('-').substringBefore('_').lowercase() }.filter { it.isNotEmpty() }.distinct()
        if (SpokenText.isRussian(text)) return "ru"
        var letters = 0
        var latin = 0
        text.codePoints().forEach { point ->
            if (Character.isLetter(point)) {
                letters += 1
                if (Character.UnicodeScript.of(point) == Character.UnicodeScript.LATIN) latin += 1
            }
        }
        if (letters == 0 || latin * 2 < letters) return own.firstOrNull() ?: "en"
        val words = word.findAll(text.lowercase()).map { it.value }.toList()
        val english = words.count { it in englishWords }
        val latinOwn = own.firstOrNull { it !in notLatin }
        if (latinOwn == null || (words.isNotEmpty() && english * 8 >= words.size)) return "en"
        return latinOwn
    }
}

/**
 * The "Ask a question" shortcut, the Android side of the iPhone's `AskPersiQuestionIntent`: one
 * typed question to Persi, answered aloud like any other.
 */
object AskQuestion {
    /** The prompt, the iPhone intent's `requestValueDialog`. */
    const val PROMPT = "What would you like to ask Persi?"

    /** The words Persi is asked: trimmed and spelled as the app spells its names; null when empty, so the prompt asks again. */
    fun words(typed: String): String? = typed.trim().takeIf { it.isNotEmpty() }?.let { HeardText.corrected(it) }
}
