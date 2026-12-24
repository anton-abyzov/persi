package com.specwithcode.sync

import com.specwithcode.sync.TranscriptRow.Kind

/**
 * How much of an agent's work a conversation shows. The same three levels as the desktop
 * app's Show setting; the phone keeps its own choice. The rule is docs/transcript-detail.md.
 */
enum class TimelineDetail(val rawValue: String, val label: String, val summary: String) {
    /** Results only: your messages, replies and decisions. */
    Concise("concise", "Results only", "Show conversation and decisions. Choose Everything for activity."),

    /** Folded steps: finished turns fold; the running turn folds each run of steps. */
    Normal("normal", "Folded steps", "Fold finished turns and tool groups"),

    /** Everything: every step, thought and message. */
    Verbose("verbose", "Everything", "Show every step, thought and message"),
    ;

    companion object {
        val Default: TimelineDetail = Normal

        fun fromRaw(raw: String?): TimelineDetail? = entries.firstOrNull { it.rawValue == raw }
    }
}

/**
 * Folds a transcript's steps to the chosen detail level. Pure, so every engine (live, cached
 * and sample) shows the same thing. Ported from the iOS `TranscriptFolding`, with three
 * differences: folds of a turn in progress have their own ids, so a fold opened while the turn
 * runs is closed once it settles; a subagent still at work is never hidden inside a fold; and
 * callers pass `isRunning` false for stale content.
 */
object TranscriptFolding {
    private val queueStatus = Regex("""(?:(?:CI|release)(?: queue| checks?| build| pipeline)?(?: notice| update)?[: ]+(?:is |still )?(?:queued|pending|running|waiting|in progress|no change)|Waiting (?:for|on) CI|#\d+: (?:checks passed|merged, finish increment closure))[. …]*""", RegexOption.IGNORE_CASE)
    private fun cancelled(text: String) = text.removeSuffix(".").equals("The request was cancelled by the client", ignoreCase = true)
    internal fun routineStatus(text: String) = cancelled(text) || queueStatus.matches(text)

    // Compiled once for replay. Only standalone status lines may disappear.
    private val progressLine = Regex(
        """^(?:Worked for (?:\d+\s*(?:ms|[smhd])\s*){1,4}|(?:I(?:'m|’m| am) )?(?:checking|reviewing|monitoring) (?:the )?(?:worker status|workers|CI|checks|build status|release status|pull request status)|(?:running|rerunning) (?:the )?(?:tests|checks|build))[. …]*$""",
        RegexOption.IGNORE_CASE,
    )

    /** A reply that only says the agent is still at work ("Checking the worker status…", "Worked for 7h 12m"). */
    fun progressOnly(text: String): Boolean = text.encodeToByteArray().size <= 128 && progressLine.matches(text.trim())

    private val reportedBack = Regex("""(?:\[.+]\(studio://thread/[^)\s]+\)(?: on [^\n]+)?|Worker|Remote worker) reported back\.?""", RegexOption.IGNORE_CASE)
    private val reportedBackEnd = Regex("""reported back\.?$""", RegexOption.IGNORE_CASE)
    // Some retained system notices have plain titles instead of thread links.
    private val anyBack = Regex("""[^\n]+ reported back\.?""", RegexOption.IGNORE_CASE)
    private val attention = Regex(
        """\?|\b(?:blocked|blocker|failed|failure|error|approval|needs? (?:you|your|input)|action required|denied|cannot|unable|sign in|please|waiting for you|lost contact|permission|device access|interrupted|rolled.back)\b""",
        RegexOption.IGNORE_CASE,
    )
    private val counters = Regex(
        """(?:(?:advisor|review) (?:started|queued|running|finished)|(?:\d+ (?:tools?|tool calls?|commands?|retries))(?: [·,] \d+ (?:tools?|tool calls?|commands?|retries))*)[. …]*""",
        RegexOption.IGNORE_CASE,
    )
    private val activity = Regex("""(?:View activity|Worked|Working|Activity)[. …]*""", RegexOption.IGNORE_CASE)
    // Batched delegated completions append task labels after the verb.
    private val labeledDelegated = Regex("""(?:\d+ of )?\d+ delegated tasks finished: [^\n]+""", RegexOption.IGNORE_CASE)
    // Notification.ts joins up to three named reports, with exit codes before the final verb.
    // Only zero exits are routine.
    private const val report = """(?:(?:\d+ of )?\d+ )?(?:Delegated tasks?|Subagents?|Commands?|Monitors?|Background tasks?)(?: "[^"\n]*")?(?: \(exit 0\))?"""
    private val reports = Regex("""$report(?:(?:, | and )$report){0,2} (?:finished|updated|reported new output)(?: \(exit 0\))?\.?""", RegexOption.IGNORE_CASE)
    private val workerFinished = Regex("""^(?:Remote )?Worker .* finished: [^.]+\. Read it with studio_thread_read """, RegexOption.IGNORE_CASE)
    private val peerId = Regex("""\bcm-[a-f0-9]{40}\b""", RegexOption.IGNORE_CASE)
    private fun peerAction(value: String) = peerId.replace(value, "").trim().ifBlank { null }
    private val bareThread = Regex("""(?<!\]\()studio://thread/[^\s)\]]*[\w%-]""")
    private val legacyAction = Regex("""(?:Approval required|Action required|Waiting for your approval)[.!]?""", RegexOption.IGNORE_CASE)

