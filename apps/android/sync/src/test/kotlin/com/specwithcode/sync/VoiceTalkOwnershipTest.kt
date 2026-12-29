package com.specwithcode.sync

import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUplink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * One owner at a time (review round 2, R3, R5, R6, R8): a stopped or replaced turn sends nothing
 * more, reads nothing more and ends nothing of the turn that replaced it. Virtual time, sample
 * engine, fake recognizer, voice, relay and microphone.
 */
class VoiceTalkOwnershipTest {
    private fun TestScope.settle(ms: Long = 30_000) {
        advanceTimeBy(ms)
        runCurrent()
    }

    /** R3: Stop while a spoken phrase waits for the socket; the socket comes back before its deadline and nothing goes. */
    @Test fun stopWhileAPhraseWaitsForTheSocketSendsNothingOnceItReturns() = runTest {
        val parts = ownedTalk()
        parts.link.socket = CompletableDeferred()
        parts.recognizer.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.talk.stop()
        parts.link.socket?.complete(Unit)
        settle()
        assertTrue(parts.link.delivered.isEmpty(), "sent after Stop: ${parts.link.delivered}")
        assertTrue(parts.speaker.spoken.isEmpty())
        assertFalse(parts.talk.isRunning)
        assertTrue(parts.holds.holds.isEmpty())
    }

