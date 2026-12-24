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
}
