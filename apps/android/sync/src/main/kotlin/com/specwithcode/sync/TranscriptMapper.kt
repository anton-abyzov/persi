package com.specwithcode.sync

import com.specwithcode.wire.AccessRequestScope
import com.specwithcode.wire.AccessRequestStatus
import com.specwithcode.wire.ApprovalOption
import com.specwithcode.wire.ActorKind
import com.specwithcode.wire.NotificationOutcome
import com.specwithcode.wire.ChatAttachment
import com.specwithcode.wire.MessageRole
import com.specwithcode.wire.PlanArtifact
import com.specwithcode.wire.PlanStatus
import com.specwithcode.wire.PlanStep
import com.specwithcode.wire.PlanStepStatus
import com.specwithcode.wire.ProviderApprovalDecision
import com.specwithcode.wire.ProviderFailureClass
import com.specwithcode.wire.RunStatus
import com.specwithcode.wire.RuntimeRequest
import com.specwithcode.wire.RuntimeRequestKind
import com.specwithcode.wire.ThreadProjection
import com.specwithcode.wire.TurnItem
import com.specwithcode.wire.TurnItemStatus
import com.specwithcode.wire.TurnItemVisibility
import com.specwithcode.wire.WireJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Duration
import kotlin.math.roundToLong

/** A user message the machine holds, for matching optimistic rows to their echo. */
data class ReceivedUserMessage(
    val id: String,
    val messageId: String,
    val text: String,
    /** The attachments' file names, which a coordinator send matches on along with the text. */
    val attachmentNames: List<String> = emptyList(),
)

/** Maps a thread projection to the rows and composer state a [ChatSession] shows. */
object TranscriptMapper {
    private fun internal(id: String, actor: ActorKind) = actor == ActorKind.Agent || actor == ActorKind.System ||
        listOf("remote-worker-wake:", "remote-worker-waiting:", "remote-worker-lost:", "launched-worker-wake:", "coordinator-message:", "coordinator-message-digest:").any { id.startsWith(it) }

    private val wakes = listOf("remote-worker-wake:", "remote-worker-waiting:", "remote-worker-lost:", "launched-worker-wake:")

    private fun peer(id: String) = id.startsWith("coordinator-message:") || id.startsWith("coordinator-message-digest:")