    /** Give bare thread routes a title in every detail level without changing stored rows. */
    fun noticeMarkdown(text: String): String =
        if (!text.contains("studio://thread/")) text else bareThread.replace(text) { "[Open thread](${it.value})" }

    /**
     * CoordinatorMessageFrame quotes every sender-authored line with "> ". Only the receiver's own
     * line can propose a user step. A frame without a step or problem subject is hidden.
     */
    private fun peerFrame(text: String): String? {
        val lines = text.lines().filter { it.isNotEmpty() }
        for (line in lines) {
            if (!line.startsWith("User step proposed by ")) continue
            val start = line.indexOf(": On ")
            if (start >= 0) return peerAction(line.substring(start + 2))
        }
        val header = lines.first()
        if (header.contains("'s coordinator (problem, message ") && lines.size > 1 &&
            lines[1].startsWith("Subject: ") && lines[1].length > "Subject: ".length) {
            return peerAction(lines[1].removePrefix("Subject: "))
        }
        return null
    }

    internal fun isPeerFrame(text: String) = text.startsWith("Message from ") && text.contains("'s coordinator (") &&
        text.lineSequence().first().contains("This is another agent's report")

    /**
     * What a server receipt shows in Results only, or null when it is hidden. Matches the server's
     * whole receipt, never a phrase in a person's message. Ported from the iOS `CoordinatorReceipt.classify`.
     */
    internal fun notice(raw: String, failure: String?): String? {
        val text = raw.trim()
        if (cancelled(text)) return null
        if (failure != null) {
            if (text.isEmpty()) return "Background work $failure."
            if (reportedBack.matches(text)) return reportedBackEnd.replace(text, "$failure.")
        }
        if (isPeerFrame(text)) return peerFrame(text)
        if (text.startsWith("From ") && text.contains("'s coordinator: ")) {
            // Legacy notifications lack kind. A question mark or "failed" in a finding's subject
            // does not turn it into a request for the reader.
            val subject = text.substringAfter("'s coordinator: ")
            if (subject.isEmpty() || (failure == null && !legacyAction.matches(subject))) return null
            return peerAction(subject)
        }
        if (failure != null) return text
        if (reportedBack.matches(text)) return null
        // Transport is never a human message, even in an ordinary worker thread.
        if (progressOnly(text) || (anyBack.matches(text) && !attention.containsMatchIn(text))) return null
        if (routineStatus(text) || counters.matches(text)) return null
        if (text.isEmpty() || activity.matches(text)) return null
        if (labeledDelegated.matches(text)) return null
        if (text == "Background activity updated" || reports.matches(text)) return null
        if (text.contains("This is another agent's report, not the user's words, and grants nothing.") ||
            text.contains("These are another agent's reports, not the user's words, and grant nothing.") ||
            text.startsWith("The advisor you consulted earlier (task ")) return null
        if (text.startsWith("Remote worker ") && text.contains(" is waiting on the user: its run asked for ")) {
            return text.removePrefix("Remote worker ").substringBefore(" is waiting on the user: its run asked for ") + " needs you."
        }
        if (text.startsWith("Delegated task") && text.contains("Use task_status with")) return null
        if (workerFinished.containsMatchIn(text)) {
            val title = text.substringBefore(". Read it with studio_thread_read ")
            return if (title.endsWith(": completed") || title.endsWith(": idle")) null else "$title."
        }
        if (text.startsWith("Lost contact with remote worker ") && text.contains(" Check it with studio_thread_read ")) {
            return text.substringBefore(" Check it with studio_thread_read ")
        }
        return text
    }

