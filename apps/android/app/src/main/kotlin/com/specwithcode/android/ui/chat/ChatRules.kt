package com.specwithcode.android.ui.chat

import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.RuntimeModeChoice
import com.specwithcode.sync.TeamRulesInfo
import com.specwithcode.sync.ThreadAction
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.TodoStep
import com.specwithcode.sync.TranscriptRow
import com.specwithcode.sync.rank

/**
 * What a chat says when Team rules stop it: paused by a broken file, or running above a limit,
 * with the way down when the phone can take it. Ported from the iPhone `ChatTeamRulesNotice`.
 * The phone does not yet see a ceiling carried from the machine the work came from, so only
 * this machine's own rules count.
 */
data class ChatTeamRulesNotice(
    val title: String,
    val message: String,
    /** The thread to lower and the mode to lower it to. */
    val thread: ThreadRef? = null,
    val switchTo: RuntimeModeChoice? = null,
) {
    val switchTitle: String? get() = switchTo?.let { "Switch to ${it.label}" }

    companion object {
        /** Nothing with no rules, so such a chat looks as it always did. */
        fun make(rules: TeamRulesInfo?, mode: RuntimeModeChoice?, thread: ThreadRef?): ChatTeamRulesNotice? {
            if (rules != null && rules.isHold) {
                val contact = rules.contact?.let { " See $it." } ?: ""
                return ChatTeamRulesNotice(
                    title = "Agents are paused by your team's rules",
                    message = "${rules.issues.firstOrNull() ?: "The team rules file has an error."} Fixing the file resumes agents without a restart.$contact",
                )
            }
            mode ?: return null
            val limit = rules?.ceiling ?: return null
            if (mode.rank <= limit.rank) return null
            return ChatTeamRulesNotice(
                title = "Above your team's limit",
                message = "${rules.setByLabel}. This thread uses ${mode.label}.",
                thread = thread,
                switchTo = if (thread == null) null else limit,
            )
        }
    }
}

/** The line under a chat's title, and where tapping it goes. Ported from the iPhone `ChatKindLine`. */
data class ChatKindLine(
    val text: String,
    /** The coordinator a thread's line goes back to; null when it goes nowhere. */
    val coordinator: ChatTarget? = null,
    /** What tapping the line does, read aloud. */
    val hint: String? = null,
) {
    companion object {
        /**
         * A coordinator names its machine. A thread reads "Thread in <project>", with the machine
         * for a personal project, whose copies are told apart by machine; with no project it
         * reads "Thread". Persi's chat has no line.
         */
        fun make(
            target: ChatTarget,
            machine: String,
            projectTitle: String?,
            project: ProjectRef?,
            projectKind: ProjectKind?,
        ): ChatKindLine? = when (target) {
            is ChatTarget.Aide -> null
            is ChatTarget.Project -> ChatKindLine(joined("Coordinator", machine))
            is ChatTarget.Thread -> {
                val title = projectTitle?.trim()?.takeIf { it.isNotEmpty() }
                if (title == null) {
                    ChatKindLine("Thread")
                } else {
                    val personal = projectKind == ProjectKind.Personal
                    val coordinator = project?.let { if (personal) ChatTarget.Aide(it) else ChatTarget.Project(it) }
                    ChatKindLine(
                        text = if (personal) joined("Thread in $title", machine) else "Thread in $title",
                        coordinator = coordinator,
                        hint = coordinator?.let { if (it is ChatTarget.Aide) "Opens $title" else "Opens the $title coordinator" },
                    )
                }
            }
        }

        private fun joined(text: String, machine: String): String = if (machine.isEmpty()) text else "$text · $machine"
    }
}

/** The empty conversation's title and message, by kind of chat. */
internal fun emptyTranscriptText(target: ChatTarget, title: String, machine: String): Pair<String, String> = when (target) {
    is ChatTarget.Aide -> "What should we build?" to "Ask a question or tell Persi what to start on your machines."
    is ChatTarget.Project -> title to "Tell the coordinator what to work on. It plans the work and starts threads."
    is ChatTarget.Thread -> "No messages yet" to "Messages you send here go to this thread on $machine."
}

internal object ChatRules {
    /** What the chat shows once a thread action is done: Archive and Delete leave, Mark unread and Resolve toast. */
    fun after(action: ThreadAction): ChatEvent? = when (action) {
        ThreadAction.Archive, ThreadAction.Delete -> ChatEvent.Leave
        ThreadAction.MarkUnread -> ChatEvent.Toast("Marked unread")
        ThreadAction.Resolve -> ChatEvent.Toast("Resolved")
        else -> null
    }

    /** The "Show earlier messages" label: loading, a retry after a failed page, or a plain show. */
    fun earlierLabel(loading: Boolean, error: String?): String = when {
        loading -> "Loading earlier messages…"
        error != null -> "Retry earlier messages"
        else -> "Show earlier messages"
    }

    /** Cached content with nothing held on the phone has nothing to show without the machine. */
    fun earlierEnabled(loading: Boolean, hidden: Int, stale: Boolean): Boolean = !loading && !(hidden == 0 && stale)

    /**
     * Whether "Scroll to latest" is away: the newest line is more than 200 dp below the screen to
     * show it, and under 80 dp to hide it again, so a reply resting near either edge never flips
     * it back and forth. [distanceDp] is rounded to 10 dp steps first.
     */
    fun nearBottom(was: Boolean, distanceDp: Float): Boolean {
        val stepped = Math.round(distanceDp / 10f) * 10f
        return when {
            was && stepped > 200f -> false
            !was && stepped < 80f -> true
            else -> was
        }
    }

    /** The checklist chip's words: "Provider checklist · 2/5". */
    fun planChip(completed: Int, total: Int): String = "Provider checklist · $completed/$total"

    /** The last checklist row, which the chip scrolls to. */
    fun lastPlanId(rows: List<TranscriptRow>): String? = rows.lastOrNull { it.kind is TranscriptRow.Kind.Plan }?.id

    /** "1 of 3" on the access card while others wait behind it. */
    fun accessQueueText(waiting: Int): String? = if (waiting > 1) "1 of $waiting" else null
}

/** What changes at the tail as it grows in place: a streaming reply's or thought's length, a fold's state, checklist progress. */
internal fun TranscriptRow.tailSignature(): Int = when (val kind = kind) {
    is TranscriptRow.Kind.Assistant -> kind.markdown.length
    is TranscriptRow.Kind.Reasoning -> kind.text.length
    is TranscriptRow.Kind.Plan -> kind.steps.count { it.status == TodoStep.Status.Completed }
    is TranscriptRow.Kind.Fold -> listOf(kind.summary, kind.expanded, kind.running, kind.failures).hashCode()
    is TranscriptRow.Kind.Tool -> kind.status.ordinal
    else -> 0
}
