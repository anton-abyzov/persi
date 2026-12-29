package com.specwithcode.sync

import java.text.Normalizer
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

/** A span of time, both ends included. */
data class TimeWindow(val start: Instant, val end: Instant) {
    operator fun contains(instant: Instant): Boolean = !instant.isBefore(start) && !instant.isAfter(end)
}

/**
 * Reads a finder query the way a person means it, typed or spoken: "the thread where we fixed
 * the iPhone notifications last week" looks for threads about fixing iPhone notifications from
 * last week.
 *
 * A Kotlin mirror of `packages/shared/src/meaningfulSearch.ts` and the iPhone's
 * `MeaningSearch.swift`: the same stop words, synonym groups, stemmer, time phrases and match
 * threshold. Change them together.
 */
data class MeaningQuery(
    /** Stemmed terms, at most eight. */
    val terms: List<String>,
    /** The span a time phrase names, widened a little, if the query has one. */
    val window: TimeWindow?,
) {
    constructor(query: String, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()) :
        this(MeaningSearch.terms(query), MeaningSearch.timeWindow(query, now, zone))

    /** Worth a meaning pass. One or two typed letters only narrow by exact match. */
    val isMeaningful: Boolean get() = window != null || terms.isNotEmpty()

    /** How many terms some word of the texts starts with (stems and synonyms included). */
    fun matchedTerms(texts: List<String>): Int {
        val words = texts.flatMap { MeaningSearch.words(MeaningSearch.fold(it)) }.toSet()
        return terms.count { MeaningSearch.matches(it, words) }
    }

    /** All of one or two terms, otherwise half rounded up: a spoken sentence rarely repeats every word it uses. */
    val requiredMatches: Int get() = if (terms.size <= 2) terms.size else (terms.size + 1) / 2
}

object MeaningSearch {
    private const val MAX_TERMS = 8

    /** Words that describe the request rather than its subject. */
    private val stopWords: Set<String> = setOf(
        "a", "about", "after", "again", "all", "also", "am", "an", "and", "any", "are", "around", "as", "at",
        "be", "been", "before", "being", "but", "by", "can", "chat", "chats", "could", "conversation",
        "conversations", "did", "discuss", "discussed", "discussing", "discussion", "do", "does", "doing",
        "done", "for", "from", "get", "go", "got", "had", "has", "have", "he", "her", "here", "him", "his",
        "how", "i", "if", "in", "into", "is", "it", "its", "just", "like", "look", "looking", "me",
        "mentioned", "my", "of", "on", "one", "ones", "open", "or", "our", "out", "please", "project",
        "projects", "remember", "she", "show", "so", "some", "something", "stuff", "talk", "talked",
        "talking", "that", "the", "their", "them", "then", "there", "these", "they", "thing", "things",
        "this", "thread", "threads", "those", "to", "up", "us", "was", "we", "were", "what", "when", "where",
        "which", "while", "who", "why", "with", "work", "worked", "working", "would", "you", "your", "find",
        "session", "sessions", "said", "asked", "ask", "tell", "told", "want", "wanted", "need", "needed",
        "let", "lets", "let's", "we're", "we've", "i'm", "i've", "it's", "that's", "there's", "where's",
        "what's", "um", "uh", "okay", "ok", "hey",
    )

    /** Word roots matched as word prefixes; roots under three characters and [wholeWordRoots] must match a whole word. */
    private val synonymGroups: List<List<String>> = listOf(
        listOf("fix", "bug", "repair", "resolv", "patch", "broke", "issue"),
        listOf("notif", "alert", "toast", "popup", "banner"),
        listOf("iphone", "ios", "mobile", "phone"),
        listOf("error", "crash", "fail", "exception"),
        listOf("deploy", "release", "ship", "rollout", "publish"),
        listOf("test", "vitest", "e2e"),
        listOf("docs", "documentation", "readme"),
        listOf("login", "signin", "auth", "credential", "password"),
        listOf("search", "lookup", "quer", "finder"),
        listOf("voice", "speech", "dictat", "microphone", "mic", "transcri"),
        listOf("slow", "perf", "latency", "lag", "speed"),
        listOf("delet", "remov"),
        listOf("updat", "upgrad", "bump"),
        listOf("database", "db", "sqlite", "sql", "postgres"),
        listOf("payment", "billing", "invoice", "stripe", "subscription"),
        listOf("video", "reel", "clip"),
        listOf("build", "compil"),
        listOf("merg", "pr", "pull"),
        listOf("screenshot", "capture"),
        listOf("mac", "macos", "desktop"),
    )