    /**
     * Rows in timeline order, then messages waiting in the queue. Item types this build does not
     * know are skipped. [machineLabel] names a machine by its environment id, for routed messages
     * that carry one.
     */
    fun rows(projection: ThreadProjection, environmentId: String, machineLabel: ((String) -> String)? = null): List<TranscriptRow> {
        val requests = projection.runtimeRequests.associateBy { it.id }
        val messages = projection.messages.associateBy { it.id }
        val byRun = projection.runs.associate { it.id to it.userMessageId }
        val timeline = projection.visibleTurnItems.sortedBy { it.position }.mapNotNull { row ->
            val stored = (row.item.content as? TurnItem.Content.UserMessageContent)?.value
            val sender = stored?.takeIf { it.senderThreadId == null }?.let { messages[it.messageId]?.senderThreadId }
            val item = if (stored != null && sender != null) {
                row.item.copy(content = TurnItem.Content.UserMessageContent(stored.copy(senderThreadId = sender)))
            } else row.item
            val kind = kind(item, requests, environmentId, machineLabel) ?: return@mapNotNull null
            val user = (item.content as? TurnItem.Content.UserMessageContent)?.value
            val notification = (item.content as? TurnItem.Content.NotificationContent)?.value
            // A coordinator run can emit unrelated notifications too. Only join the receiver's
            // own updated summary to the frame that started that run.
            val joined = notification?.takeIf {
                it.outcome == NotificationOutcome.Updated && it.summary.startsWith("From ") && it.summary.contains("'s coordinator: ")
            }?.let { note ->
                byRun[item.runId]?.takeIf { id ->
                    val record = messages[id]
                    id.startsWith("coordinator-message:") && record != null && record.text.startsWith("Message from ") &&
                        (record.notification == null || record.notification?.summary == note.summary)
                }
            }
            val id = user?.messageId ?: joined
            val record = messages[id]
            val note = notification ?: record?.notification
            val agent = user?.createdBy == ActorKind.Agent || record?.createdBy == ActorKind.Agent
            val peerRow = id != null && peer(id)
            val frame = if (peerRow) {
                user?.text?.takeIf { it.isNotBlank() } ?: record?.text?.takeIf { it.isNotBlank() }
            } else null
            // A peer row shows only what its whole frame proposes; anything else is hidden, as on
            // iPhone. An empty receipt reads as hidden.
            val hiddenPeer = peerRow && (frame == null || !TranscriptFolding.isPeerFrame(frame.trim()))
            val reply = (item.content as? TurnItem.Content.AssistantMessageContent)?.value?.takeIf { it.attachments.isNullOrEmpty() }
            val status = reply?.takeIf { !it.streaming && TranscriptFolding.routineStatus(it.text.trim()) }
            val wake = user != null && wakes.any { user.messageId.startsWith(it) }
            val receipt = if (hiddenPeer) "" else frame ?: status?.text ?: note?.summary ?: user?.takeIf {
                internal(it.messageId, it.createdBy) || (record != null && internal(record.id, record.createdBy))
            }?.text
            TranscriptRow(row.id, withheld(placed(kind, row.visibility), row), receipt,
                messageId = user?.messageId,
                runId = item.runId,
                workerMessage = (id != null && peer(id)) || agent,
                routedWords = (kind as? TranscriptRow.Kind.User)?.text?.takeIf { user != null && it != user.text },
                receiptFailure = if (hiddenPeer) null else when (note?.outcome) {
                    NotificationOutcome.Failed -> "failed"
                    NotificationOutcome.Cancelled -> "stopped"
                    else -> null
                },
                agentAttention = if (kind is TranscriptRow.Kind.Subagent) when (item.status) {
                    TurnItemStatus.Failed -> "Failed"
                    TurnItemStatus.Waiting -> "Waiting"
                    else -> null
                } else null,
                progress = reply != null && status == null && TranscriptFolding.progressOnly(reply.text),
                receiptSource = when {
                    frame != null || status != null -> null
                    note != null -> TranscriptRow.ReceiptSource.Notification
                    wake -> TranscriptRow.ReceiptSource.Wake
                    else -> null
                },
            )
        }
        return timeline + queuedRows(projection, machineLabel)
    }

    /**
     * Messages queued behind the active run. They have no turn item until their run starts, so
     * they come from the runs and messages, in queue order. Automatic notification runs are left out.
     */
    internal fun queuedRows(projection: ThreadProjection, machineLabel: ((String) -> String)? = null): List<TranscriptRow> {
        val inTimeline = userMessages(projection).map { it.messageId }.toSet()
        val messages = projection.messages.associateBy { it.id }
        return projection.runs
            .filter { it.status == RunStatus.Queued && it.userMessageId !in inTimeline }
            .sortedWith(compareBy({ it.queuePosition ?: it.ordinal }, { it.ordinal }))
            .mapNotNull { run ->
                val message = messages[run.userMessageId]
                if (message?.notification != null) return@mapNotNull null
                val state = if (run.queueHeld == true) UserMessageState.Held else UserMessageState.Queued
                val text = message?.let { RoutedMessageDisplay.text(it.text, it.id, it.createdBy, it.senderThreadId, machineLabel) }
                TranscriptRow(
                    "queued:${run.id}",
                    TranscriptRow.Kind.User(text ?: "Queued message", state, (message?.attachments ?: emptyList()).map(::attachment)),
                    messageId = run.userMessageId,
                    receipt = message?.takeIf { internal(it.id, it.createdBy) }?.text,
                    workerMessage = message?.createdBy == ActorKind.Agent || peer(run.userMessageId),
                    routedWords = text?.takeIf { it != message?.text },
                    receiptSource = if (wakes.any { run.userMessageId.startsWith(it) }) TranscriptRow.ReceiptSource.Wake else null,
                )
            }
    }

    /** An access request inherited from another thread (a fork, or synthetic) is not answered here. */
    internal fun placed(kind: TranscriptRow.Kind, visibility: TurnItemVisibility): TranscriptRow.Kind {
        if (kind !is TranscriptRow.Kind.Access || visibility == TurnItemVisibility.Local) return kind
        return TranscriptRow.Kind.Access(kind.request.copy(isInherited = true))
    }

