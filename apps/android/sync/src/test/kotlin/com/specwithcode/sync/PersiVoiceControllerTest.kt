package com.specwithcode.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Port of the iOS `PercyVoiceControllerTests` and `PercyVoiceAskTests`, with the same vectors and a virtual clock. */
class PersiVoiceControllerTest {
    @Test fun aTurnSendsTheWordsOnceAndReadsTheReply() = runTest {
        val listener = FakeListener().apply { phrases += "what needs me in spec with code" }
        val parts = makeController(listener = listener)
        val words = parts.voice.talk()
        assertEquals("what needs me in SpecWithCode", words)
        assertEquals(listOf("what needs me in SpecWithCode"), parts.link.said.map { it.first })
        assertEquals(listOf("voice-1"), parts.link.said.map { it.second })
        assertEquals(VoicePhase.Thinking, parts.voice.phase)
        // The earlier answer that was there when the chat opened is never read.
        assertTrue(parts.speaker.spoken.isEmpty())
        parts.link.push(VoiceConversation(isRunning = true, replyId = "old", reply = "Earlier answer."))
        parts.link.push(VoiceConversation(replyId = "new", reply = "Two threads need you.\n\n| a | b |"))
        assertEquals(listOf("Two threads need you. The rest is on your phone."), parts.speaker.spoken)
        assertEquals(VoicePhase.Talking, parts.voice.phase)
        parts.speaker.finish()
        assertEquals(VoicePhase.Ready, parts.voice.phase)
        assertEquals(listOf(VoiceAudioUse.Listening, VoiceAudioUse.Waiting, VoiceAudioUse.Speaking, VoiceAudioUse.Idle), parts.uses)
    }