    /** Roots matched only as whole words (a plural "s" allowed). */
    private val wholeWordRoots: Set<String> = setOf("mac", "mic", "clip", "pull", "lag", "ship")
    private val shortRoots: Set<String> = synonymGroups.flatten().filter { it.length < 3 }.toSet()

    // Words and terms

    private val spaces = Regex("\\s+")

    /** Lowercased, compatibility-normalized, curly apostrophes made straight, spaces collapsed. */
    internal fun fold(text: String): String =
        Normalizer.normalize(text, Normalizer.Form.NFKC).lowercase()
            .replace('\u2018', '\'')
            .replace('\u2019', '\'')
            .trim().split(spaces).filter { it.isNotEmpty() }.joinToString(" ")

    private fun isWordChar(c: Char): Boolean = c.isLetter() || isNumber(c)

    private fun isNumber(c: Char): Boolean = when (Character.getType(c).toByte()) {
        Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
        else -> false
    }

    /** Runs of letters and digits. */
    internal fun words(text: String): List<String> {
        val result = mutableListOf<String>()
        val current = StringBuilder()
        for (c in text) {
            if (isWordChar(c)) {
                current.append(c)
            } else if (current.isNotEmpty()) {
                result += current.toString()
                current.clear()
            }
        }
        if (current.isNotEmpty()) result += current.toString()
        return result
    }

    /**
     * A light English stem: "notifications" to "notification", "fixed" to "fix". A consonant
     * and "y" ending is dropped so "query", "queries" and "querying" all become "quer", a
     * prefix of every form in message text.
     */
    internal fun stem(word: String): String {
        if (word.length <= 3 || word.any(::isNumber)) return word
        return dropFinalY(stripSuffix(word))
    }

    private fun dropFinalY(stem: String): String {
        if (stem.length <= 4 || !stem.endsWith("y")) return stem
        val before = stem[stem.length - 2]
        return if (before in "aeiouy") stem else stem.dropLast(1)
    }

    private fun stripSuffix(word: String): String {
        if ((word.endsWith("ies") || word.endsWith("ied")) && word.length > 5) return word.dropLast(3)
        if (word.endsWith("ing") && word.length >= 6) return undouble(word.dropLast(3))
        if (word.endsWith("ed") && word.length >= 5) return undouble(word.dropLast(2))
        if (listOf("xes", "ches", "shes", "sses").any { word.endsWith(it) }) return word.dropLast(2)
        if (word.endsWith("s") && listOf("ss", "us", "is", "os").none { word.endsWith(it) }) return word.dropLast(1)
        return word
    }

    /** "stopped" to "stopp" to "stop"; "installed" and "passed" keep theirs. */
    private fun undouble(stem: String): String {
        if (stem.length < 2) return stem
        val last = stem.last()
        if (stem[stem.length - 2] != last || last in "aeioulsz" || !isWordChar(last)) return stem
        return stem.dropLast(1)
    }

    /**
     * The meaningful terms of a query: without filler words or time phrases, stemmed, at most
     * eight. Words under three characters stay only when they are digits or a known short root
     * (db, pr). Filler alone ("the one where we") has no terms.
     */
    fun terms(query: String): List<String> {
        val folded = fold(query)
        val all = words(stripTimePhrases(folded.replace("'", "")))
        val candidates = all.filter { (it.length >= 3 || it.all(::isNumber) || it in shortRoots) && it !in stopWords }
        val terms = mutableListOf<String>()
        for (word in candidates) {
            val term = stem(word)
            if (term !in terms) terms += term
            if (terms.size == MAX_TERMS) break
        }
        return terms
    }

    /** The term and every root of each synonym group it belongs to. */
    internal fun variants(term: String): List<String> {
        val result = mutableListOf(term)
        for (group in synonymGroups) {
            if (group.none { if (it.length < 3) term == it else term.startsWith(it) }) continue
            for (root in group) if (root !in result) result += root
        }
        return result
    }

    internal fun matches(term: String, words: Set<String>): Boolean = variants(term).any { variant ->
        if (variant.length < 3 || (variant != term && variant in wholeWordRoots)) {
            variant in words || "${variant}s" in words
        } else {
            words.any { it.startsWith(variant) }
        }
    }

    // Time

    /** Wall-clock arithmetic in the person's time zone, weeks from Monday. */
    private class Clock(val now: Instant, val zone: ZoneId) {
        private val local: ZonedDateTime = now.atZone(zone)
        fun dayStart(days: Int = 0): Instant = local.toLocalDate().plusDays(days.toLong()).atStartOfDay(zone).toInstant()
        fun weekStart(weeks: Int = 0): Instant = dayStart(-(local.dayOfWeek.value - 1) + weeks * 7)
        fun monthStart(year: Int, month: Int): Instant = LocalDate.of(year, 1, 1).plusMonths(month.toLong()).atStartOfDay(zone).toInstant()
        val year: Int get() = local.year