    /** Whole seconds a settled thought took; null while streaming or unmeasured (replayed items). */
    internal fun thoughtSeconds(item: TurnItem): Int? {
        val started = item.startedAt ?: return null
        val completed = item.completedAt ?: return null
        val seconds = (Duration.between(started, completed).toMillis() / 1000.0).roundToLong().toInt()
        return if (seconds >= 1) seconds else null
    }

    /** [machineLabel] names a machine by its environment id; without it a routed reply keeps its stored text. */
    fun kind(
        item: TurnItem,
        requests: Map<String, RuntimeRequest> = emptyMap(),
        environmentId: String,
        machineLabel: ((String) -> String)? = null,
    ): TranscriptRow.Kind? =
        when (val content = item.content) {
            is TurnItem.Content.UserMessageContent -> {
                val message = content.value
                val text = RoutedMessageDisplay.text(message.text, message.messageId, message.createdBy, message.senderThreadId, machineLabel)
                TranscriptRow.Kind.User(text, attachments = message.attachments.map(::attachment))
            }

            is TurnItem.Content.AssistantMessageContent ->
                TranscriptRow.Kind.Assistant(content.value.text, content.value.streaming)

            is TurnItem.Content.ReasoningContent -> {
                val reasoning = content.value
                if (reasoning.text.isEmpty() && !reasoning.streaming) null
                else TranscriptRow.Kind.Reasoning(reasoning.text, reasoning.streaming, thoughtSeconds(item))
            }

            is TurnItem.Content.CommandExecutionContent -> {
                val command = content.value
                val failed = command.outputIndicatesFailure == true || (command.exitCode?.let { it != 0 } ?: false)
                TranscriptRow.Kind.Tool("Ran ${firstLine(command.input)}", detail(command.output), "terminal", toolStatus(item.status, failed))
            }

            is TurnItem.Content.FileChangeContent -> {
                val change = content.value
                val count = change.changes?.size ?: 0
                val title = if (count > 1) "Edited $count files" else "Edited ${fileName(change.fileName)}"
                TranscriptRow.Kind.Tool(title, lineCounts(change.additions, change.deletions), "pencil", toolStatus(item.status))
            }

            is TurnItem.Content.FileSearchContent -> {
                val search = content.value
                val title = search.pattern?.let { "Searched for ${firstLine(it)}" } ?: "Searched files"
                TranscriptRow.Kind.Tool(title, search.results?.let(::resultCount), "magnifyingglass", toolStatus(item.status))
            }

            is TurnItem.Content.WebSearchContent -> {
                val search = content.value
                val title = search.patterns?.firstOrNull()?.let { "Searched the web for ${firstLine(it)}" } ?: "Searched the web"
                TranscriptRow.Kind.Tool(title, search.results?.let(::resultCount), "globe", toolStatus(item.status))
            }

            is TurnItem.Content.DynamicToolContent -> {
                val tool = content.value
                val name = tool.toolName ?: item.title ?: item.toolSource?.name ?: "Tool"
                val presentation = ToolPresentation(name, tool.output, toolStatus(item.status) == ToolStatus.Failed)
                TranscriptRow.Kind.Tool(presentation.title, presentation.detail, "wrench.and.screwdriver", toolStatus(item.status, presentation.failed))
            }

            is TurnItem.Content.TodoListContent -> TranscriptRow.Kind.Plan(content.value.steps.map(::todoStep))

            is TurnItem.Content.ProposedPlanContent -> TranscriptRow.Kind.ProposedPlan(content.value.markdown)

            is TurnItem.Content.ApprovalRequestContent -> {
                val request = content.value
                val resolved = requests[request.requestId]?.let { !it.isPending } ?: !item.isInFlight
                TranscriptRow.Kind.Approval(
                    requestId = request.requestId,
                    prompt = request.prompt ?: approvalPrompt(request.requestKind, request.appName),
                    resolved = resolved,
                    kind = request.requestKind.rawValue,
                    options = (request.options ?: emptyList()).mapNotNull(::approvalChoice),
                )
            }

            is TurnItem.Content.UserInputRequestContent -> {
                val request = content.value
                val resolved = requests[request.requestId]?.let { !it.isPending } ?: (request.isAnswered || !item.isInFlight)
                val prompt = request.questions.map { it.question }.filter { it.isNotEmpty() }.joinToString("\n")
                TranscriptRow.Kind.Question(request.requestId, prompt.ifEmpty { "A question is waiting for your answer." }, resolved)
            }

            is TurnItem.Content.AccessRequestContent -> TranscriptRow.Kind.Access(accessRow(content.value, item))

            is TurnItem.Content.SubagentContent -> {
                val subagent = content.value
                val title = item.title ?: firstLine(subagent.prompt)
                TranscriptRow.Kind.Subagent(
                    title.ifEmpty { "Subagent" },
                    subagent.childThreadId?.let { ThreadRef(environmentId, it) },
                    isRunning = item.isInFlight,
                )
            }

            is TurnItem.Content.ErrorContent -> {
                val failure = content.value.failure
                TranscriptRow.Kind.Error(
                    failure.message.ifEmpty { "Something went wrong." },
                    isUsageLimit = failure.failureClass == ProviderFailureClass.UsageLimit || failure.code == "usage_limit",
                    resetAt = failure.resetAt,
                )
            }

            is TurnItem.Content.SystemNoticeContent -> TranscriptRow.Kind.Notice(content.value.message)

            is TurnItem.Content.NotificationContent -> TranscriptRow.Kind.Notice(content.value.summary)

            is TurnItem.Content.SecretRequestContent -> TranscriptRow.Kind.Notice(secretNotice(content.value))

            is TurnItem.Content.Unknown -> null
        }

