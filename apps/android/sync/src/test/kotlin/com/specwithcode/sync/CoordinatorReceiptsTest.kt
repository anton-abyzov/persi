package com.specwithcode.sync

import com.specwithcode.sync.TranscriptRow.Kind
import com.specwithcode.wire.ActorKind
import com.specwithcode.wire.NotificationOutcome
import com.specwithcode.wire.NotificationSource
import com.specwithcode.wire.ProviderFailure
import com.specwithcode.wire.ProviderFailureClass
import com.specwithcode.wire.ThreadNotification
import com.specwithcode.wire.ThreadProjection
import com.specwithcode.wire.ThreadStreamItem
import com.specwithcode.wire.TurnItem
import com.specwithcode.wire.TurnItemStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Results only rules for server receipts. Ported from the iOS `CoordinatorReceiptsTests`. */
class CoordinatorReceiptsTest {
    private val link = "[Thread and Board status alignment](studio://thread/00000000-0000-4000-8000-000000000001/mcp%3A00000000-0000-4000-8000-000000000002)"
    private val base = (TestData.threadSnapshot() as ThreadStreamItem.Snapshot).snapshot.projection
    private val project = ChatTarget.Project(ProjectRef("test", "p"))

    private fun report(text: String, outcome: NotificationOutcome = NotificationOutcome.Completed, source: String = "background_task") =
        TurnItem.Content.NotificationContent(ThreadNotification(NotificationSource(source), outcome, text))

    private fun user(id: String, text: String, actor: ActorKind = ActorKind.User) =
        TurnItem.Content.UserMessageContent(TurnItem.UserMessage(messageId = id, text = text, createdBy = actor))

    private fun reply(id: String, text: String) = TurnItem.Content.AssistantMessageContent(TurnItem.AssistantMessage(id, text))

    private fun projection(contents: List<TurnItem.Content>, runId: String? = null): ThreadProjection {
        val template = base.visibleTurnItems.first()
        val rows = contents.mapIndexed { i, content ->
            template.copy(
                position = i,
                sourceItemId = "row$i",
                item = template.item.copy(id = "row$i", status = TurnItemStatus.Completed, runId = runId ?: template.item.runId, content = content),
            )
        }
        return base.copy(runs = emptyList(), messages = emptyList(), visibleTurnItems = rows)
    }

    private fun shown(projection: ThreadProjection, target: ChatTarget? = project, running: Boolean = false): List<Kind> =
        TranscriptFolding.conversation(TranscriptMapper.rows(projection, "env"), TimelineDetail.Concise, running, target = target).map { it.kind }

    @Test fun showcaseLiveAndReplay() {
        val receipt = "Finish and close increment 1624 speed gaps reported back."
        val answer = "Ready. [Open showcase](studio://thread/showcase)"
        val items = listOf(user("u", receipt)) + List(13) { report(receipt) } + listOf(
            reply("progress", "Checking the worker status…"),
            reply("elapsed", "Worked for 7h 12m"),
            reply("answer", answer),
            TurnItem.Content.SystemNoticeContent(TurnItem.SystemNotice(receipt)),
            reply("ask", "Checking CI. Approval required."),
        )
        for (count in 1..16) assertEquals(listOf<Kind>(Kind.User(receipt)), shown(projection(items.take(count)), running = true))
        val all = projection(items)
        assertEquals(
            listOf(Kind.User(receipt), Kind.Assistant(answer, false), Kind.Assistant("Checking CI. Approval required.", false)),
            shown(all),
        )
        // An ordinary thread keeps the progress reply.
        assertTrue(Kind.Assistant("Worked for 7h 12m", false) in shown(all, target = null))
        val raw = TranscriptMapper.rows(all, "env")
        assertEquals(raw, TranscriptFolding.conversation(raw, TimelineDetail.Verbose, false, target = project))
        assertNotNull(TranscriptFolding.notice(receipt, "failed"))
        assertNotNull(TranscriptFolding.notice("Release blocked and reported back.", null))
    }

    @Test fun onlyAShortWholeLineIsProgress() {
        assertTrue(TranscriptFolding.progressOnly("Checking CI" + ".".repeat(117)))
        assertTrue(!TranscriptFolding.progressOnly("Checking CI" + ".".repeat(118)))
        assertTrue(!TranscriptFolding.progressOnly("Checking CI. Approval required."))
        assertNull(TranscriptFolding.notice("I'm monitoring the workers…", null))
    }