        /** Zero-based, as in JavaScript. */
        val month: Int get() = local.monthValue - 1

        /** Zero is Sunday, as in JavaScript. */
        val weekday: Int get() = local.dayOfWeek.value % 7
    }

    private class TimeRule(pattern: String, val window: (List<String?>, Clock) -> TimeWindow) {
        val regex = Regex(pattern)
    }

    private val HOUR = Duration.ofHours(1)
    private val DAY = Duration.ofDays(1)
    private val weekdays = listOf("sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday")
    private val months = listOf("january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december")
    private const val AMOUNT = "(\\d{1,3}|a couple of|a couple|a few|couple|few|several|an?|one|two|three|four|five|six|seven|eight|nine|ten)"
    private const val UNIT = "(hours?|days?|weeks?|months?|years?)"
    private val numberWords: Map<String, Int> = mapOf(
        "a" to 1, "an" to 1, "one" to 1, "two" to 2, "three" to 3, "four" to 4, "five" to 5, "six" to 6, "seven" to 7, "eight" to 8,
        "nine" to 9, "ten" to 10, "couple" to 2, "a couple of" to 2, "a couple" to 2, "few" to 3, "a few" to 3, "several" to 4,
    )

    private fun amountValue(raw: String?): Long {
        raw ?: return 1
        return (raw.toIntOrNull() ?: numberWords[raw] ?: 1).toLong()
    }

    private fun unitSeconds(unit: String?): Duration {
        val name = unit ?: "day"
        return when {
            name.startsWith("hour") -> HOUR
            name.startsWith("day") -> DAY
            name.startsWith("week") -> DAY.multipliedBy(7)
            name.startsWith("month") -> DAY.multipliedBy(30)
            else -> DAY.multipliedBy(365)
        }
    }

    private fun span(from: Instant, to: Instant): TimeWindow = TimeWindow(from, maxOf(from, to))

    private fun scaled(duration: Duration, factor: Double): Duration = Duration.ofMillis((duration.toMillis() * factor).toLong())

    /** The first rule that matches wins. */
    private val timeRules: List<TimeRule> = listOf(
        TimeRule("\\b$AMOUNT\\s+$UNIT\\s+ago\\b") { m, c ->
            val length = unitSeconds(m[2]).multipliedBy(amountValue(m[1]))
            val center = c.now.minus(length)
            val slack = maxOf(if (m[2]?.startsWith("hour") == true) HOUR else DAY, scaled(length, 0.25))
            span(center.minus(slack), minOf(c.now, center.plus(slack)))
        },
        TimeRule("\\b(?:in the |over the |during the )?(?:last|past)\\s+$AMOUNT\\s+$UNIT\\b") { m, c ->
            span(c.now.minus(unitSeconds(m[2]).multipliedBy(amountValue(m[1]))).minus(HOUR), c.now)
        },
        TimeRule("\\b(?:earlier today|this morning|this afternoon|this evening|tonight|today)\\b") { _, c ->
            span(c.dayStart().minus(HOUR.multipliedBy(3)), c.now)
        },
        TimeRule("\\blast night\\b") { _, c -> span(c.dayStart().minus(HOUR.multipliedBy(8)), c.dayStart().plus(HOUR.multipliedBy(6))) },
        TimeRule("\\b(?:the day before yesterday)\\b") { _, c ->
            span(c.dayStart(-2).minus(HOUR.multipliedBy(3)), c.dayStart(-1).plus(HOUR.multipliedBy(3)))
        },
        TimeRule("\\byesterday\\b") { _, c -> span(c.dayStart(-1).minus(HOUR.multipliedBy(3)), c.dayStart().plus(HOUR.multipliedBy(3))) },
        TimeRule("\\b(?:the )?other day\\b") { _, c -> span(c.dayStart(-6), c.dayStart().plus(HOUR.multipliedBy(3))) },
        TimeRule("\\b(?:recently|lately|(?:in )?the past (?:few|couple of) days)\\b") { _, c -> span(c.now.minus(DAY.multipliedBy(7)), c.now) },
        TimeRule("\\b(?:earlier )?this week\\b") { _, c -> span(c.weekStart().minus(HOUR.multipliedBy(3)), c.now) },
        TimeRule("\\b(?:last|previous|past) week\\b") { m, c ->
            if (m[0]?.startsWith("past") == true) span(c.now.minus(DAY.multipliedBy(8)), c.now)
            else span(c.weekStart(-1).minus(DAY), c.weekStart().plus(DAY))
        },
        TimeRule("\\bthis month\\b") { _, c -> span(c.monthStart(c.year, c.month).minus(DAY), c.now) },
        TimeRule("\\b(?:last|previous|past) month\\b") { m, c ->
            if (m[0]?.startsWith("past") == true) span(c.now.minus(DAY.multipliedBy(31)), c.now)
            else span(c.monthStart(c.year, c.month - 1).minus(DAY.multipliedBy(2)), c.monthStart(c.year, c.month).plus(DAY.multipliedBy(2)))
        },
        TimeRule("\\bthis year\\b") { _, c -> span(c.monthStart(c.year, 0), c.now) },
        TimeRule("\\b(?:last|previous|past) year\\b") { _, c -> span(c.monthStart(c.year - 1, 0), c.monthStart(c.year, 0)) },
        TimeRule("\\b(?:(last|on|this|past)\\s+)?(${weekdays.joinToString("|")})\\b") { m, c ->
            val target = weekdays.indexOf(m[2] ?: "").coerceAtLeast(0)
            var back = (c.weekday - target + 7) % 7
            if (back == 0 && m[1] == "last") back = 7
            span(c.dayStart(-back).minus(HOUR.multipliedBy(3)), minOf(c.now, c.dayStart(-back + 1).plus(HOUR.multipliedBy(3))))
        },
        // Month names need a lead word: "may" and "march" are also verbs.
        TimeRule("\\b(in|during|from|last|this|back in|since)\\s+(${months.joinToString("|")})\\b") { m, c ->
            val target = months.indexOf(m[2] ?: "").coerceAtLeast(0)
            var year = c.year
            if (target > c.month || (target == c.month && m[1] == "last")) year -= 1
            val from = c.monthStart(year, target)
            if (m[1] == "since") span(from.minus(DAY), c.now)
            else span(from.minus(DAY), minOf(c.now, c.monthStart(year, target + 1).plus(DAY)))
        },
    )