    /**
     * The phone never takes a secret, so a request shows as a notice: where to answer it while
     * it waits, otherwise how it was answered.
     */
    fun secretNotice(request: com.specwithcode.wire.SecretRequest): String {
        val trimmed = request.label.trim()
        val label = trimmed.ifEmpty { "a secret" }
        val outcome = when (request.secretStatus) {
            com.specwithcode.wire.SecretRequestStatus.Pending -> return "Waiting for $label. Enter it on your computer or the desktop app."
            com.specwithcode.wire.SecretRequestStatus.Saved -> "Saved securely and kept private"
            com.specwithcode.wire.SecretRequestStatus.Declined -> "Declined"
            // Cancelled, or a status this build does not know: nothing left to answer.
            else -> "Request ended"
        }
        return "${trimmed.ifEmpty { "Secret" }}: $outcome"
    }

    /** A run holds the thread now. */
    fun isRunning(projection: ThreadProjection): Boolean = projection.activeRun != null

    /** The latest run's predicted next prompt, once that run has completed, as the machine's setting allows. */
    fun promptSuggestion(projection: ThreadProjection, mode: String = "all"): String? {
        if (mode == "off") return null
        val run = projection.latestRun ?: return null
        if (run.status != RunStatus.Completed) return null
        if (mode == "native" && run.promptSuggestion?.source == "generated") return null
        return run.promptSuggestion?.text?.trim()?.ifEmpty { null }
    }

    fun queuedCount(projection: ThreadProjection): Int = projection.runs.count { it.status == RunStatus.Queued }

    /** Progress of the current todo list: the newest one not superseded. */
    fun planProgress(projection: ThreadProjection): PlanProgress? {
        for (plan in projection.plans.asReversed()) {
            if (plan.status == PlanStatus.Superseded) continue
            val content = plan.content as? PlanArtifact.Content.TodoList ?: continue
            if (content.steps.isEmpty()) continue
            return PlanProgress(content.steps.count { it.status == PlanStepStatus.Completed }, content.steps.size)
        }
        return null
    }

    /** User message items, for matching optimistic rows to their echo. */
    internal fun userMessages(projection: ThreadProjection): List<ReceivedUserMessage> = projection.turnItems.mapNotNull { item ->
        val content = item.content as? TurnItem.Content.UserMessageContent ?: return@mapNotNull null
        ReceivedUserMessage(item.id, content.value.messageId, content.value.text, content.value.attachments.map { it.name })
    }

