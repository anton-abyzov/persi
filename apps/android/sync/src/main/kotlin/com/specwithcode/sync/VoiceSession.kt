package com.specwithcode.sync

/** What a voice turn shows. Port of the iOS `SessionPhase`. */
enum class VoicePhase(val label: String) {
    /** Waiting for the person to speak. */
    Ready("Tap to speak"),

    /** The microphone is open, or the recording is being turned into words. */
    Listening("Listening"),

    /** What was heard is on screen, waiting to be sent. */
    Heard("Heard"),

    /** A message is on its way or the run is working. */
    Thinking("Thinking"),

    /** The reply is being spoken. */
    Talking("Talking"),

    /** A request waits for an answer. */
    NeedsYou("Needs you"),
}

/** A request that waits on the person in Persi's chat. Voice announces it and never answers it. */
data class VoiceApproval(val requestId: String, val title: String, val summary: String = "")

/**
 * One picture of Persi's chat as a voice turn follows it: the latest reply as plain text, the
 * first open request, and why a message cannot go now. Port of the iOS `WatchConversation`.
 */
data class VoiceConversation(
    val isLoaded: Boolean = true,
    val isRunning: Boolean = false,
    val machineOnline: Boolean = true,
    /** Identifies the latest reply, so it is spoken once. */
    val replyId: String? = null,
    /** The latest reply as plain text, capped. */
    val reply: String? = null,
    val approval: VoiceApproval? = null,
    /** Why a message cannot be sent now, or what went wrong last. */
    val problem: String? = null,
    /** Grows with every picture, so one that arrives late is told from the newest. */
    val revision: Int? = null,
    /** The person's latest message, pending or delivered; read only when [tracksMessages]. */
    val latestUserId: String? = null,
    /** The latest reply comes after the person's latest message, so it answers it. */
    val replyAnswersLatest: Boolean = true,
    /** The picture follows the person's messages ([of]); one that does not cannot bind a reply to a question. */
    val tracksMessages: Boolean = false,
    /**
     * A message waits in the queue behind the run that works now: that run answers an earlier
     * message, so it is not the run a turn's queued words wait for.
     */
    val hasQueued: Boolean = false,
    /**
     * Whether [replyId] answers the message this turn sent, found by that message's own id: the
     * reply is the last one after that message and before the next person's message. Null when
     * the picture does not know this turn's message, and [latestUserId] decides as before.
     */
    val answersOwn: Boolean? = null,
    /**
     * A person's message after this turn's own has started its run, so the run that answered
     * this turn is over even while the chat still runs (the next message's run).
     */
    val ownRunOver: Boolean = false,
    /** The chat follows the machine live: not cache, not a dropped stream waiting to catch up. */
    val synchronized: Boolean = true,
    /** The reply is still being written: only its first words are here. */
    val replyStreaming: Boolean = false,
) {
    /**
     * The run this turn waits on still works: the chat runs and this turn's own run is not over.
     * A later message's run (another device's question that started as this one's ended) keeps
     * the chat running but is not this turn's: the phase, the reply wait and the turn's quiet
     * end all go by this, as reading does by [ownRunOver].
     */
    val ownRunWorking: Boolean get() = (isRunning && !ownRunOver) || ownReplyWriting

    /**
     * This turn's own answer is still being written. Its run is not over even on a picture that
     * already shows the chat idle, so the turn keeps waiting for the whole answer.
     */
    val ownReplyWriting: Boolean get() = answersOwn == true && replyStreaming

    companion object {
        /** The longest reply a picture carries (`WatchLimits.reply`). */
        const val REPLY_LIMIT = 4_000
        private const val SUMMARY_LIMIT = 140

        /**
         * Persi's chat as a voice turn reads it. Port of `WatchBridge.conversation`. [ownMessageId]
         * is the id this phone gave the message the turn sent: the reply read is then only the one
         * that answers that message, never another device's question queued before or after it.
         */
        fun of(chat: ChatState, revision: Int? = null, ownMessageId: String? = null): VoiceConversation {
            var replyId: String? = null
            var reply: String? = null
            var replyStreaming = false
            var approval: VoiceApproval? = null
            val lastUser = chat.rows.indexOfLast { it.kind is TranscriptRow.Kind.User }
            val lastReply = chat.rows.indexOfLast { it.kind is TranscriptRow.Kind.Assistant }
            // This turn's own message, still on its way or as the machine echoed it.
            val machineId = ownMessageId?.let { chat.sentEchoes[it] }
            val own = if (ownMessageId == null) -1 else chat.rows.indexOfFirst { row ->
                row.kind is TranscriptRow.Kind.User && row.messageId != null && (row.messageId == ownMessageId || row.messageId == machineId)
            }
            // A message steered into this turn's run (from another device, a peer's frame) is part
            // of that run: the run's answer still comes after it.
            val ownRun = chat.rows.getOrNull(own)?.runId
            val steered = { i: Int -> ownRun != null && chat.rows[i].runId == ownRun }
            // A row of another run after this turn's own message (a coordinator woken by a worker
            // or a notification, with no person's message row) is not part of this turn's answer.
            val otherRun = { i: Int ->
                val run = chat.rows[i].runId
                ownRun != null && run != null && run != ownRun && chat.rows[i].kind !is TranscriptRow.Kind.User
            }
            // Its answer lies between it and the next person's message that starts another run.
            val next = if (own < 0) -1 else chat.rows.withIndex().indexOfFirst { (i, row) -> i > own && row.kind is TranscriptRow.Kind.User && !steered(i) }
            val ownEnd = if (next < 0) chat.rows.size else next
            val ownReply = if (own < 0) -1 else (own + 1 until ownEnd).lastOrNull { chat.rows[it].kind is TranscriptRow.Kind.Assistant && !otherRun(it) } ?: -1
            // A later message that left the queue runs now, or another run has written rows since:
            // the run that answered this one is over.
            val ownRunOver = own >= 0 && (
                (next >= 0 && (next until chat.rows.size).any { i -> (chat.rows[i].kind as? TranscriptRow.Kind.User)?.state == UserMessageState.Sent && !steered(i) }) ||
                    (own + 1 until chat.rows.size).any(otherRun)
                )
            for ((index, row) in chat.rows.withIndex().reversed()) {
                when (val kind = row.kind) {
                    is TranscriptRow.Kind.Assistant -> if (reply == null && (ownMessageId == null || index == ownReply)) {
                        replyId = row.id
                        reply = VoicePlainText.cap(VoicePlainText.plain(kind.markdown), REPLY_LIMIT)
                        replyStreaming = kind.streaming
                    }
                    is TranscriptRow.Kind.Approval -> if (approval == null && !kind.resolved) {
                        approval = VoiceApproval(kind.requestId, approvalTitle(kind.kind), VoicePlainText.cap(VoicePlainText.firstLine(kind.prompt), SUMMARY_LIMIT))
                    }
                    is TranscriptRow.Kind.Question -> if (approval == null && !kind.resolved) {
                        approval = VoiceApproval(kind.requestId, "Question", VoicePlainText.cap(VoicePlainText.firstLine(kind.prompt), SUMMARY_LIMIT))
                    }
                    is TranscriptRow.Kind.Access -> if (approval == null && kind.request.awaitsAnswerHere) {
                        approval = VoiceApproval(kind.request.itemId, "Access request", VoicePlainText.cap(kind.request.headline(null), SUMMARY_LIMIT))
                    }
                    else -> Unit
                }
                if (reply != null && approval != null) break
            }
            val problem = chat.sendBlockedReason ?: chat.loadError ?: chat.lastError
            return VoiceConversation(
                isLoaded = chat.isLoaded,
                // A run flag from the cache is not a run yet (`session.showsRunning` on the iPhone).
                isRunning = chat.isRunning && !chat.isStale,
                machineOnline = chat.machineOnline,
                replyId = replyId,
                reply = reply,
                approval = approval,
                problem = problem?.let { VoicePlainText.cap(it, SUMMARY_LIMIT * 2) },
                revision = revision,
                latestUserId = chat.rows.getOrNull(lastUser)?.id,
                replyAnswersLatest = lastReply > lastUser,
                tracksMessages = true,
                hasQueued = chat.queuedCount > 0,
                answersOwn = ownMessageId?.let { ownReply >= 0 },
                ownRunOver = ownRunOver,
                synchronized = !chat.isStale,
                replyStreaming = replyStreaming,
            )
        }

        private fun approvalTitle(kind: String?): String = when (kind) {
            "command" -> "Command approval"
            "file-read" -> "File read approval"
            "file-change" -> "File change approval"
            "mcp-elicitation" -> "App access approval"
            "permission" -> "App permission approval"
            else -> "Approval needed"
        }
    }
}