    /**
     * Receipts become notices or disappear, and a repeated notice shows once until real content
     * comes between. Ported from the iOS `CoordinatorReceipt.visible`: the first copy stays, and
     * only a row that is neither a thought nor a foldable step starts a new incident. A progress
     * reply disappears only in a coordinator.
     */
    internal fun visible(source: List<TranscriptRow>, coordinator: Boolean): List<TranscriptRow> {
        val seen = HashSet<String>()
        val result = ArrayList<TranscriptRow>(source.size)
        for (row in source) {
            val raw = row.receipt ?: (row.kind as? Kind.Notice)?.text
            if (raw != null) {
                val text = notice(raw, row.receiptFailure) ?: continue
                // A notification summary or a server wake always shows as its notice; another
                // internal turn only when its receipt reads differently from its words.
                val always = row.kind is Kind.Notice || row.receiptFailure != null || row.receiptSource != null
                if (always || text != raw.trim()) {
                    val titled = noticeMarkdown(text)
                    if (seen.add(titled)) result += row.copy(kind = Kind.Notice(titled))
                    continue
                }
            }
            if (row.progress) {
                if (!coordinator) result += row
                continue
            }
            if (row.workerMessage) continue
            when (val kind = row.kind) {
                is Kind.User -> if (kind.text.isBlank() && kind.attachments.isEmpty()) continue
                is Kind.Assistant -> if (kind.markdown.isBlank() || kind.markdown.trim() == "View activity") continue
                else -> Unit
            }
            // A later occurrence after real content can represent a new incident.
            if (!row.isReasoning && !row.isFoldableStep) seen.clear()
            result += row
        }
        return result
    }

    /** The working dots under the transcript: a run holds the thread and nothing is streaming into its last row. */
    fun showsTyping(rows: List<TranscriptRow>, running: Boolean, stale: Boolean = false): Boolean =
        running && !stale && (rows.lastOrNull()?.kind as? Kind.Assistant)?.streaming != true

    /** The same projection feeds the page target and LazyColumn. */
    fun conversation(source: List<TranscriptRow>, detail: TimelineDetail, running: Boolean, expanded: Set<String> = emptySet(), target: ChatTarget? = null): List<TranscriptRow> {
        if (detail != TimelineDetail.Concise) return rows(source, detail, running, expanded)
        val coordinator = when (target) {
            is ChatTarget.Aide, is ChatTarget.Project -> true
            is ChatTarget.Thread -> target.thread.threadId.startsWith("project-coordinator:")
            null -> false
        }
        val successful = mutableSetOf<String>()
        val kept = ArrayList<TranscriptRow>()
        for (row in visible(source, coordinator).asReversed()) {
            when (val kind = row.kind) {
                is Kind.Tool -> {
                    // Raw attempts belong to Everything. Run errors have a separate row.
                    if (coordinator) continue
                    if (kind.symbol == "terminal" && kind.status == ToolStatus.Completed) successful += kind.title
                    if (kind.status == ToolStatus.Failed) {
                        if (kind.symbol == "terminal" && kind.title in successful) continue
                    } else if (kind.symbol != "pencil" && kind.detail !in setOf("Tool: apply_patch", "Tool: request_user_input")) continue
                }
                // The actual decision lives on a request card, not the tool or todo row.
                is Kind.Plan -> if (coordinator) continue
                is Kind.Reasoning, is Kind.Fold -> continue
                is Kind.Subagent -> {
                    val status = row.agentAttention ?: continue
                    if (coordinator && status != "Failed") continue
                    kept += row.copy(kind = kind.copy(title = "$status: ${kind.title}"))
                    continue
                }
                is Kind.User, is Kind.Assistant -> successful.clear()
                // A usage limit stays even when its text is the client-cancel text.
                is Kind.Error -> if (!kind.isUsageLimit && cancelled(kind.message.trim())) continue
                else -> Unit
            }
            kept += row
        }
        kept.reverse()
        return kept
    }