    /**
     * Every user message the machine holds: timeline items, then messages that have none yet
     * (queued ones). Ids of the latter are prefixed so the two kinds never collide.
     */
    fun receivedUserMessages(projection: ThreadProjection): List<ReceivedUserMessage> {
        val items = userMessages(projection)
        val inTimeline = items.map { it.messageId }.toSet()
        val waiting = projection.messages
            .filter { it.role == MessageRole.User && it.id !in inTimeline }
            .map { ReceivedUserMessage("message:${it.id}", it.id, it.text, it.attachments.map { a -> a.name }) }
        return items + waiting
    }

    // Helpers

    internal fun attachment(value: ChatAttachment) =
        TranscriptAttachment(id = value.id, name = value.name, mimeType = value.mimeType, isImage = value.isImage)

    internal fun todoStep(step: PlanStep): TodoStep {
        val status = when (step.status) {
            PlanStepStatus.Completed -> TodoStep.Status.Completed
            PlanStepStatus.Running -> TodoStep.Status.Running
            else -> TodoStep.Status.Pending
        }
        return TodoStep(step.id, step.text, status)
    }

    internal fun toolStatus(status: TurnItemStatus, failed: Boolean = false): ToolStatus = when (status) {
        TurnItemStatus.Pending, TurnItemStatus.Running, TurnItemStatus.Waiting -> ToolStatus.Running
        TurnItemStatus.Failed, TurnItemStatus.Cancelled, TurnItemStatus.Interrupted -> ToolStatus.Failed
        else -> if (failed) ToolStatus.Failed else ToolStatus.Completed
    }

    internal fun approvalChoice(option: ApprovalOption): ApprovalChoice? {
        val decision = when (option.decision) {
            ProviderApprovalDecision.Accept -> ApprovalDecision.Approve
            ProviderApprovalDecision.AcceptForSession -> ApprovalDecision.ApproveForSession
            ProviderApprovalDecision.AcceptAlways -> ApprovalDecision.ApproveAlways
            ProviderApprovalDecision.Decline -> ApprovalDecision.Deny
            ProviderApprovalDecision.Cancel -> ApprovalDecision.Cancel
            // A choice this version does not know is left out rather than sent as another.
            else -> return null
        }
        return ApprovalChoice(decision, option.label, option.warning)
    }

    internal fun accessRow(request: TurnItem.AccessRequest, item: TurnItem): AccessRequestRow {
        val subjects = request.subjects.map { subject ->
            AccessRequestRow.Subject(
                kind = subject.kind.rawValue,
                key = subject.key,
                label = subject.label,
                detail = subject.detail,
                hostLabel = subject.hostLabel,
                platform = subject.platform,
                iconPng = subject.icon?.takeIf { it.mimeType == "image/png" }?.pngData,
            )
        }
        return AccessRequestRow(item.threadId, item.id, request.accessTitle, request.reason, subjects, accessState(request))
    }

    internal fun accessState(request: TurnItem.AccessRequest): AccessRequestRow.State = when (request.accessStatus) {
        AccessRequestStatus.Pending -> AccessRequestRow.State.Pending
        AccessRequestStatus.Allowed ->
            if (request.accessScope == AccessRequestScope.Machine) AccessRequestRow.State.AllowedOnMachine else AccessRequestRow.State.AllowedInThread
        AccessRequestStatus.Denied -> AccessRequestRow.State.Denied
        // Cancelled, or a status this build does not know: nothing left to answer.
        else -> AccessRequestRow.State.Ended
    }

    internal fun approvalPrompt(kind: RuntimeRequestKind, appName: String?): String = when (kind) {
        RuntimeRequestKind.Command -> "Allow this command?"
        RuntimeRequestKind.FileRead -> "Allow reading these files?"
        RuntimeRequestKind.FileChange -> "Allow these file changes?"
        RuntimeRequestKind.McpElicitation -> appName?.let { "$it is asking for input." } ?: "A tool is asking for input."
        RuntimeRequestKind.DynamicToolCall -> "Allow this tool call?"
        else -> "Allow this action?"
    }

    private fun resultCount(results: List<*>): String = if (results.size == 1) "1 result" else "${results.size} results"