/** Markdown as words to read or speak. Port of the iOS `WatchText`. */
object VoicePlainText {
    /** Cuts at [limit] characters and marks the cut. */
    fun cap(text: String, limit: Int): String {
        val trimmed = text.trim()
        if (trimmed.length <= limit || limit <= 1) return trimmed
        return trimmed.take(limit - 1).trim(' ', '\t') + "…"
    }

    /** The first line with something on it. */
    fun firstLine(text: String): String = text.lines().map { it.trim(' ', '\t') }.firstOrNull { it.isNotEmpty() } ?: ""

    /**
     * Code blocks are named, not read out, links keep their text, and marks for emphasis, headings
     * and lists go.
     */
    fun plain(markdown: String): String {
        val lines = mutableListOf<String>()
        var inFence = false
        for (raw in markdown.split("\n")) {
            val line = raw.trim(' ', '\t')
            if (line.startsWith("```")) {
                if (!inFence) lines += "(code block)"
                inFence = !inFence
                continue
            }
            if (inFence) continue
            var text = line.trimStart('#')
            if (text.startsWith("- ") || text.startsWith("* ")) text = "• " + text.substring(2)
            if (text.startsWith("> ")) text = text.substring(2)
            text = unlinked(text).replace("**", "").replace("__", "").replace("`", "")
            lines += text.trim(' ', '\t')
        }
        // At most one blank line in a row.
        val out = mutableListOf<String>()
        for (line in lines) if (!(line.isEmpty() && (out.lastOrNull()?.isEmpty() ?: true))) out += line
        return out.joinToString("\n").trim()
    }