    /** R5: Stop turn A while its answer runs and start B on the same seat: A's late answer is not read during B. */
    @Test fun aStoppedTurnsLateReplyIsNotReadDuringTheNextTurn() = runTest {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.recognizer.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf("What changed?"), parts.link.delivered)
        parts.talk.stop()
        // B listens and has sent nothing.
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Listening, parts.talk.phase)
        parts.link.push(VoiceConversation(replyId = "a1", reply = "The answer to A.", revision = 10))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "A's answer was read during B: ${parts.speaker.spoken}")
        parts.talk.stop()
        settle()
    }

    /**
     * R6: a built-in send still going when a Talk tap opens GPT-Live. The old send failing later
     * reads no refusal and ends nothing of the live turn: its microphone, panel, service and hold
     * stay together until Stop.
     */
    @Test fun aSendStillGoingWhenLiveOpensCannotEndTheLiveTurn() = runTest {
        val parts = ownedTalk()
        parts.link.socket = CompletableDeferred()
        parts.recognizer.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.settings.engine = VoiceEngineChoice.GptLive
        backgroundScope.launch { parts.talk.talk() }
        settle(5_000)
        val device = parts.devices.lastOrNull()
        assertNotNull(device, "the live turn opened")
        assertTrue(device.listening)
        parts.link.answer = VoiceReply.refused("That did not go through.")
        parts.link.socket?.complete(Unit)
        settle()
        assertTrue(parts.speaker.spoken.isEmpty(), "the old turn's refusal was read: ${parts.speaker.spoken}")
        assertTrue(device.listening && parts.talk.isRunning && parts.talk.state.value.live != null, "the live microphone runs without its turn")
        assertEquals(setOf(EngineHolds.VOICE), parts.holds.holds)
        parts.talk.stop()
        settle()
        assertFalse(device.listening)
        assertFalse(parts.talk.isRunning)
        assertTrue(parts.holds.holds.isEmpty())
        assertEquals(parts.events.count { it == "began" }, parts.events.count { it == "ended" })
    }

    /**
     * Round 4, R3: Stop after the words started out and before their run showed. The next turn
     * on the same seat hears nothing and no picture comes: it ends, with its service and hold,
     * instead of waiting in Thinking for the stopped turn's run.
     */
    @Test fun aStopBeforeTheRunShowsLeavesNoWaitForTheNextTurn() = runTest {
        val parts = ownedTalk()
        parts.link.socket = CompletableDeferred()
        parts.recognizer.phrases += "What changed?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.talk.stop()
        settle()
        assertFalse(parts.talk.isRunning)
        // The next turn hears no words (no match) and the chat does not change.
        parts.recognizer.phrases += ""
        backgroundScope.launch { parts.talk.talk() }
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the silent turn still runs in ${parts.talk.phase}")
        assertFalse(parts.serviceOn, "the microphone service stayed on")
        assertTrue(parts.holds.holds.isEmpty(), "the engine hold stayed: ${parts.holds.holds}")
        assertEquals(VoicePhase.Ready, parts.talk.phase)
        assertTrue(parts.link.delivered.isEmpty())
        assertEquals(parts.events.count { it == "began" }, parts.events.count { it == "ended" })
    }

    /** R8: the microphone service refused: the turn ends before anything listens, and nothing is thrown at the caller. */
    @Test fun aRefusedMicrophoneServiceEndsTheTurnBeforeItListens() = runTest {
        val parts = ownedTalk()
        val events = parts.events
        parts.talk.hooks = parts.holds.holdingVoice(
            VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" }, capture = { throw VoiceTalk.CaptureRefused() }),
        )
        parts.recognizer.phrases += "What changed?"
        var thrown: Throwable? = null
        backgroundScope.launch { runCatching { parts.talk.talk() }.onFailure { thrown = it } }
        settle()
        assertEquals(null, thrown)
        assertEquals(0, parts.recognizer.listens, "the recognizer started after the refusal")
        assertTrue(parts.link.delivered.isEmpty())
        assertFalse(parts.talk.isRunning)
        assertTrue(parts.holds.holds.isEmpty())
        assertEquals(1, events.count { it == "ended" })
    }

    /** R5, bound to the question: A's answer arriving after B's words went is not read as B's; B's own answer is. */
    @Test fun onlyTheAnswerToThisTurnsOwnWordsIsRead() = runTest {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.link.chat = VoiceConversation(replyId = "old", reply = "Earlier answer.", revision = 1, latestUserId = "user-a", tracksMessages = true)
        parts.recognizer.phrases += "And now?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf("And now?"), parts.link.delivered)
        // A's answer lands before B's own message row.
        parts.link.push(VoiceConversation(replyId = "a1", reply = "The answer to A.", revision = 2, latestUserId = "user-b", replyAnswersLatest = false, tracksMessages = true))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "A's answer was read as B's: ${parts.speaker.spoken}")
        assertEquals(VoicePhase.Thinking, parts.talk.phase, "B still waits for its own answer")
        parts.link.push(VoiceConversation(replyId = "b1", reply = "The answer to B.", revision = 3, latestUserId = "user-b", replyAnswersLatest = true, tracksMessages = true))
        runCurrent()
        assertEquals(listOf("The answer to B."), parts.speaker.spoken)
        parts.talk.stop()
        settle()
    }

    /** The picture of a real chat says which message the latest reply answers. */
    @Test fun aChatPictureBindsItsReplyToThePersonsLatestMessage() {
        val asked = ChatState(title = "Persi", subtitle = "", machineLabel = "", machineOnline = true, rows = listOf(
            TranscriptRow("u1", TranscriptRow.Kind.User("A?")),
            TranscriptRow("r1", TranscriptRow.Kind.Assistant("Answer A.", streaming = false)),
            TranscriptRow("pending:u2", TranscriptRow.Kind.User("B?", UserMessageState.Sending)),
        ))
        val picture = VoiceConversation.of(asked)
        assertTrue(picture.tracksMessages)
        assertEquals("pending:u2", picture.latestUserId)
        assertFalse(picture.replyAnswersLatest, "A's answer comes before B's message")
        val answered = VoiceConversation.of(asked.copy(rows = asked.rows + TranscriptRow("r2", TranscriptRow.Kind.Assistant("Answer B.", streaming = false))))
        assertTrue(answered.replyAnswersLatest)
        assertEquals("r2", answered.replyId)
    }
    // S2: the reply read is the one that answers this turn's own message, found by its id. Another
    // device's message queued on the same chat, before or after it, never changes which one.

    private val earlier = listOf(
        TranscriptRow("u1", TranscriptRow.Kind.User("A?"), messageId = "m-a"),
        TranscriptRow("r1", TranscriptRow.Kind.Assistant("Answer A.", streaming = false)),
    )

    private fun chat(vararg rows: TranscriptRow, running: Boolean = false, queued: Int = 0, echoes: Map<String, String> = emptyMap()) =
        ChatState(title = "Persi", subtitle = "", machineLabel = "", machineOnline = true, isLoaded = true, rows = earlier + rows,
            isRunning = running, queuedCount = queued, sentEchoes = echoes)

    private fun user(id: String, words: String, messageId: String, state: UserMessageState = UserMessageState.Sent, run: String? = null) =
        TranscriptRow(id, TranscriptRow.Kind.User(words, state), messageId = messageId, runId = run)

    private fun answer(id: String, text: String, streaming: Boolean = false, run: String? = null) =
        TranscriptRow(id, TranscriptRow.Kind.Assistant(text, streaming), runId = run)

    /** Starts B ("And now?") on a chat that shows A answered, and returns once B's words went. */
    private fun TestScope.askB(): OwnedTalk {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.link.chat = VoiceConversation.of(chat(), revision = 1)
        parts.recognizer.phrases += "And now?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf("And now?"), parts.link.delivered)
        return parts
    }

    /** B runs; the desktop queues C after it and C is held. B's answer is read, not passed over. */
    @Test fun aMessageQueuedAfterThisTurnsOwnDoesNotHideItsAnswer() = runTest {
        val parts = askB()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "Answer B", streaming = true), running = true), 2, "m-b"))
        runCurrent()
        val held = chat(
            user("ub", "And now?", "m-b"), answer("rb", "Answer B.", streaming = false),
            user("queued:run-c", "Deploy it", "m-c", UserMessageState.Held), queued = 1,
        )
        parts.link.push(VoiceConversation.of(held, 3, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken, "B's own answer was passed over")
        parts.talk.stop()
        settle()
    }

    /** B runs; the desktop's C starts the moment B ends. B's answer is read, and C's never is. */
    @Test fun aMessageThatRunsRightAfterThisTurnsOwnIsNeverRead() = runTest {
        val parts = askB()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "Answer B", streaming = true), running = true), 2, "m-b"))
        runCurrent()
        val next = chat(
            user("ub", "And now?", "m-b"), answer("rb", "Answer B.", streaming = false),
            user("uc", "Deploy it", "m-c"), answer("rc", "Deploying", streaming = true), running = true,
        )
        parts.link.push(VoiceConversation.of(next, 3, "m-b"))
        runCurrent()
        val done = chat(
            user("ub", "And now?", "m-b"), answer("rb", "Answer B.", streaming = false),
            user("uc", "Deploy it", "m-c"), answer("rc", "Deployed to production.", streaming = false),
        )
        parts.link.push(VoiceConversation.of(done, 4, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken, "the desktop's answer was read on the phone")
        parts.talk.stop()
        settle()
    }

    /**
     * Round 4, R4: B's answer is read, and the desktop's C keeps the chat running for longer
     * than the reply wait. C's run is not this turn's: no "No answer yet" line, and the turn
     * ends once B's answer was spoken.
     */
    @Test fun aLongRunAfterThisTurnsAnsweredRunSaysNoTimeout() = runTest {
        val parts = askB()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "Answer B", streaming = true), running = true), 2, "m-b"))
        runCurrent()
        val next = chat(
            user("ub", "And now?", "m-b"), answer("rb", "Answer B.", streaming = false),
            user("uc", "Deploy it", "m-c"), answer("rc", "Deploying", streaming = true), running = true,
        )
        parts.link.push(VoiceConversation.of(next, 3, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken)
        parts.speaker.finish()
        settle(PersiVoiceController.REPLY_TIMEOUT_MS + 10_000)
        assertEquals(listOf("Answer B."), parts.speaker.spoken, "a timeout line was read after B's answer")
        assertFalse(parts.talk.isRunning, "the turn still runs in ${parts.talk.phase} after B's answer")
        assertTrue(parts.holds.holds.isEmpty())
    }

    /** Starts B on a chat whose first picture has not loaded, as an unopened coordinator chat. */
    private fun TestScope.askBUnloaded(): OwnedTalk {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.link.chat = VoiceConversation(isLoaded = false, revision = 1)
        parts.recognizer.phrases += "And now?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf("And now?"), parts.link.delivered)
        return parts
    }

    /**
     * Round 4, R2: the chat's first loaded picture already shows B's own row and the start of
     * its answer. That answer is this turn's, not one that was there before: the whole answer
     * is read once the chat shows it under the same id.
     */
    @Test fun aFirstPictureWithThisTurnsStreamingAnswerStillReadsIt() = runTest {
        val parts = askBUnloaded()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "The build", streaming = true), running = true), 2, "m-b"))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "a fragment was read: ${parts.speaker.spoken}")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "The build is green.", streaming = false)), 3, "m-b"))
        runCurrent()
        assertEquals(listOf("The build is green."), parts.speaker.spoken, "this turn's own answer was passed over")
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning)
    }

    /** R2 with the first loaded picture already showing B's finished answer: it is read at once, with no wait. */
    @Test fun aFirstPictureWithThisTurnsFinishedAnswerReadsItAtOnce() = runTest {
        val parts = askBUnloaded()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "The build is green.", streaming = false)), 2, "m-b"))
        runCurrent()
        assertEquals(listOf("The build is green."), parts.speaker.spoken, "this turn's own answer was passed over")
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the turn still waits in ${parts.talk.phase}")
        assertTrue(parts.holds.holds.isEmpty())
    }

    /** R2 with a first picture from a dropped stream: the start of B's answer neither ends the turn nor is read. */
    @Test fun aStaleFirstPictureWithThisTurnsAnswerKeepsWaiting() = runTest {
        val parts = askBUnloaded()
        val streaming = chat(user("ub", "And now?", "m-b"), answer("rb", "The build", streaming = true), running = true)
        parts.link.push(VoiceConversation.of(streaming.copy(isStale = true), 2, "m-b"))
        runCurrent()
        settle(5_000)
        assertTrue(parts.talk.isRunning, "the stale first picture ended the turn")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        assertTrue(parts.speaker.spoken.isEmpty(), "a fragment was read: ${parts.speaker.spoken}")
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "The build is green.", streaming = false)), 3, "m-b"))
        runCurrent()
        assertEquals(listOf("The build is green."), parts.speaker.spoken)
        parts.talk.stop()
        settle()
    }

    /** R2: an answer that was there before this turn's words, in the first loaded picture, is still never read. */
    @Test fun aFirstPictureWithAnEarlierAnswerOnlyIsNotRead() = runTest {
        val parts = askBUnloaded()
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b", UserMessageState.Sending)), 2, "m-b"))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "an earlier answer was read: ${parts.speaker.spoken}")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        parts.talk.stop()
        settle()
    }

    /**
     * The desktop's X lands just before B's own row and is answered first, then B's row is
     * echoed under the machine's id. X's answer is not read as B's; B's is.
     */
    @Test fun aMessageQueuedBeforeThisTurnsOwnIsNotReadAsItsAnswer() = runTest {
        val parts = askB()
        val other = chat(user("ux", "Status?", "m-x"), answer("rx", "All green.", streaming = false))
        parts.link.push(VoiceConversation.of(other, 3, "m-b"))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "another device's answer was read as B's: ${parts.speaker.spoken}")
        val echoes = mapOf("m-b" to "machine-b")
        parts.link.push(VoiceConversation.of(chat(user("ux", "Status?", "m-x"), answer("rx", "All green.", streaming = false),
            user("queued:run-b", "And now?", "machine-b", UserMessageState.Queued), queued = 1, echoes = echoes), 4, "m-b"))
        runCurrent()
        parts.link.push(VoiceConversation.of(chat(user("ux", "Status?", "m-x"), answer("rx", "All green.", streaming = false),
            user("ub", "And now?", "machine-b"), answer("rb", "Answer B.", streaming = false), echoes = echoes), 5, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken)
        parts.talk.stop()
        settle()
    }

    /** The picture finds the turn's own row by the id it was sent with, or by the machine's id once echoed. */
    @Test fun aChatPictureReadsOnlyTheReplyToItsOwnMessage() {
        val rows = chat(
            user("ub", "B?", "machine-b"), answer("rb", "Answer B.", streaming = false),
            user("uc", "C?", "m-c"), answer("rc", "Answer C.", streaming = false), echoes = mapOf("m-b" to "machine-b"),
        )
        val picture = VoiceConversation.of(rows, ownMessageId = "m-b")
        assertEquals("rb", picture.replyId)
        assertEquals(true, picture.answersOwn)
        assertTrue(picture.ownRunOver)
        val unknown = VoiceConversation.of(rows, ownMessageId = "m-z")
        assertEquals(false, unknown.answersOwn)
        assertEquals(null, unknown.replyId)
        assertEquals("rc", VoiceConversation.of(rows).replyId, "without an own id the latest reply")
    }

    /**
     * S3: B's answer streams, then the chat's stream ends while the socket stays up. The stale
     * picture says nothing runs; the fragment is not read and its id not settled, and the whole
     * answer is read once the chat is live again.
     */
    @Test fun aDroppedStreamNeverReadsHalfAnAnswer() = runTest {
        val parts = askB()
        val streaming = chat(user("ub", "And now?", "m-b"), answer("rb", "The build", streaming = true), running = true)
        parts.link.push(VoiceConversation.of(streaming, 2, "m-b"))
        runCurrent()
        parts.link.push(VoiceConversation.of(streaming.copy(isStale = true), 3, "m-b"))
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "a fragment was read: ${parts.speaker.spoken}")
        assertEquals(VoicePhase.Thinking, parts.talk.phase, "the turn still waits for the whole answer")
        parts.link.push(VoiceConversation.of(chat(user("ub", "And now?", "m-b"), answer("rb", "The build is green.", streaming = false)), 4, "m-b"))
        runCurrent()
        assertEquals(listOf("The build is green."), parts.speaker.spoken)
        parts.talk.stop()
        settle()
    }

    /**
     * S3 with no reply being written at the drop: B's run is in a tool call, with no answer row
     * yet, or has written a finished interim line. The stale picture does not end the turn, the
     * interim line is not read, and the whole answer is read once the chat is live again.
     */
    @Test fun aDroppedStreamDuringAToolCallStillReadsTheAnswer() = runTest {
        val cases = mapOf(
            "no answer row yet" to chat(user("ub", "And now?", "m-b"), running = true),
            "a finished interim line" to chat(user("ub", "And now?", "m-b"), answer("ri", "Let me check the repo.", streaming = false), running = true),
        )
        for ((name, working) in cases) {
            val parts = askB()
            parts.link.push(VoiceConversation.of(working, 2, "m-b"))
            runCurrent()
            parts.link.push(VoiceConversation.of(working.copy(isStale = true), 3, "m-b"))
            runCurrent()
            settle(5_000)
            assertTrue(parts.talk.isRunning, "$name: the dropped stream ended the turn")
            assertEquals(VoicePhase.Thinking, parts.talk.phase, "$name: the turn still waits for the answer")
            assertTrue(parts.speaker.spoken.isEmpty(), "$name: read before the answer: ${parts.speaker.spoken}")
            val done = chat(user("ub", "And now?", "m-b"), answer("ri", "Let me check the repo.", streaming = false), answer("rb", "The build is green.", streaming = false))
            parts.link.push(VoiceConversation.of(done, 4, "m-b"))
            runCurrent()
            assertEquals(listOf("The build is green."), parts.speaker.spoken, name)
            parts.talk.stop()
            settle()
        }
    }

    /**
     * B's run writes a finished interim line and works on; another device steers C into that
     * run. C is part of B's run, not the next one: the interim line is not read, and the run's
     * final answer, which comes after C, is.
     */
    @Test fun aMessageSteeredIntoThisTurnsRunDoesNotEndItsAnswer() = runTest {
        val parts = askB()
        val b = user("ub", "And now?", "m-b", run = "run-b")
        val interim = answer("ri", "Let me check the repo.", run = "run-b")
        val c = user("uc", "Also check logout", "m-c", run = "run-b")
        parts.link.push(VoiceConversation.of(chat(b, interim, running = true), 2, "m-b"))
        runCurrent()
        val steered = VoiceConversation.of(chat(b, interim, c, running = true), 3, "m-b")
        assertEquals(false, steered.ownRunOver, "a steered message does not end this turn's run")
        parts.link.push(steered)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "the interim line was read as the answer: ${parts.speaker.spoken}")
        val done = VoiceConversation.of(chat(b, interim, c, answer("rb", "Both are fine.", run = "run-b")), 4, "m-b")
        assertEquals("rb", done.replyId)
        parts.link.push(done)
        runCurrent()
        assertEquals(listOf("Both are fine."), parts.speaker.spoken)
        parts.talk.stop()
        settle()
    }

    /**
     * Round 5: Persi's chat already runs an earlier task when Talk is tapped, and the phrase is
     * refused (the microphone still busy, the recognizer unavailable) or its words are refused.
     * Nothing this turn asked is running: the turn ends once its notice was said, with its
     * service and hold, instead of waiting in Thinking for the unrelated run to end.
     */
    @Test fun aRefusedPhraseWhilePersiWorksEndsOnceItsNoticeWasSaid() = runTest {
        val cases = listOf(VoiceListenException.Reason.MicrophoneBusy, VoiceListenException.Reason.Unavailable, null)
        for (reason in cases) {
            val parts = ownedTalk()
            parts.link.chat = VoiceConversation(replyId = "old", reply = "Earlier answer.", revision = 1, isRunning = true)
            if (reason != null) parts.recognizer.refusals += reason else {
                parts.recognizer.phrases += "And now?"
                parts.link.answer = VoiceReply.refused("That did not go through.")
            }
            backgroundScope.launch { parts.talk.talk() }
            settle(5_000)
            val notice = reason?.message ?: "That did not go through."
            assertEquals(listOf(notice), parts.speaker.spoken, "$reason")
            assertFalse(parts.talk.isRunning, "$reason: the turn still runs in ${parts.talk.phase}")
            assertFalse(parts.serviceOn, "$reason: the microphone service stayed on")
            assertTrue(parts.holds.holds.isEmpty(), "$reason: the engine hold stayed: ${parts.holds.holds}")
            assertEquals(parts.events.count { it == "began" }, parts.events.count { it == "ended" })
        }
    }

    /**
     * Round 5, F1: the computer is offline, so B's words wait for the socket. A stale picture with
     * the offline problem comes meanwhile, then the send is refused. No run or reply ever existed:
     * once the refusal was said the turn ends by itself, with its service and hold, and no
     * reconnect is needed.
     */
    @Test fun aSendRefusedWhileOfflineAfterAStalePictureEndsOnceItsNoticeWasSaid() = runTest {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.link.chat = VoiceConversation.of(chat(), revision = 1)
        parts.link.socket = CompletableDeferred()
        parts.recognizer.phrases += "And now?"
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        val offline = chat(user("pending:ub", "And now?", "m-b", UserMessageState.Sending))
            .copy(isStale = true, machineOnline = false, sendBlockedReason = "The computer is offline.")
        parts.link.push(VoiceConversation.of(offline, 2, "m-b"))
        runCurrent()
        parts.link.answer = VoiceReply.refused("The computer is offline.")
        parts.link.socket?.complete(Unit)
        runCurrent()
        assertEquals(listOf("The computer is offline."), parts.speaker.spoken)
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the refused turn still runs in ${parts.talk.phase}")
        assertFalse(parts.serviceOn, "the microphone service stayed on")
        assertTrue(parts.holds.holds.isEmpty(), "the engine hold stayed: ${parts.holds.holds}")
        assertEquals(parts.events.count { it == "began" }, parts.events.count { it == "ended" })
    }

    /**
     * Round 5, F2: B's run works past the reply wait. While "No answer yet" is said, the run
     * adds text to its answer. The timeout ended this turn's watch on its reply: once the notice
     * finished, the turn ends with no further picture.
     */
    @Test fun textAddedDuringTheTimeoutNoticeDoesNotKeepTheTurnThinking() = runTest {
        val parts = askB()
        val b = user("ub", "And now?", "m-b", run = "run-b")
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "The build", streaming = true, run = "run-b"), running = true), 2, "m-b"))
        runCurrent()
        settle(PersiVoiceController.REPLY_TIMEOUT_MS + 1)
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken)
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "The build is", streaming = true, run = "run-b"), running = true), 3, "m-b"))
        runCurrent()
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the turn still runs in ${parts.talk.phase} after the timeout notice")
        assertTrue(parts.holds.holds.isEmpty(), "the engine hold stayed: ${parts.holds.holds}")
        assertFalse(parts.serviceOn, "the microphone service stayed on")
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken)
    }

    /**
     * Round 5: B's answer is read, then the coordinator starts another run with no person's
     * message row (woken by a worker or a notification). That run is not B's: the turn ends once
     * B's answer was spoken, and the new run's reply is never read as B's answer.
     */
    @Test fun aRunWithNoMessageRowAfterThisTurnsAnswerIsNotItsWait() = runTest {
        val parts = askB()
        val b = user("ub", "And now?", "m-b", run = "run-b")
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "Answer B", streaming = true, run = "run-b"), running = true), 2, "m-b"))
        runCurrent()
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "Answer B.", run = "run-b")), 3, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken)
        val woken = VoiceConversation.of(chat(b, answer("rb", "Answer B.", run = "run-b"), answer("rw", "The worker", streaming = true, run = "run-w"), running = true), 4, "m-b")
        assertEquals("rb", woken.replyId, "the woken run's reply was taken for B's answer")
        assertTrue(woken.ownRunOver, "the woken run was taken for B's run")
        parts.link.push(woken)
        runCurrent()
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the turn still runs in ${parts.talk.phase} for the woken run")
        assertTrue(parts.holds.holds.isEmpty())
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "Answer B.", run = "run-b"), answer("rw", "The worker finished.", run = "run-w")), 5, "m-b"))
        runCurrent()
        assertEquals(listOf("Answer B."), parts.speaker.spoken, "the woken run's reply was read")
    }

    /**
     * Round 5: a live picture shows the chat idle while B's own answer is still marked as being
     * written. The turn keeps waiting and reads the whole answer when it is final.
     */
    @Test fun anIdleChatWithThisTurnsAnswerStillWritingKeepsWaiting() = runTest {
        val parts = askB()
        val b = user("ub", "And now?", "m-b", run = "run-b")
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "The build", streaming = true, run = "run-b"), running = true), 2, "m-b"))
        runCurrent()
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "The build is", streaming = true, run = "run-b")), 3, "m-b"))
        runCurrent()
        settle(5_000)
        assertTrue(parts.talk.isRunning, "the turn ended before its answer was final")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        assertTrue(parts.speaker.spoken.isEmpty(), "a fragment was read: ${parts.speaker.spoken}")
        parts.link.push(VoiceConversation.of(chat(b, answer("rb", "The build is green.", run = "run-b")), 4, "m-b"))
        runCurrent()
        assertEquals(listOf("The build is green."), parts.speaker.spoken)
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning)
    }
}