    internal fun lineCounts(additions: Int?, deletions: Int?): String? =
        if (additions == null && deletions == null) null else "+${additions ?: 0} −${deletions ?: 0}"

    internal fun fileName(path: String): String {
        val name = path.trimEnd('/').substringAfterLast('/')
        return name.ifEmpty { path }
    }

    internal fun firstLine(text: String): String {
        val line = text.lineSequence().firstOrNull { it.isNotEmpty() } ?: text
        val trimmed = line.trim()
        return if (trimmed.length > 200) trimmed.take(200) + "…" else trimmed
    }

    internal fun detail(output: String?): String? {
        val trimmed = output?.trim() ?: return null
        if (trimmed.isEmpty()) return null
        val limit = 2_000
        return if (trimmed.length > limit) "…" + trimmed.takeLast(limit) else trimmed
    }
}

/**
 * Human-facing activity titles. The tool's name stays in the detail, including for unknown
 * tools: a Persi tool by its own name, any other by the exact provider name. A failure's
 * reason comes first, so a row that is not opened shows the reason. Success is never inferred
 * from text.
 */
class ToolPresentation(name: String, output: JsonElement?, itemFailed: Boolean = false) {
    val title: String
    val detail: String
    val failed: Boolean

    init {
        val action = name.substringAfterLast('.')
        val key = action.substringAfterLast("__")
        title = names[key] ?: readableName(key)
        var failure: String? = null
        if (output is JsonObject && (itemFailed || output["isError"] == JsonPrimitive(true))) {
            val content = output["content"]
            if (content is JsonArray) {
                failure = content.mapNotNull { block ->
                    ((block as? JsonObject)?.get("text") as? JsonPrimitive)?.takeIf { it.isString }?.content
                }.joinToString("\n")
            }
            if (failure.isNullOrEmpty()) failure = (output["message"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (failure.isNullOrEmpty()) failure = "The tool reported an error."
        }
        if (failure == null && itemFailed && output != null) {
            failure = if (output is JsonPrimitive && output.isString) output.content else WireJson.encodeToString(JsonElement.serializer(), output)
        }
        failed = itemFailed || failure != null
        val toolLine = TOOL_LINE_PREFIX + disclosedName(name, key)
        detail = failure?.let { "$it\n$toolLine" } ?: toolLine
    }

    companion object {
        const val TOOL_LINE_PREFIX = "Tool: "

        /** A tool without a hand-written title, named from its own name: `chrome_screenshot` reads "Chrome screenshot". */
        fun readableName(key: String): String {
            val words = key.replace('_', ' ').replace('-', ' ').split(' ').filter { it.isNotEmpty() }.joinToString(" ")
            return if (words.isEmpty()) "Use tool" else words.substring(0, 1).uppercase() + words.substring(1)
        }

        /** What a failed row shows before it is opened: the reason, without the tool line. Null when the detail is the tool line alone. */
        fun failureReason(detail: String?): String? {
            val end = detail?.lastIndexOf("\n" + TOOL_LINE_PREFIX) ?: return null
            if (end < 0) return null
            return detail.substring(0, end).ifEmpty { null }
        }

        private val studioServers = listOf("studio-code", "studio_code", "studiocode", "studio")

        /**
         * `mcp__studio-code__studio_thread_launch` and `studio-code.studio_thread_launch` read
         * `studio_thread_launch`; another server's tool keeps its full name.
         */
        fun disclosedName(name: String, key: String): String =
            if (studioServers.any { name == "mcp__${it}__$key" || name == "$it.$key" }) key else name

        private val names = mapOf(
            "studio_thread_list" to "Find conversations",
            "studio_thread_read" to "Read conversation",
            "studio_thread_send" to "Send to conversation",
            "studio_thread_launch" to "Start conversation",
            "studio_project_list" to "Find projects",
            "studio_project_memory_read" to "Read project notes",
            "studio_project_memory_write" to "Save project note",
            "studio_project_knowledge_search" to "Search project knowledge",
            "studio_project_knowledge_read" to "Read project knowledge",
            "update_plan" to "Update provider checklist",
            "request_user_input" to "Ask a question",
            "exec_command" to "Run command",
            "apply_patch" to "Edit files",
        )
    }
}
