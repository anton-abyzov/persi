package com.specwithcode.sync

import com.specwithcode.wire.ThreadShell

/** "1 needs you", "2 need you": the one way a count of attention is said. */
fun needsYouLabel(count: Int): String = "$count ${if (count == 1) "needs" else "need"} you"

/**
 * The desktop's rules for what a quiet thread is waiting on, from `reportWaitReason` and
 * `threadDependencyWait`, so every app sorts a thread the same way.
 */
object ThreadAttention {
    private val fence = Regex("```[\\s\\S]*?```")
    private val paragraph = Regex("\\n\\s*\\n")
    private val asksPerson = Regex("(?i)\\b(?:you|your|anton|approve|approval|permission|decision|sign[ -]?in|license|credential)\\b")
    private val markup = Regex("[*_`]")
    private val wait = Regex("(?i)(?:^|[.!]\\s+)(?:(?:blockers?|blocked)\\s*:\\s*)?(?:now\\s+)?(?:waiting (?:on|for)|wait for|blocked (?:on|by))\\s+(.+)")
    private val ci = Regex("(?i)^(?:the\\s+)?(?:CI|checks?|builds?|tests?)(?:\\b|$)")
    private val review = Regex("(?i)^(?:a\\s+|the\\s+|fresh\\s+)*(?:review|reviewer)(?:\\b|$)")
    private val merge = Regex("(?i)^(?:(?:(?:the|a)\\s+)?(?:PRs?|pull requests?)(?:\\b|$)|(?:the\\s+)?merge\\b|#[0-9]+.*\\bmerg)")
    private val agents = Regex("(?i)^(?:the\\s+|my\\s+)?(?:subagents?|agents?|workers?)(?:\\b|$)")

    /**
     * An explicit dependency wait in a blocker's final prose paragraph, which is never a request
     * for the reader; null when it asks the person anything.
     */
    fun reportWaitReason(text: String): String? {
        val unfenced = text.replace(fence, "")
        val prose = unfenced.split(paragraph).last().trim()
        if (prose.startsWith(">") || prose.contains("?")) return null
        if (asksPerson.containsMatchIn(prose)) return null
        val plain = prose.replace(markup, "")
        val dependency = wait.find(plain)?.groupValues?.get(1) ?: return null
        return when {
            ci.containsMatchIn(dependency) -> "Waiting for CI"
            review.containsMatchIn(dependency) -> "Waiting for review"
            merge.containsMatchIn(dependency) -> "Waiting for PR merge"
            agents.containsMatchIn(dependency) -> "Waiting for subagents"
            else -> null
        }
    }

    /** A child's report is read by an agent, not the person (`reportsToParentAgent`, with no coordinator named). */
    fun reportsToParentAgent(thread: ThreadShell): Boolean = StatusAttention.reportsToParentAgent(StatusShell(thread, ""))

    /** True when a blocker line says nothing blocks the work (`isNoBlockerText`). */
    fun isNoBlockerText(text: String): Boolean = NoBlocker.isNoBlockerText(text)

    /**
     * The ask lives only in the thread's last message: the report's own Blockers, on a thread
     * that is not resolved, not running and asks nothing else. A resumed turn supersedes it.
     */
    fun needsReply(thread: ThreadShell): Boolean {
        val shell = StatusShell(thread, "")
        if (shell.settled || thread.pendingRuntimeRequest != null || shell.runtimeActive) return false
        val blocker = thread.reportedBlocker?.trim()
        if (blocker.isNullOrEmpty() || NoBlocker.isNoBlockerText(blocker)) return false
        return !StatusAttention.reportsToParentAgent(shell) && reportWaitReason(blocker) == null
    }

    /** What a thread is waiting on other than the person (`threadDependencyWait`): words for its row. */
    fun dependencyWait(thread: ThreadShell): String? = StatusAttention.dependencyWait(StatusShell(thread, ""))
}