    @Test fun theSameReplyIsNeverReadTwice() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "hello" })
        parts.voice.talk()
        val reply = VoiceConversation(replyId = "r1", reply = "Hi.")
        parts.link.push(reply)
        parts.speaker.finish()
        parts.link.push(reply)
        assertEquals(listOf("Hi."), parts.speaker.spoken)
    }

    @Test fun silenceSendsNothingAndLetsTheAudioGo() = runTest {
        val parts = makeController()
        assertEquals("", parts.voice.talk())
        assertTrue(parts.link.said.isEmpty())
        assertTrue(parts.speaker.spoken.isEmpty())
        assertEquals(VoicePhase.Ready, parts.voice.phase)
        assertEquals(listOf(VoiceAudioUse.Listening, VoiceAudioUse.Idle), parts.uses)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    @Test fun aRefusedMessageIsSpokenNotShown() = runTest {
        val link = FakeLink().apply { answer = VoiceReply.refused("Your computer is offline.") }
        val parts = makeController(link = link, listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        assertEquals(listOf("Your computer is offline."), parts.speaker.spoken)
        assertEquals("Your computer is offline.", parts.voice.state.problem)
    }

    @Test fun noPersiIsSaidAloud() = runTest {
        val link = FakeLink().apply { chat = null }
        val parts = makeController(link = link)
        parts.voice.talk()
        assertEquals(listOf(PersiVoiceController.NO_PERSI_LINE), parts.speaker.spoken)
    }

    @Test fun aCardIsAnnouncedOnceAndNeverAnsweredByVoice() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "push it" })
        parts.voice.talk()
        val chat = VoiceConversation(isRunning = true, replyId = "old", reply = "Earlier answer.", approval = VoiceApproval("q1", "Command approval", "git push"))
        parts.link.push(chat)
        parts.link.push(chat)
        assertEquals(listOf(PersiVoiceController.NEEDS_YOU_LINE), parts.speaker.spoken)
        assertEquals(VoicePhase.NeedsYou, parts.voice.phase)
    }

    @Test fun speakingOverTheReplyStopsIt() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += listOf("hello", "stop") })
        parts.voice.talk()
        parts.link.push(VoiceConversation(replyId = "r1", reply = "A long answer."))
        assertEquals(VoicePhase.Talking, parts.voice.phase)
        parts.voice.interrupt()
        assertEquals(1, parts.speaker.stops)
        assertTrue(parts.voice.phase == VoicePhase.Thinking || parts.voice.phase == VoicePhase.Ready)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    @Test fun listeningOpensOnlyAfterSpeechStops() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += listOf("one", "two") })
        parts.voice.talk()
        parts.link.push(VoiceConversation(replyId = "r1", reply = "Answer."))
        parts.voice.talk()
        assertTrue(parts.speaker.stops >= 1)
        assertEquals(listOf("voice-1", "voice-2"), parts.link.said.map { it.second })
    }

    @Test fun endingLetsEverythingGo() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "hello" })
        parts.voice.talk()
        parts.voice.end()
        assertEquals(1, parts.link.closed)
        assertTrue(parts.listener.cancelled >= 1)
        assertTrue(parts.speaker.stops >= 1)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    @Test fun theSessionStaysActiveWhileWaitingForPersi() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        assertEquals(VoiceAudioUse.Waiting, parts.voice.audioUse)
        assertFalse(VoiceAudioUse.Idle in parts.uses)
        // A run that ends with nothing new to read ends the turn.
        parts.link.push(VoiceConversation(isRunning = true, replyId = "old", reply = "Earlier answer."))
        parts.link.push(VoiceConversation(isRunning = false, replyId = "old", reply = "Earlier answer."))
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    @Test fun aLongReplyIsCutAtTheDesktopsSpokenLimit() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        val long = List(40) { "This sentence is part of a long answer." }.joinToString(" ")
        parts.link.push(VoiceConversation(replyId = "r1", reply = long))
        val spoken = parts.speaker.spoken.last()
        assertTrue(spoken.length <= SpokenText.PHONE_LIMIT + SpokenText.MORE.length + 1)
        assertTrue(spoken.endsWith(SpokenText.MORE))
    }

    @Test fun aSlowReplyIsSaidToBeOnThePhone() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS - 1)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "Not before two minutes")
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken)
        assertEquals(PersiVoiceController.TIMEOUT_LINE, parts.voice.state.problem)
    }

    @Test fun aReplyInTimeCancelsTheTimeout() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        parts.link.push(VoiceConversation(replyId = "r1", reply = "Done."))
        parts.speaker.finish()
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS * 2)
        runCurrent()
        assertEquals(listOf("Done."), parts.speaker.spoken)
    }

    @Test fun aListenerErrorIsSpoken() = runTest {
        val listener = FakeListener().apply { error = VoiceListenException(VoiceListenException.Reason.NotAllowed) }
        val parts = makeController(listener = listener)
        parts.voice.talk()
        assertTrue(parts.link.said.isEmpty())
        assertEquals(listOf("Allow the microphone and speech recognition for Persi in Settings."), parts.speaker.spoken)
    }

    @Test fun askingSendsWithoutListening() = runTest {
        val parts = makeController(listener = FakeListener().apply { phrases += "never heard" })
        parts.voice.ask(PersiVoiceController.WHAT_NEEDS_ME)
        assertEquals(listOf("What needs me right now?"), parts.link.said.map { it.first })
        assertEquals(listOf("never heard"), parts.listener.phrases.toList())
        assertEquals(VoicePhase.Thinking, parts.voice.phase)
        assertFalse(VoiceAudioUse.Listening in parts.uses)
    }

    @Test fun theRecognizerHearsTheGivenHintsAndNamesAreSpelledFromThem() = runTest {
        val listener = FakeListener().apply { phrases += "ask easychamp" }
        val uses = mutableListOf<VoiceAudioUse>()
        val voice = PersiVoiceController(FakeLink(), listener, FakeSpeaker(), this, audio = { uses += it }, hints = { listOf("EasyChamp") })
        assertEquals("ask EasyChamp", voice.talk())
        assertEquals(listOf("EasyChamp"), listener.seenHints)
    }

    @Test fun aNoticeIsAnnouncedAndReturnsOnceRead() = runTest {
        val parts = makeController()
        var done = false
        launch { parts.voice.announce("GPT-Live is not set up on your computer. Using built-in voice."); done = true }
        runCurrent()
        assertFalse(done)
        assertEquals(VoiceAudioUse.Speaking, parts.voice.audioUse)
        parts.speaker.finish()
        runCurrent()
        assertTrue(done)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    /** Stop while the words are still going out: when the send returns, no reply wait starts and nothing is read later. */
    @Test fun stopWhileSendingArmsNoReplyWait() = runTest {
        val link = FakeLink().apply { sending = CompletableDeferred() }
        val parts = makeController(link = link, listener = FakeListener().apply { phrases += "status" })
        backgroundScope.launch { parts.voice.talk() }
        runCurrent()
        assertEquals(VoicePhase.Thinking, parts.voice.phase)
        parts.voice.interrupt()
        parts.voice.closeTurn()
        link.sending?.complete(Unit)
        runCurrent()
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS * 2)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty(), "nothing is read after Stop: ${parts.speaker.spoken}")
        assertFalse(VoiceAudioUse.Speaking in parts.uses)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    /** Words the recognizer already had when Stop came are not sent. */
    @Test fun wordsHeardAfterStopAreNotSent() = runTest {
        val listener = FakeListener().apply { phrases += "status" }
        val parts = makeController(listener = listener)
        listener.during = {
            parts.voice.interrupt()
            parts.voice.closeTurn()
        }
        assertEquals("", parts.voice.talk())
        assertTrue(parts.link.said.isEmpty(), "sent after Stop: ${parts.link.said}")
        advanceTimeBy(PersiVoiceController.REPLY_TIMEOUT_MS * 2)
        runCurrent()
        assertTrue(parts.speaker.spoken.isEmpty())
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }

    /** Stop also silences a line the controller says itself, such as "needs you" or a refusal. */
    @Test fun stopSilencesALineTheControllerSays() = runTest {
        val link = FakeLink().apply { answer = VoiceReply.refused("Your computer is offline.") }
        val parts = makeController(link = link, listener = FakeListener().apply { phrases += "status" })
        parts.voice.talk()
        assertEquals(listOf("Your computer is offline."), parts.speaker.spoken)
        assertEquals(VoiceAudioUse.Speaking, parts.voice.audioUse)
        parts.voice.interrupt()
        assertEquals(1, parts.speaker.stops)
        assertEquals(VoiceAudioUse.Idle, parts.voice.audioUse)
    }
}
