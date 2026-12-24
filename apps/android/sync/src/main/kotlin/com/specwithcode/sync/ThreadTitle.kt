package com.specwithcode.sync

/** The title a thread row shows. Port of the iOS `ThreadTitle`. */
object ThreadTitle {
    /**
     * The thread's title, "New thread" when it has none, and "Imported session" when a desktop
     * that predates the import fix stored a session's first raw line, such as
     * `<environment_context>`. That desktop renames the thread once it updates; until then the
     * row must not print markup.
     */
    fun shown(raw: String): String {
        val title = raw.trim()
        if (title.isEmpty()) return "New thread"
        return if (isHarnessMarkup(title)) "Imported session" else title
    }

    /**
     * Mirrors the server's `isHarnessMarkupTitle`; both run packages/shared/src/threadList.cases.json.
     * Only a block a harness writes counts. `<Button>` or `<T>` is a title a person typed.
     */
    fun isHarnessMarkup(title: String): Boolean {
        val trimmed = title.trim()
        if (AGENTS_HEADING.containsMatchIn(trimmed)) return true
        if (APP_LEADS.any { it.containsMatchIn(trimmed) }) return true
        if (!trimmed.startsWith("<")) return false
        val rest = trimmed.substring(1)
        // ASCII only, as the server's `\w` reads a tag name.
        val first = rest.firstOrNull() ?: return false
        if (!first.isAsciiLetter()) return false
        val name = rest.takeWhile { it.isAsciiLetter() || it in '0'..'9' || it in "_:-" }
        // The name ends the title (cut off by its length) or the tag goes on.
        val next = rest.getOrNull(name.length)
        if (next != null && next !in ">/ \t") return false
        harnessAttribute[name]?.let { attribute ->
            return trimmed == "<$name>" || trimmed.startsWith("<$name $attribute")
        }
        return name in harnessBlocks || name.startsWith("command-")
    }

    private fun Char.isAsciiLetter() = this in 'a'..'z' || this in 'A'..'Z'

    private val AGENTS_HEADING = Regex("""^#+ AGENTS\.md instructions""")

    /**
     * The heading of the project context the desktop puts in front of a turn, or one of its
     * `[Persi: …]` notes, as an earlier import stored it. Mirrors the server's `isAppLeadTitle`.
     */
    private val APP_LEADS = listOf(
        Regex("""^Project context \([^)\n]+\)( — (current snapshot|changed sections)|${'$'})"""),
        Regex(
            """^\[Persi(: (the agent in thread "|the coordinator on linked machine "|routine "|a tool caller sent this message|this thread still shows the user a decision)| owner check, from project names, not the user's words:)""",
        ),
    )

    /** Block names that are also words a person types count only with the attribute their harness always writes, or as the whole title. */
    private val harnessAttribute = mapOf("wake" to "reason=", "relay" to "from=", "image" to "name=")

    /** Blocks a harness writes and a person does not, in the case every harness writes them. */
    private val harnessBlocks = setOf(
        "environment_context", "system-reminder", "system_reminder", "user_instructions", "skills_instructions",
        "collaboration_mode", "turn_aborted", "subagent_notification", "task-notification", "scheduled-task",
        "wake", "relay", "local-command-stdout", "local-command-stderr", "local-command-caveat",
        "bash-input", "bash-stdout", "bash-stderr", "user-prompt-submit-hook", "session-start-hook",
        "ide_opened_file", "ide_selection", "image",
    )
}
