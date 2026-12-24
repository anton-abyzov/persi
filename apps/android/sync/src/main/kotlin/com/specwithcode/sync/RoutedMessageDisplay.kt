package com.specwithcode.sync

import com.specwithcode.wire.ActorKind

/**
 * What a transcript shows for a message the server stored with a routing header. The stored
 * text keeps its header, since routing reads it; only the row changes. Ported from the iOS
 * `RoutedMessageDisplay`, which mirrors `packages/shared/src/routedMessage.ts`.
 */
object RoutedMessageDisplay {
    /** A request the personal assistant routed to a project's coordinator. */
    data class RoutedMessage(val assistantTitle: String, val threadId: String, val messageId: String, val note: String?, val words: String)

    /** A reply typed in a worker on another machine, as earlier versions sent it to the coordinator. */
    data class ThreadReply(val threadId: String, val environmentId: String, val title: String, val words: String)

    private val routedHeader = Regex(
        """^Routed from personal assistant "([^"\n]*)" \(thread (\S+), message (\S+)\)\.(?: Assistant note: ([^\n]*?))? The text after this line is the user's own request\.\n\n""",
    )
    private val threadReplyHeader = Regex("""^Regarding thread (\S+) on machine (\S+) \((.*)\):\n\n""")
    private val machineIdShape = Regex("^[0-9a-f-]{8,}$", RegexOption.IGNORE_CASE)
    private const val COORDINATOR_SEND = "coordinator-send:"
    private val listeningNote = Regex("""\((Sent by voice from [^.()]+|Сказано голосом с [^.()]+)\. [^()]*\)\s*""")

    /** The origin and the user's words, or null when the text carries no routing header. */
    fun parseRoutedMessage(text: String): RoutedMessage? {
        val match = routedHeader.find(text) ?: return null
        val groups = match.groups
        return RoutedMessage(
            groups[1]?.value ?: "",
            groups[2]?.value ?: "",
            groups[3]?.value ?: "",
            groups[4]?.value,
            text.substring(match.range.last + 1),
        )
    }

    /** The target and the user's words, or null when the text carries no such header. */
    fun parseRoutedThreadReply(text: String): ThreadReply? {
        val match = threadReplyHeader.find(text) ?: return null
        val (thread, environment, title) = match.destructured
        return ThreadReply(thread, environment, title, text.substring(match.range.last + 1))
    }

    /** The text to show for a routed reply, without its IDs; other text comes back unchanged. */
    fun routedThreadReplyDisplayText(text: String, machineLabel: (String) -> String): String {
        val reply = parseRoutedThreadReply(text) ?: return text
        val title = reply.title.trim().ifEmpty { "another thread" }
        // A machine this device has no name for resolves to its ID, which stays out of sight too.
        // An unnamed one without an ID's shape is a person's own "Regarding thread x on machine y".
        val label = machineLabel(reply.environmentId)
        val unnamed = label == reply.environmentId
        if (unnamed && !machineIdShape.matches(label)) return text
        val machine = if (unnamed) "another machine" else label
        return "Regarding $title on $machine:\n\n${reply.words}"
    }

    /** The server's one-line wrapper around a worker follow-up, current form or the one before message IDs. */
    fun stripWorkerFollowUp(text: String, sourceThreadId: String, messageId: String): String? {
        val tail = ". Review that thread and decide whether to reuse it or route elsewhere.\n\n"
        for (prefix in listOf(
            "User follow-up from selected worker $sourceThreadId, message $messageId$tail",
            "User follow-up from selected worker $sourceThreadId$tail",
        )) {
            if (text.startsWith(prefix)) return text.substring(prefix.length)
        }
        return null
    }

    /**
     * A voice message as the person said it: without the note for the agent that it carries at
     * its end, from any surface, in English or Russian.
     */
    fun withoutListeningNote(text: String): String {
        // Found from the end and matched once there: a long message costs no scan.
        var open = text.lastIndexOf("(Sent by voice from ")
        if (open < 0) open = text.lastIndexOf("(Сказано голосом с ")
        if (open < 0 || !listeningNote.matches(text.substring(open))) return text
        return text.substring(0, open).trimEnd()
    }

    /**
     * The text a user row shows. Only the person's own messages are rewritten: one the assistant
     * routed or a coordinator forwarded shows the person's words, and a reply from another machine
     * shows its thread's title and machine name instead of their IDs. Without [machineLabel] a
     * reply keeps its stored text.
     */
    fun text(text: String, messageId: String, createdBy: ActorKind, senderThreadId: String?, machineLabel: ((String) -> String)?): String {
        if (createdBy != ActorKind.User) return text
        // The note a voice message carries for the agent is not the person's words.
        val spoken = withoutListeningNote(text)
        if (senderThreadId != null && messageId.startsWith(COORDINATOR_SEND)) {
            parseRoutedMessage(spoken)?.takeIf { it.threadId == senderThreadId }?.let { return it.words }
            if (messageId.removePrefix(COORDINATOR_SEND).isNotBlank()) {
                stripWorkerFollowUp(spoken, senderThreadId, messageId)?.let { return it }
            }
        }
        return machineLabel?.let { routedThreadReplyDisplayText(spoken, it) } ?: spoken
    }
}
