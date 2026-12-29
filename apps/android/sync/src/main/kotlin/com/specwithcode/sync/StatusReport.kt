package com.specwithcode.sync

// Whether a report's Blockers line says nothing blocks the work: `isNoBlockerText` in
// packages/shared/src/reportDocument.ts, ported pattern for pattern so the phone and the
// desktop agree on which reports ask the person for something.

internal object NoBlocker {
    private const val ACTION_NOUN =
        "(?:action|actions|decision|decisions|input|attention|approval|approvals|intervention|reply|response|review|sign[- ]?off|confirmation|help|step|steps)"
    private const val PERSON = "(?:you|(?:the )?(?:user|owner|human|person))"
    private const val NON_PERSON_PREFIX =
        """(?!my\b|our\b|its\b|me\b|us\b|the\b|agent\b|worker\b|coordinator\b|bot\b|assistant\b|model\b|server\b|client\b|system\b|ci\b|build\b|test\b|app\b)"""
    private const val PERSON_POSS = "(?:your|(?:the )?(?:user|owner|human|person)['’]s|human|user|owner|manual|$NON_PERSON_PREFIX[a-z][a-z0-9-]*['’]s)"
    private const val FROM_PERSON = "(?:$PERSON|a human|human|$NON_PERSON_PREFIX[a-z][a-z0-9-]*)"
    private const val HUMAN_ACTION_QUALIFIER =
        "(?:in this thread|(?:for|on) (?:you|the (?:user|owner)|a human)(?: to (?:decide|act|approve|review|do))?|(?:from|on) (?:you|your side|(?:the )?(?:user|owner)(?:['’]s side)?)|(?:that )?(?:needs?|needing|requires?|requiring|awaits?|awaiting|waiting (?:on|for)|pending) (?:$PERSON|a decision|$PERSON_POSS $ACTION_NOUN|(?:any )?$ACTION_NOUN (?:from|by) $FROM_PERSON))"
    private const val WHEN =
        "(?:for now|for the moment|for the time being|at this time|at this point|at the moment|at present|right now|just now|now|yet|so far|currently|today|$HUMAN_ACTION_QUALIFIER)"
    private const val COUNT = "(?:here|left|remain(?:ing)?|found|known|to report|that I know of)"
    private const val ACTION_NEEDED =
        "no (?:(?:open|outstanding|further|immediate|additional|pending|remaining|current) )?(?:(?:human|user|owner|manual|your) )?$ACTION_NOUN (?:(?:is|are) )?(?:needed|required|necessary|pending|outstanding|waiting)(?: (?:from|by) $FROM_PERSON)?"
    private const val BREAK = """[\s.;:,!?()—–-]*"""