    /** "[text](url)" becomes "text"; an image becomes its alt text. */
    private fun unlinked(text: String): String {
        val out = StringBuilder()
        var rest = text
        while (true) {
            val open = rest.indexOf('[')
            if (open < 0) break
            val close = rest.indexOf(']', open)
            val end = if (close >= 0) rest.indexOf(')', close) else -1
            if (close < 0 || close + 1 >= rest.length || rest[close + 1] != '(' || end < 0) {
                // Not a link ("[]", "array[0]"): keep the bracket and look further on.
                out.append(rest, 0, open + 1)
                rest = rest.substring(open + 1)
                continue
            }
            out.append(rest.substring(0, open).removeSuffix("!"))
            out.append(rest, open + 1, close)
            rest = rest.substring(end + 1)
        }
        return out.append(rest).toString()
    }
}

/**
 * The rules of one voice session apart from any view: which phase shows, and which reply is
 * spoken, once. Port of the iOS `SessionState`.
 */
class VoiceSessionState {
    sealed interface Effect {
        data class Speak(val text: String, val replyId: String) : Effect
        data object StopSpeaking : Effect
    }

    var phase: VoicePhase = VoicePhase.Ready
        private set
    var conversation: VoiceConversation? = null
        private set

    /** A message was sent and the chat has not shown its run or reply yet. */
    var awaitingRun: Boolean = false
        private set

    /** What the person last said here, shown until the reply arrives. */
    var said: String? = null
        private set

    /** Why the last message or answer did not go through. */
    var problem: String? = null
        private set

    /** What was heard and not sent yet. */
    var draft: String? = null
        private set
    var isListening: Boolean = false
        private set

    private var seenFirst = false
    private var handledReplyId: String? = null