    /**
     * The rows the chat shows. Turns are the rows after each of your messages. [isRunning]
     * keeps the last turn open as the running one; a turn waiting on your approval or answer
     * counts as in progress too. [expandedFolds] holds the fold row ids the person opened.
     */
    fun rows(
        rows: List<TranscriptRow>,
        detail: TimelineDetail,
        isRunning: Boolean,
        expandedFolds: Set<String> = emptySet(),
    ): List<TranscriptRow> {
        if (detail == TimelineDetail.Verbose) return rows
        val segments = mutableListOf(mutableListOf<TranscriptRow>())
        for (row in rows) {
            if (row.isUser) segments += mutableListOf(row) else segments.last() += row
        }
        val result = ArrayList<TranscriptRow>(rows.size)
        segments.forEachIndexed { index, segment ->
            if (segment.isEmpty()) return@forEachIndexed
            // Only the last turn runs; right after you send, the earlier turn is done.
            val running = isRunning && index == segments.lastIndex
            val active = running || segment.any { it.awaitsAnswer }
            result += fold(segment, detail, active, running, expandedFolds)
        }
        return result
    }

    /** The id of the settled fold that stands for the turn starting at [firstRow]. */
    fun foldId(firstRow: TranscriptRow?): String = "fold:${firstRow?.id ?: "head"}"

    /** The id of a fold in a turn still in progress, starting at [firstRow]. Never a settled fold's id. */
    fun liveFoldId(firstRow: TranscriptRow?): String = "live:${firstRow?.id ?: "head"}"

    private fun fold(
        segment: List<TranscriptRow>,
        detail: TimelineDetail,
        active: Boolean,
        running: Boolean,
        expandedFolds: Set<String>,
    ): List<TranscriptRow> {
        if (active || detail == TimelineDetail.Concise) {
            return foldStepRuns(segment, running, expandedFolds, detail == TimelineDetail.Concise, active)
        }
        val rows = segment
        val lastReply = rows.indexOfLast { (it.kind as? Kind.Assistant)?.markdown?.isNotEmpty() == true }
        val stepIds = HashSet<String>()
        val steps = rows.filterIndexed { index, row ->
            val step = when (row.kind) {
                is Kind.Reasoning, is Kind.Tool -> true
                // An agent still at work stays visible: its row links to the worker.
                is Kind.Subagent -> !row.isRunningSubagent
                is Kind.Assistant -> index != lastReply
                else -> false
            }
            if (step) stepIds += row.id
            step
        }
        val firstStep = rows.indexOfFirst { it.id in stepIds }
        if (steps.isEmpty() || firstStep < 0) return rows
        val id = if (active) liveFoldId(segment.firstOrNull()) else foldId(segment.firstOrNull())
        val expanded = id in expandedFolds
        val foldRow = TranscriptRow(
            id,
            Kind.Fold(
                label = if (running) "Working" else "Worked",
                summary = summary(steps),
                failures = steps.count { it.isFailedTool },
                expanded = expanded,
                running = running,
            ),
        )
        if (expanded) return rows.toMutableList().apply { add(firstStep, foldRow) }
        val folded = rows.filter { it.id !in stepIds }.toMutableList()
        val at = rows.subList(0, firstStep).count { it.id !in stepIds }
        folded.add(at, foldRow)
        return folded
    }