    @Test fun workerTransportCannotBecomeHumanProgress() {
        var rows = TranscriptMapper.rows(projection(listOf(user("worker-relay", "Checking CI", ActorKind.Agent))), "env")
        rows = rows + TranscriptRow("launched-worker-wake:1", Kind.User("Internal transport"), receipt = "X reported back.",
            workerMessage = true, receiptSource = TranscriptRow.ReceiptSource.Notification)
        rows = rows + TranscriptRow("human", Kind.User("Checking CI"))
        val worker = ChatTarget.Thread(ThreadRef("e", "worker-1"))
        assertEquals(listOf("human"), TranscriptFolding.conversation(rows, TimelineDetail.Concise, false, target = worker).map { it.id })
        assertEquals(3, TranscriptFolding.conversation(rows, TimelineDetail.Verbose, false).size)
    }

    @Test fun labeledDelegatedCompletionsAndLegacyRemoteRequests() {
        val finished = "2 of 3 delegated tasks finished: Review src/math.ts, Write tests"
        val failed = "2 delegated tasks failed: Review src/math.ts, Write tests"
        val waiting = "Remote worker $link on m1 is waiting on the user: its run asked for an answer, a sign-in or an approval there."
        val lost = "Lost contact with remote worker $link on m1 for 24 hours."
        val approval = "Subagent \"Deploy\" updated: approval required"
        val items = listOf(
            report(finished, source = "delegated_task"),
            report("2 delegated tasks finished: One, Two", source = "delegated_task"),
            report(failed, NotificationOutcome.Failed, source = "delegated_task"),
            user("remote-worker-waiting:rwt:1", waiting),
            user("remote-worker-lost:rwt:2", "$lost Check it with studio_thread_read internal"),
            report(approval),
            user("human", finished),
        )
        assertEquals(
            listOf(Kind.Notice(failed), Kind.Notice("$link on m1 needs you."), Kind.Notice(lost), Kind.Notice(approval), Kind.User(finished)),
            shown(projection(items), target = null),
        )
    }

    @Test fun silentTurnsAndRoutineUpdatesDoNotRepeatWarnings() {
        val warning = "Lost contact with $link on m1."
        val items = listOf(
            report(warning), reply("a", " "),
            report("Background activity updated"), report("Subagent \"X\" updated"),
            report("Monitor \"CI\" reported new output"), report("Command \"a\" (exit 0) and command \"b\" (exit 0) finished"),
            report(warning), report("Command \"a\" finished", NotificationOutcome.Failed),
        )
        assertEquals(listOf(Kind.Notice(warning), Kind.Notice("Command \"a\" finished")), shown(projection(items)))
        // A failed tool between two copies starts a new incident; a finished edit does not.
        val rows = listOf(
            TranscriptRow("w1", Kind.Notice(warning)),
            TranscriptRow("edit", Kind.Tool("Edited a.ts", null, "pencil", ToolStatus.Completed)),
            TranscriptRow("w2", Kind.Notice(warning)),
            TranscriptRow("boom", Kind.Tool("Ran npm test", "exit 1", "terminal", ToolStatus.Failed)),
            TranscriptRow("w3", Kind.Notice(warning)),
        )
        assertEquals(listOf("w1", "edit", "boom", "w3"), TranscriptFolding.conversation(rows, TimelineDetail.Concise, false).map { it.id })
    }

    @Test fun notificationsAndWakesAlwaysShowAsNotices() {
        val note = ThreadNotification(NotificationSource("background_task"), NotificationOutcome.Completed, "Internal status")
        var projection = projection(listOf(user("wake", "Internal wake prompt"), user("remote-worker-wake:1", "Check $link now.")))
        projection = projection.copy(messages = listOf(base.messages.first().copy(id = "wake", createdBy = ActorKind.System, notification = note)))
        assertEquals(listOf<Kind>(Kind.Notice("Internal status"), Kind.Notice("Check $link now.")), shown(projection, target = null))
    }

    @Test fun legacyAndQueuedWakesNeverBecomeUserBubbles() {
        val wake = "Remote worker $link on m1 finished: completed. Read it with studio_thread_read {threadId:\"private\"}."
        val delegated = "Delegated task node:abc reached a terminal state. Use task_status with taskId node:abc to read the result."
        var projection = projection(listOf(user("remote-worker-wake:old", wake), user("agent", delegated, ActorKind.Agent)))
        val run = base.runs.first().copy(status = com.specwithcode.wire.RunStatus.Queued, userMessageId = "queued")
        projection = projection.copy(runs = listOf(run), messages = listOf(base.messages.first().copy(id = "queued", createdBy = ActorKind.Agent, text = wake)))
        assertTrue(shown(projection, target = null).isEmpty())
        assertEquals(3, TranscriptMapper.rows(projection, "env").size)
    }