    /** Replies already read aloud or passed over; none is ever read twice. */
    private val settledReplyIds = mutableSetOf<String>()
    private var lastRevision: Int? = null
    private var isSpeaking = false

    /** The turn stopped looking for a reply: the last picture's "running" is not trusted until a new one comes. */
    private var stoppedLooking = false

    /**
     * This turn's words went and were not refused. Only then does Persi's run show as this turn's
     * wait: a turn whose phrase was refused or empty asked nothing, so a run already working in
     * the chat is not its to wait for.
     */
    private var sent = false

    /**
     * The chat's stream dropped while a reply was being written: its run is not known to be over,
     * so the turn keeps waiting for the whole reply until the chat is live again.
     */
    var replyCutOff: Boolean = false
        private set

    /**
     * This turn's words went and its answer was neither read nor known to be missing: a stream
     * that drops while the run works (a tool call, a finished interim line) leaves it unanswered.
     */
    private var answerPending = false

    /** The chat's computer is not connected: nothing sent now can run yet. */
    val isOffline: Boolean get() = conversation?.isLoaded == true && conversation?.machineOnline == false

    /** The reply to show: the latest one, unless a newer message of the person's is still waiting for its answer. */
    val shownReply: String? get() = if (isListening || awaitingRun) null else conversation?.reply

    /**
     * A new picture of the chat. [ours] is false when its latest reply answers an earlier turn's
     * question: that reply neither ends this turn's wait nor is read.
     */
    fun apply(update: VoiceConversation, speaks: Boolean, ours: Boolean = true): Effect? {
        // A picture older than one already shown changes nothing.
        update.revision?.let { revision ->
            lastRevision?.let { if (revision < it) return null }
            lastRevision = revision
        }
        val before = conversation
        conversation = update
        // Only the chat moving on is news again: a new reply, a request, or a run that starts or
        // ends. The same old "running" read once more is not.
        if (update.replyId != before?.replyId || update.reply != before?.reply || update.approval != before?.approval ||
            update.isRunning != before?.isRunning
        ) {
            stoppedLooking = false
        }
        // A reply found by this turn's own message id answers the words this turn sent: it was
        // not there before they went, and its row shows that the send ran.
        val ownAnswer = speaks && ours && update.answersOwn == true && update.replyId != null
        if (!seenFirst && update.isLoaded) {
            seenFirst = true
            // What was already there when the chat opened is never read out; this turn's own
            // answer, already in the first picture of a chat that loaded late, still is.
            if (!ownAnswer) {
                handledReplyId = update.replyId
                update.replyId?.let { settledReplyIds += it }
            }
        }
        // A reply only counts as new against a chat that had loaded.
        val newReply = ours && before?.isLoaded == true && update.replyId != before.replyId
        val wasAwaiting = awaitingRun
        // A run with a message queued behind it answers an earlier one (a stopped turn's, say).
        if (awaitingRun && ((update.isRunning && !update.hasQueued) || newReply || ownAnswer || update.approval != null || update.problem != null)) awaitingRun = false
        if (update.problem != null) {
            problem = update.problem
        } else if ((update.isRunning && !stoppedLooking) || newReply || (before?.problem != null && problem == before.problem)) {
            // The chat moved on: what went wrong before is no longer the news.
            problem = null
        }
        // A stale picture reads "not running" for a run it no longer sees. Only a live one ends it:
        // a reply being written while this turn's words count, or this turn's run seen working
        // with its answer still to come. A refused or timed-out turn waits on neither.
        replyCutOff = if (update.synchronized) false else replyCutOff ||
            (((update.replyStreaming && sent) || answerPending) && (before?.isRunning == true || wasAwaiting))
        var effect: Effect? = null
        // A reply that comes with a request waits: it is read once the request is answered. Only a
        // finished reply on a live picture is read or passed over: a fragment never settles its id.
        val id = update.replyId
        val text = update.reply
        if (seenFirst && (!update.isRunning || update.ownRunOver) && !awaitingRun && update.approval == null &&
            update.synchronized && !update.replyStreaming &&
            id != null && id != handledReplyId && id !in settledReplyIds && !text.isNullOrEmpty()
        ) {
            handledReplyId = id
            settledReplyIds += id
            if (speaks) {
                isSpeaking = true
                answerPending = false
                effect = Effect.Speak(text, id)
            }
        }
        // A live picture with this turn's run over and nothing read: no answer is coming.
        if (update.synchronized && !update.ownRunWorking && !awaitingRun) answerPending = false
        // A request covers the screen: the microphone does not stay open behind it.
        if (update.approval != null) isListening = false
        if (update.approval != null && isSpeaking) {
            isSpeaking = false
            effect = Effect.StopSpeaking
        }
        settle()
        return effect
    }