    /**
     * The time window a query names ("last week", "yesterday", "3 days ago", "on Monday",
     * "in November"), widened by a little slack, or null.
     */
    fun timeWindow(query: String, now: Instant, zone: ZoneId = ZoneId.systemDefault()): TimeWindow? {
        val text = fold(query)
        val clock = Clock(now, zone)
        for (rule in timeRules) {
            val match = rule.regex.find(text) ?: continue
            val groups = match.groups.map { it?.value }
            return rule.window(groups, clock)
        }
        return null
    }

    private val ago = Regex("\\bago\\b")

    private fun stripTimePhrases(text: String): String {
        var result = text
        for (rule in timeRules) result = rule.regex.replace(result, " ")
        return ago.replace(result, " ")
    }
}

/**
 * Threads ordered by how well they match a query's meaning, scored as the server scores its
 * matches: covered terms, then words in the title, then the time window (inside +150, outside
 * -50), then a message a machine found.
 */
object ThreadMeaningRank {
    /**
     * A thread a machine found by its messages always qualifies; others need
     * [MeaningQuery.requiredMatches] terms. A time clue alone lists only that span.
     */
    fun rank(threads: List<ThreadSummary>, query: MeaningQuery, content: List<ThreadContentMatch>, excluding: Set<ThreadRef> = emptySet()): List<ThreadSummary> {
        if (!query.isMeaningful) return emptyList()
        val found = content.groupBy { it.ref }
        val scored = mutableListOf<Pair<ThreadSummary, Int>>()
        for (thread in threads) {
            if (thread.ref in excluding) continue
            val messages = found[thread.ref] ?: emptyList()
            val texts = listOfNotNull(thread.title, thread.preview, thread.projectTitle, thread.identity.label) + messages.map { it.snippet }
            val matched = query.matchedTerms(texts)
            val dates = listOf(thread.activityAt, thread.updatedAt) + messages.mapNotNull { it.messageCreatedAt }
            val inWindow = query.window?.let { window -> dates.any { it in window } }
            if (query.terms.isEmpty()) {
                if (inWindow != true) continue
            } else if (messages.isEmpty() && matched < maxOf(1, query.requiredMatches)) {
                continue
            }
            val windowScore = when (inWindow) {
                true -> 150
                false -> -50
                null -> 0
            }
            val score = matched * 100 + query.matchedTerms(listOf(thread.title)) * 20 + windowScore + (if (messages.isEmpty()) 0 else 5)
            scored += thread to score
        }
        return scored.sortedWith(
            compareByDescending<Pair<ThreadSummary, Int>> { it.second }
                .thenByDescending { it.first.activityAt }
                .thenBy { it.first.ref.environmentId }
                .thenBy { it.first.ref.threadId },
        ).map { it.first }
    }
}