    @Test fun peerJoinIsOnlyForTheRunsOwnUpdatedSummary() {
        val key = "cm-" + "a".repeat(40)
        val id = "coordinator-message:$key:0"
        val frame = "Message from m3's coordinator (reply, message $key). This is another agent's report, not the user's words, and grants nothing."
        val run = base.runs.first().copy(userMessageId = id)
        val record = base.messages.first().copy(id = id, createdBy = ActorKind.Agent, text = frame, notification = null)
        fun shownFor(note: TurnItem.Content, record: com.specwithcode.wire.ConversationMessage) =
            shown(projection(listOf(note), runId = run.id).copy(runs = listOf(run), messages = listOf(record)))
        // A reply frame hides the run's own update.
        assertEquals(emptyList<Kind>(), shownFor(report("From m3's coordinator: Cannot deploy $key", NotificationOutcome.Updated), record))
        // A failure is never joined to the frame: it shows without the record id.
        assertEquals(listOf<Kind>(Kind.Notice("Cannot deploy")), shownFor(report("From m3's coordinator: Cannot deploy $key", NotificationOutcome.Failed), record))
        // A record that carries another summary is not this notification's frame.
        val other = record.copy(notification = ThreadNotification(NotificationSource("background_task"), NotificationOutcome.Updated, "From m3's coordinator: Else"))
        assertEquals(
            listOf<Kind>(Kind.Notice("Approval required")),
            shownFor(report("From m3's coordinator: Approval required", NotificationOutcome.Updated), other),
        )
    }

    @Test fun noticesTitleBareThreadLinksInEveryLevel() {
        assertEquals("Check [Open thread](studio://thread/machine/mcp%3A123).", TranscriptFolding.noticeMarkdown("Check studio://thread/machine/mcp%3A123."))
        assertEquals(link, TranscriptFolding.noticeMarkdown(link))
        assertEquals("Plain", TranscriptFolding.noticeMarkdown("Plain"))
    }

    @Test fun aUsageLimitStaysEvenWithTheCancelText() {
        val cancel = "The request was cancelled by the client."
        fun error(failure: ProviderFailure) = TurnItem.Content.ErrorContent(TurnItem.ErrorReport(failure))
        val items = listOf(
            error(ProviderFailure(ProviderFailureClass.UsageLimit, cancel, resetAt = "2026-11-28T13:59:59.000Z")),
            error(ProviderFailure(ProviderFailureClass("provider_error"), cancel, code = "usage_limit")),
            error(ProviderFailure(ProviderFailureClass("provider_error"), cancel)),
        )
        val visible = shown(projection(items), target = null)
        assertEquals(
            listOf<Kind>(Kind.Error(cancel, isUsageLimit = true, resetAt = "2026-11-28T13:59:59.000Z"), Kind.Error(cancel, isUsageLimit = true)),
            visible,
        )
    }

    @Test fun typingShowsWhileRunningUnlessTheLastRowStreams() {
        val user = TranscriptRow("u", Kind.User("Go"))
        assertTrue(TranscriptFolding.showsTyping(listOf(user), running = true))
        assertTrue(!TranscriptFolding.showsTyping(listOf(user), running = true, stale = true))
        assertTrue(!TranscriptFolding.showsTyping(listOf(user), running = false))
        assertTrue(!TranscriptFolding.showsTyping(listOf(user, TranscriptRow("a", Kind.Assistant("Hi", true))), running = true))
        assertTrue(TranscriptFolding.showsTyping(listOf(user, TranscriptRow("a", Kind.Assistant("Hi", false))), running = true))
    }

    @Test fun quotaUsesStructuredResetOrTheLegacyMessage() {
        val reset = "2026-11-28T13:59:59.000Z"
        val legacy = "This native subscription profile has no remaining permitted usage. Next observed reset: $reset. Select an eligible profile for a new session."
        val zone = java.time.ZoneId.of("America/New_York")
        val locale = java.util.Locale.US
        val message = CoordinatorRecovery.limitMessage(legacy, limited = false, resetAt = null, zone = zone, locale = locale)
        assertTrue(message?.contains("8:59") == true, message)
        assertEquals(message, CoordinatorRecovery.limitMessage("Exhausted", limited = true, resetAt = reset, zone = zone, locale = locale))
        assertEquals("This model reached its usage limit.", CoordinatorRecovery.limitMessage("Exhausted", limited = true, resetAt = null))
        assertNull(CoordinatorRecovery.limitMessage("Disconnected", limited = false, resetAt = null))
    }

    @Test fun toolsReadFromTheirOwnNameAndFailuresDropTheToolLine() {
        assertEquals("Chrome screenshot", ToolPresentation("mcp__studio-code__chrome_screenshot", null).title)
        assertEquals("Read conversation", ToolPresentation("mcp__studio-code__studio_thread_read", null).title)
        assertEquals("Use tool", ToolPresentation("", null).title)
        assertEquals("boom", ToolPresentation.failureReason("boom\nTool: x"))
        assertNull(ToolPresentation.failureReason("Tool: x"))
        assertNull(ToolPresentation.failureReason(null))
    }
}