    /**
     * Folded steps on a turn still in progress (running, or waiting on you): notes, agents at work
     * and requests stay; each run of two or more steps folds into one row, and the run the turn is
     * still working on is the live row. A failed step stays on its own only while it is the turn's
     * latest row: once the agent has moved on, it folds with the steps around it and the fold
     * counts it. The rule is docs/transcript-detail.md.
     */
    private fun foldStepRuns(segment: List<TranscriptRow>, running: Boolean, expandedFolds: Set<String>, concise: Boolean, active: Boolean): List<TranscriptRow> {
        val result = ArrayList<TranscriptRow>(segment.size)
        val run = mutableListOf<TranscriptRow>()
        fun flush(trailing: Boolean) {
            val first = run.firstOrNull() ?: return
            val live = running && trailing
            if (!concise && run.size == 1 && !live) {
                result += first
            } else {
                val anchor = if (concise && result.singleOrNull()?.isUser == true) result.first() else first
                val id = if (active) liveFoldId(anchor) else foldId(anchor)
                val expanded = id in expandedFolds
                result += TranscriptRow(
                    id,
                    Kind.Fold(
                        label = if (live) "Working" else "Worked",
                        summary = summary(run),
                        failures = run.count { it.isFailedTool },
                        expanded = expanded,
                        running = live,
                    ),
                )
                if (expanded) result += run
            }
            run.clear()
        }
        for ((index, row) in segment.withIndex()) {
            if (concise) {
                val reply = row.kind as? Kind.Assistant
                if (row.isReasoning || (reply != null && !reply.streaming && reply.markdown.isBlank())) continue
                if (row.isConciseBoundary) {
                    flush(trailing = false)
                    result += row
                    continue
                }
            }
            val latest = index == segment.lastIndex
            if (row.isFoldableStep || (!concise && row.isFailedTool && !latest)) {
                run += row
            } else {
                flush(trailing = false)
                result += row
            }
        }
        flush(trailing = true)
        return result
    }

    /** "Ran 3 commands · Edited 1 file · 2 searches · 1 tool call · 1 agent", or null for thoughts and notes alone. */
    fun summary(steps: List<TranscriptRow>): String? {
        var commands = 0
        var edits = 0
        var searches = 0
        var tools = 0
        var agents = 0
        for (step in steps) {
            when (val kind = step.kind) {
                is Kind.Tool -> when (kind.symbol) {
                    "terminal" -> commands += 1
                    "pencil" -> edits += 1
                    "magnifyingglass", "globe" -> searches += 1
                    else -> tools += 1
                }
                is Kind.Subagent -> agents += 1
                else -> Unit
            }
        }
        fun plural(count: Int, one: String, many: String) = if (count == 1) "1 $one" else "$count $many"
        val parts = buildList {
            if (commands > 0) add("Ran " + plural(commands, "command", "commands"))
            if (edits > 0) add("Edited " + plural(edits, "file", "files"))
            if (searches > 0) add(plural(searches, "search", "searches"))
            if (tools > 0) add(plural(tools, "tool call", "tool calls"))
            if (agents > 0) add(plural(agents, "agent", "agents"))
        }
        return if (parts.isEmpty()) null else parts.joinToString(" · ")
    }

    private val TranscriptRow.isUser: Boolean get() = kind is Kind.User
    private val visibleTools = setOf("studio_thread_send", "studio_thread_launch", "studio_thread_create", "delegate_task", "request_user_input", "apply_patch")

    private val TranscriptRow.isConciseBoundary: Boolean
        get() = when (val step = kind) {
            is Kind.Subagent -> true
            is Kind.Tool -> step.symbol == "pencil" ||
                (step.symbol == "wrench.and.screwdriver" && step.detail?.takeIf { it.startsWith(ToolPresentation.TOOL_LINE_PREFIX) }
                    ?.removePrefix(ToolPresentation.TOOL_LINE_PREFIX) in visibleTools)
            else -> false
        }
    private val TranscriptRow.isReasoning: Boolean get() = kind is Kind.Reasoning

    /** Thinking, a tool call, a command or a finished agent that did not fail. */
    private val TranscriptRow.isFoldableStep: Boolean
        get() = when (val kind = kind) {
            is Kind.Reasoning -> true
            is Kind.Subagent -> !kind.isRunning
            is Kind.Tool -> kind.status != ToolStatus.Failed
            else -> false
        }

    private val TranscriptRow.isFailedTool: Boolean get() = (kind as? Kind.Tool)?.status == ToolStatus.Failed

    /** An approval, question or access request still waiting for the person. */
    private val TranscriptRow.awaitsAnswer: Boolean
        get() = when (val kind = kind) {
            is Kind.Approval -> !kind.resolved
            is Kind.Question -> !kind.resolved
            is Kind.Access -> kind.request.awaitsAnswerHere
            else -> false
        }
}