    private val noBlocker = Regex(
        "^(?:no|n/?a|-+|—|(?:none|no(?: (?:open|outstanding|known|remaining|current|new))? blockers?)(?: (?:$WHEN|$COUNT)){0,2}|(?:nothing|not blocked|unblocked|nothing (?:blocking|blocks)(?: (?:it|this|the work))?|$ACTION_NEEDED)(?: $WHEN){0,2})$",
        RegexOption.IGNORE_CASE,
    )
    private val takenBack = Regex(
        """^$BREAK(?:(?:$WHEN|$COUNT)$BREAK){0,2}(?:\([^)]*\)$BREAK)?(?:but|except|however|though|although|unless|until|besides|other than|apart from|aside from|yet|save for|barring|only)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val clauseEnd = Regex("""[.;:,!?()—–]|\s-\s""")
    private val explicitNoHumanActionOpening = Regex("""^(?:$ACTION_NEEDED(?:\s|$)|.*\s$HUMAN_ACTION_QUALIFIER(?:\s|$))""", RegexOption.IGNORE_CASE)
    private val trailingSentenceBreak = Regex("""^\s*[.!]+(?:\s+|$)""")
    private val trailingMachineStep = Regex("""\bOn\s+[A-Z0-9][\w-]*\s*[:,]""")
    private val trailingHumanActionCue = Regex(
        """\?|\b(?:you|your|you['’]re|yours|anton|user|owner|human|approve|approval|approved|decide|decision|confirm|confirmation|choose|pick|select|reply|sign[ -]?in|log[ -]?in|unlock|connect|password|secret|token|credential|permission|billing|payment|checkout|please|action needed|action required|needs? your|waiting on (?:you|the user|the owner|a human))\b""",
        RegexOption.IGNORE_CASE,
    )
    private val dashes = Regex("^[-—]+$")
    private val scopedNegative = Regex("""^(?:none|no(?: (?:current|remaining|open|known|outstanding|new))? blockers?|nothing blocking|n/?a) (?:for|on|in|with) [^.;:,!?()—–]+[.!]*$""", RegexOption.IGNORE_CASE)
    private val scopeException = Regex("""\b(?:but|except|however|though|although|unless|until|besides|other than|apart from|aside from|yet|save for|barring|only|needs?|requires?|pending|waiting|must|please|approve|confirm|choose|unlock|connect|pick|decide|reply|select|sign[ -]?in|log[ -]?in|you|your|anton|me|my|our|us|agent|worker|owner|user|human|approval|secret|token|password|credential|permission|action required|for ci)\b|\s-\s""", RegexOption.IGNORE_CASE)
    private val negativeNote = Regex("""^\((?:everything passed|all (?:checks )?passed|for now|CI is running)\)[.!]*$""", RegexOption.IGNORE_CASE)
    private val markup = Regex("""[*_`]""")
    private val spaces = Regex("""\s+""")
    private val leadingStops = Regex("""^\s*[.!]+""")

    /** True when a blocker line states that nothing blocks the work and no person needs to act. */
    fun isNoBlockerText(text: String): Boolean {
        // Match reportDocument.listItems: keep nested notes with their parent.
        var firstIndent: Int? = null
        val item = StringBuilder()
        for (line in text.lineSequence().filter { it.isNotBlank() }) {
            val marker = listMarker.find(line)
            val indent = marker?.groupValues?.get(1)?.length
            val limit = firstIndent ?: (indent ?: -1).also { firstIndent = it }
            if (indent != null && indent <= limit) {
                if (!noBlockerItem(item.toString())) return false
                item.clear()
            }
            item.append(' ').append(line.drop(marker?.value?.length ?: 0))
        }
        return noBlockerItem(item.toString())
    }

    private val listMarker = Regex("""^(\s*)(?:[-*+]|\d+[.)])\s+""")

    private fun noBlockerItem(text: String): Boolean {
        val trimmed = text.replace(markup, "").trim().replace(spaces, " ")
        if (trimmed.isEmpty()) return true
        if (!saysNoBlocker(trimmed)) return scopedNegative.matches(trimmed) && !scopeException.containsMatchIn(trimmed)
        val opening = openingClause(trimmed)
        val remainder = trimmed.substring(opening.length)
        val trailing = remainder.replaceFirst(leadingStops, "").trim()
        if (trailing.isEmpty() || negativeNote.matches(trailing)) return true
        if (!trailingSentenceBreak.containsMatchIn(remainder)) return false
        if (!explicitNoHumanActionOpening.containsMatchIn(opening)) return false
        return !trailingMachineStep.containsMatchIn(trailing) && !trailingHumanActionCue.containsMatchIn(trailing)
    }

    private fun openingClause(plain: String): String {
        if (dashes.matches(plain)) return plain
        val end = clauseEnd.find(plain)
        return (if (end == null) plain else plain.substring(0, end.range.first)).trim()
    }

    private fun saysNoBlocker(plain: String): Boolean {
        if (plain.isEmpty()) return true
        val opening = openingClause(plain)
        return noBlocker.containsMatchIn(opening) && !takenBack.containsMatchIn(plain.substring(opening.length))
    }
}