    /** The microphone opened. Speech stops: the phone never listens to itself. */
    fun startListening(): Effect? {
        isListening = true
        problem = null
        return stopSpeech()
    }

    /** Listening ended without words. */
    fun stopListening() {
        isListening = false
        settle()
    }

    /** Dictation returned words. They wait until sent or dropped. */
    fun heard(text: String): Effect? {
        isListening = false
        val words = text.trim()
        if (words.isEmpty()) { settle(); return null }
        draft = words
        problem = null
        return stopSpeech()
    }

    /** The person dropped what was heard. */
    fun discardDraft() {
        draft = null
        settle()
    }

    /** The person said something; it is on its way to Persi. */
    fun willSend(text: String): Effect? {
        draft = null
        said = text
        problem = null
        awaitingRun = true
        answerPending = true
        stoppedLooking = false
        sent = true
        return stopSpeech()
    }

    /**
     * The message or the answer was refused. A refusal is definitive: this turn's words never
     * ran, so every wait goes with them, also a cut-off stream a stale picture marked while the
     * words still waited for the socket (review round 5, F1).
     */
    fun failed(message: String) {
        clearWaits()
        problem = message
        settle()
    }

    /** The turn looked for a reply long enough and stops: no more Thinking on an old picture. */
    fun gaveUp(message: String) {
        awaitingRun = false
        answerPending = false
        replyCutOff = false
        stoppedLooking = true
        problem = message
        settle()
    }

    /**
     * The turn's reply wait ran out and its notice is said: that ends this turn's watch on its
     * reply. Every wait goes, the sent words with them, so text the run still adds while the
     * notice is fetched or spoken does not bring Thinking back (review round 5, F2).
     */
    fun timedOut(message: String) {
        clearWaits()
        gaveUp(message)
    }

    /**
     * The turn closed: nothing it waited for is this phone's to wait for any more. Every per-turn
     * flag goes (the run wait, the cut-off stream, the pending answer, the open microphone, the
     * draft), and the last picture's "running" is not shown again until the chat moves on, so
     * the next turn on the same seat starts from Ready and never inherits a wait.
     */
    fun closed() {
        clearWaits()
        isListening = false
        draft = null
        stoppedLooking = true
        settle()
    }

    /**
     * Every per-turn wait goes: the run wait, the pending answer, the cut-off stream and the sent
     * words a running chat counts against. Shared by a refusal and a close, so neither can leave
     * one of them behind to hold the phase at Thinking.
     */
    private fun clearWaits() {
        awaitingRun = false
        answerPending = false
        replyCutOff = false
        sent = false
    }

    fun speechFinished() {
        isSpeaking = false
        settle()
    }

    /** The person tapped while it was talking. */
    fun interrupt(): Effect? {
        if (!isSpeaking) return null
        isSpeaking = false
        settle()
        return Effect.StopSpeaking
    }

    private fun stopSpeech(): Effect? {
        val wasSpeaking = isSpeaking
        isSpeaking = false
        settle()
        return if (wasSpeaking) Effect.StopSpeaking else null
    }

    private fun settle() {
        phase = when {
            conversation?.approval != null -> VoicePhase.NeedsYou
            draft != null -> VoicePhase.Heard
            isListening -> VoicePhase.Listening
            awaitingRun || replyCutOff || (sent && conversation?.ownRunWorking == true && !stoppedLooking) -> VoicePhase.Thinking
            isSpeaking -> VoicePhase.Talking
            else -> VoicePhase.Ready
        }
    }
}
