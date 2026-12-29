package com.specwithcode.sync

import com.specwithcode.wire.ActorKind
import com.specwithcode.wire.RunStatus
import com.specwithcode.wire.ThreadStreamItem
import com.specwithcode.wire.TurnItem
import kotlin.test.Test
import kotlin.test.assertEquals

/** Ported from the iOS `RoutedMessageDisplayTests`, which mirror `packages/shared/src/routedMessage.test.ts`. */
class RoutedMessageDisplayTest {
    private val names = mapOf("env-m1" to "M1")
    private val label: (String) -> String = { names[it] ?: it }
    private fun routed(words: String, thread: String = "project-coordinator:aide") =
        "Routed from personal assistant \"Persi\" (thread $thread, message m:1). The text after this line is the user's own request.\n\n$words"

    @Test fun threadRepliesShowTitleAndMachineNameButLeaveAPersonsOwnWords() {
        val reply = "Regarding thread thr_42 on machine env-m1 (Fix login):\n\nShip it"
        assertEquals("Regarding Fix login on M1:\n\nShip it", RoutedMessageDisplay.routedThreadReplyDisplayText(reply, label))
        val unnamed = "Regarding thread thr_42 on machine 1f3a9c2e-77aa-4b2c (  ):\n\nShip it"
        assertEquals("Regarding another thread on another machine:\n\nShip it", RoutedMessageDisplay.routedThreadReplyDisplayText(unnamed, label))
        val own = "Regarding thread x on machine y (z):\n\nmy words"
        assertEquals(own, RoutedMessageDisplay.routedThreadReplyDisplayText(own, label))
        assertEquals(null, RoutedMessageDisplay.parseRoutedThreadReply("Hi. Regarding thread thr_1 on machine env-m1 (A):\n\nw"))
        assertEquals("words\n\nmore", RoutedMessageDisplay.parseRoutedThreadReply("Regarding thread thr_1 on machine env-m1 (A (b) c):\n\nwords\n\nmore")?.words)
    }

    @Test fun routedRequestsShowOnlyTheWordsWhenTheSenderMatches() {
        val stored = routed("Audit signup")
        val id = "coordinator-send:proj_1:abc"
        assertEquals("Audit signup", RoutedMessageDisplay.text(stored, id, ActorKind.User, "project-coordinator:aide", null))
        assertEquals(stored, RoutedMessageDisplay.text(stored, id, ActorKind.User, "thr_other", null))
        assertEquals(stored, RoutedMessageDisplay.text(stored, "msg_1", ActorKind.User, "project-coordinator:aide", null))
        assertEquals(stored, RoutedMessageDisplay.text(stored, id, ActorKind.Agent, "project-coordinator:aide", null))
        val tail = ". Review that thread and decide whether to reuse it or route elsewhere.\n\n"
        val older = "User follow-up from selected worker thr_w${tail}Use the old API"
        assertEquals("Use the old API", RoutedMessageDisplay.text(older, "coordinator-send:proj_1:m9", ActorKind.User, "thr_w", null))
        assertEquals(older, RoutedMessageDisplay.text(older, "coordinator-send:", ActorKind.User, "thr_w", null))
    }

    @Test fun voiceNotesAreNotThePersonsWords() {
        val english = "Ship the build.\n\n(Sent by voice from Apple Watch. Answer in two or three short sentences first.)  "
        assertEquals("Ship the build.", RoutedMessageDisplay.withoutListeningNote(english))
        val russian = "Собери сборку. (Сказано голосом с Apple Watch. Сначала ответь коротко.)"
        assertEquals("Собери сборку.", RoutedMessageDisplay.withoutListeningNote(russian))
        val middle = "Quote (Sent by voice from Watch. note) and then more words"
        assertEquals(middle, RoutedMessageDisplay.withoutListeningNote(middle))
        assertEquals("Ship the build.", RoutedMessageDisplay.text(english, "msg", ActorKind.User, null, null))
        assertEquals(english, RoutedMessageDisplay.text(english, "msg", ActorKind.Agent, null, null))
    }

    @Test fun theMapperRewritesUserRowsAtEveryLevel() {
        val base = (TestData.threadSnapshot() as ThreadStreamItem.Snapshot).snapshot.projection
        val template = base.visibleTurnItems.first()
        val stored = "Regarding thread thr_42 on machine env-m1 (Fix login):\n\nShip it"
        val item = template.item.copy(content = TurnItem.Content.UserMessageContent(TurnItem.UserMessage(messageId = "msg_1", text = stored)))
        assertEquals(TranscriptRow.Kind.User("Regarding Fix login on M1:\n\nShip it"), TranscriptMapper.kind(item, environmentId = "env", machineLabel = label))
        assertEquals(TranscriptRow.Kind.User(stored), TranscriptMapper.kind(item, environmentId = "env"))

        // The sender comes from the stored message when the turn item lacks it.
        val id = "coordinator-send:proj_1:abc"
        val turn = template.copy(item = template.item.copy(content = TurnItem.Content.UserMessageContent(TurnItem.UserMessage(messageId = id, text = routed("Audit signup")))))
        val record = base.messages.first().copy(id = id, createdBy = ActorKind.User, senderThreadId = "project-coordinator:aide", text = routed("Audit signup"), notification = null)
        var projection = base.copy(runs = emptyList(), messages = listOf(record), visibleTurnItems = listOf(turn))
        val rows = TranscriptMapper.rows(projection, "env", label)
        assertEquals(TranscriptRow.Kind.User("Audit signup"), rows.single().kind)
        assertEquals(rows, TranscriptFolding.conversation(rows, TimelineDetail.Verbose, false))

        // A queued routed message shows the words too.
        val run = base.runs.first().copy(id = "run_2", ordinal = 2, status = RunStatus.Queued, userMessageId = "coordinator-send:proj_1:q", startedAt = null)
        val queued = record.copy(id = "coordinator-send:proj_1:q", runId = run.id, text = routed("Then deploy"))
        projection = base.copy(runs = listOf(run), messages = listOf(queued), visibleTurnItems = emptyList())
        assertEquals(TranscriptRow.Kind.User("Then deploy", UserMessageState.Queued), TranscriptMapper.rows(projection, "env", label).single().kind)
    }
}
