package com.specwithcode.sync

import com.specwithcode.sync.VoiceSessionState.Effect
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Port of the iOS `SessionPhaseTests`, with the same vectors. */
class VoiceSessionStateTest {
    private fun chat(
        running: Boolean = false,
        replyId: String? = null,
        reply: String? = null,
        approval: VoiceApproval? = null,
        problem: String? = null,
        loaded: Boolean = true,
        revision: Int? = null,
        online: Boolean = true,
    ) = VoiceConversation(loaded, running, online, replyId, reply, approval, problem, revision)

    private val approval = VoiceApproval("r1", "Command approval", "git push")

    @Test fun recoveredPhoneClearsItsWarningAndPreservesANewerError() {
        val state = VoiceSessionState()
        val warning = chat(problem = "M1 is offline.")
        state.apply(warning, speaks = false)
        state.apply(chat(), speaks = false)
        assertNull(state.problem)
        state.apply(warning, speaks = false)
        state.failed("No words were heard.")
        state.apply(chat(), speaks = false)
        assertEquals("No words were heard.", state.problem)
    }

    /**
     * A stopped turn's run still works when the next turn's words go: they queue behind it. That
     * run neither ends the new wait nor, once it ends, lets the turn stop before its own answer.
     */
    @Test fun anEarlierRunStillWorkingDoesNotEndTheWaitOfQueuedWords() {
        val state = VoiceSessionState()
        state.apply(chat(running = true, replyId = "a1", reply = "Earlier"), speaks = true)
        state.willSend("And the tests?")
        // The earlier run works on; the new words wait in the queue behind it.
        state.apply(chat(running = true, replyId = "a1", reply = "Earlier").copy(hasQueued = true), speaks = true)
        assertTrue(state.awaitingRun, "the earlier run ended the wait")
        // The earlier run ends before the queued one starts.
        state.apply(chat(replyId = "a1", reply = "Earlier").copy(hasQueued = true), speaks = true)
        assertTrue(state.awaitingRun, "the wait ended between the runs")
        assertEquals(VoicePhase.Thinking, state.phase)
        // The queued words run now, and their answer is read.
        state.apply(chat(running = true, replyId = "a1", reply = "Earlier"), speaks = true)
        assertEquals(false, state.awaitingRun)
        assertEquals(Effect.Speak("The tests pass.", "a2"), state.apply(chat(replyId = "a2", reply = "The tests pass."), speaks = true))
    }

    @Test fun anOldReplyIsNeverSpoken() {
        val state = VoiceSessionState()
        assertNull(state.apply(chat(replyId = "a1", reply = "Earlier answer"), speaks = true))
        assertEquals(VoicePhase.Ready, state.phase)
        assertEquals("Earlier answer", state.shownReply)
    }

    @Test fun sendThinkThenSpeakOnce() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a1", reply = "Earlier"), speaks = true)
        assertNull(state.willSend("What is running?"))
        assertEquals(VoicePhase.Thinking, state.phase)
        assertNull(state.shownReply)
        assertNull(state.apply(chat(running = true, replyId = "a1", reply = "Earlier"), speaks = true))
        assertEquals(VoicePhase.Thinking, state.phase)
        // A reply that is still streaming is not spoken.
        assertNull(state.apply(chat(running = true, replyId = "a2", reply = "Two thr"), speaks = true))
        assertEquals(Effect.Speak("Two threads are running.", "a2"), state.apply(chat(replyId = "a2", reply = "Two threads are running."), speaks = true))
        assertEquals(VoicePhase.Talking, state.phase)
        assertNull(state.apply(chat(replyId = "a2", reply = "Two threads are running."), speaks = true))
        state.speechFinished()
        assertEquals(VoicePhase.Ready, state.phase)
    }

    @Test fun aFastReplyWithoutARunningUpdateStillLands() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a1", reply = "Earlier"), speaks = true)
        state.willSend("Hi")
        assertEquals(Effect.Speak("Hello.", "a2"), state.apply(chat(replyId = "a2", reply = "Hello."), speaks = true))
    }

    @Test fun silentWhenSpokenRepliesAreOff() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = false)
        state.willSend("Hi")
        assertNull(state.apply(chat(replyId = "a2", reply = "Hello."), speaks = false))
        assertEquals(VoicePhase.Ready, state.phase)
        assertEquals("Hello.", state.shownReply)
    }

    @Test fun anUnloadedChatDoesNotSetTheBaseline() {
        val state = VoiceSessionState()
        state.apply(chat(loaded = false), speaks = true)
        // The first loaded picture is the baseline, so its reply stays silent.
        assertNull(state.apply(chat(replyId = "a1", reply = "Earlier"), speaks = true))
    }

    @Test fun anApprovalTakesTheScreenAndStopsSpeech() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.willSend("Push it")
        state.apply(chat(replyId = "a2", reply = "Pushing."), speaks = true)
        assertEquals(VoicePhase.Talking, state.phase)
        assertEquals(Effect.StopSpeaking, state.apply(chat(running = true, replyId = "a2", reply = "Pushing.", approval = approval), speaks = true))
        assertEquals(VoicePhase.NeedsYou, state.phase)
        state.apply(chat(running = true, replyId = "a2", reply = "Pushing."), speaks = true)
        assertEquals(VoicePhase.Thinking, state.phase)
    }

    @Test fun aReplyThatComesWithAnApprovalIsNotSpoken() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.willSend("Push it")
        assertNull(state.apply(chat(replyId = "a2", reply = "I need your OK.", approval = approval), speaks = true))
        assertEquals(VoicePhase.NeedsYou, state.phase)
    }

    @Test fun aRefusalShowsAndReturnsToReady() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.willSend("Hi")
        state.failed("M5 is offline, so the message wasn't sent.")
        assertEquals(VoicePhase.Ready, state.phase)
        assertEquals("M5 is offline, so the message wasn't sent.", state.problem)
        state.willSend("Hi again")
        assertNull(state.problem)
    }

    /**
     * After a refusal or the timeout notice, a stale picture of another run's reply still being
     * written does not bring Thinking back: the turn no longer waits on anything.
     */
    @Test fun aStalePictureAfterARefusalOrTimeoutDoesNotBringThinkingBack() {
        for (end in listOf("failed", "timedOut")) {
            val state = VoiceSessionState()
            state.apply(chat(running = true, replyId = "w", reply = "The build").copy(replyStreaming = true), speaks = true)
            state.willSend("Hi")
            if (end == "failed") state.failed("M5 is offline, so the message wasn't sent.") else state.timedOut("No answer yet.")
            state.apply(chat(replyId = "w", reply = "The build is").copy(replyStreaming = true, synchronized = false), speaks = true)
            assertEquals(VoicePhase.Ready, state.phase, "after $end")
        }
    }

    @Test fun speakingAgainInterruptsSpeech() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.willSend("Hi")
        state.apply(chat(replyId = "a2", reply = "Hello."), speaks = true)
        assertEquals(Effect.StopSpeaking, state.willSend("One more thing"))
        assertEquals(VoicePhase.Thinking, state.phase)
    }

    @Test fun tappingStopsSpeech() {
        val state = VoiceSessionState()
        assertNull(state.interrupt())
        state.apply(chat(), speaks = true)
        state.willSend("Hi")
        state.apply(chat(replyId = "a2", reply = "Hello."), speaks = true)
        assertEquals(Effect.StopSpeaking, state.interrupt())
        assertEquals(VoicePhase.Ready, state.phase)
    }

    @Test fun heardWordsWaitUntilSent() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        assertNull(state.heard("  open a worktree  "))
        assertEquals(VoicePhase.Heard, state.phase)
        assertEquals("open a worktree", state.draft)
        assertNull(state.willSend("open a worktree"))
        assertNull(state.draft)
        assertEquals(VoicePhase.Thinking, state.phase)
    }

    @Test fun heardWordsCanBeDropped() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.heard("delete everything")
        state.discardDraft()
        assertEquals(VoicePhase.Ready, state.phase)
        assertNull(state.draft)
        assertNull(state.heard("   "))
        assertEquals(VoicePhase.Ready, state.phase)
    }

    @Test fun hearingStopsSpeechAndAnApprovalStillWins() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.willSend("Hi")
        state.apply(chat(replyId = "a2", reply = "Hello."), speaks = true)
        assertEquals(Effect.StopSpeaking, state.heard("one more"))
        assertEquals(VoicePhase.Heard, state.phase)
        state.apply(chat(running = true, replyId = "a2", reply = "Hello.", approval = approval), speaks = true)
        assertEquals(VoicePhase.NeedsYou, state.phase)
    }

    @Test fun aReplyThatArrivesAfterAProblemClearsIt() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        state.willSend("hello")
        state.failed("No reply yet. Check the chat on your phone.")
        assertNotNull(state.problem)
        state.apply(chat(replyId = "a1", reply = "Fresh reply."), speaks = true)
        assertNull(state.problem)
        assertEquals("Fresh reply.", state.shownReply)
    }

    @Test fun aPictureThatArrivesLateChangesNothing() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier.", revision = 10), speaks = true)
        state.willSend("hello")
        assertEquals(Effect.Speak("Fresh.", "a1"), state.apply(chat(replyId = "a1", reply = "Fresh.", revision = 30), speaks = true))
        state.speechFinished()
        assertNull(state.apply(chat(running = true, replyId = "a0", reply = "Earlier.", revision = 20), speaks = true))
        assertEquals(VoicePhase.Ready, state.phase)
        assertEquals("Fresh.", state.shownReply)
    }

    @Test fun noReplyIsReadTwice() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        state.willSend("hello")
        assertNotNull(state.apply(chat(replyId = "a1", reply = "Fresh."), speaks = true))
        state.speechFinished()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        assertNull(state.apply(chat(replyId = "a1", reply = "Fresh."), speaks = true))
    }

    @Test fun aReplyThatCameWithARequestIsReadOnceTheRequestIsAnswered() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        state.willSend("publish it")
        assertNull(state.apply(chat(replyId = "a1", reply = "I need your OK.", approval = approval), speaks = true))
        assertEquals(VoicePhase.NeedsYou, state.phase)
        assertEquals(Effect.Speak("I need your OK.", "a1"), state.apply(chat(replyId = "a1", reply = "I need your OK."), speaks = true))
    }

    @Test fun theFirstLoadedPictureIsNeverTheAnswer() {
        val state = VoiceSessionState()
        state.apply(chat(loaded = false), speaks = true)
        state.willSend("hello")
        assertNull(state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true))
        assertEquals(VoicePhase.Thinking, state.phase)
        assertEquals(Effect.Speak("Fresh.", "a1"), state.apply(chat(replyId = "a1", reply = "Fresh."), speaks = true))
    }

    @Test fun anOfflineComputerIsItsOwnState() {
        val state = VoiceSessionState()
        state.apply(chat(online = false), speaks = true)
        assertTrue(state.isOffline)
    }

    @Test fun listeningStopsSpeechAndEndsInHeardOrReady() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        state.willSend("hello")
        assertNotNull(state.apply(chat(replyId = "a1", reply = "Fresh."), speaks = true))
        assertEquals(Effect.StopSpeaking, state.startListening())
        assertEquals(VoicePhase.Listening, state.phase)
        state.stopListening()
        assertEquals(VoicePhase.Ready, state.phase)
        state.startListening()
        state.heard("what is running")
        assertTrue(state.phase == VoicePhase.Heard && !state.isListening)
        state.startListening()
        assertNull(state.apply(chat(replyId = "a1", reply = "Fresh.", approval = approval), speaks = true))
        assertEquals(VoicePhase.NeedsYou, state.phase)
    }

    @Test fun aRequestClosesListening() {
        val state = VoiceSessionState()
        state.apply(chat(), speaks = true)
        state.startListening()
        state.apply(chat(approval = approval), speaks = true)
        assertTrue(state.phase == VoicePhase.NeedsYou && !state.isListening)
        // Answered: the screen does not go back to a microphone that was closed.
        state.apply(chat(), speaks = true)
        assertEquals(VoicePhase.Ready, state.phase)
    }

    @Test fun givingUpLeavesThinkingUntilTheChatMovesAgain() {
        val state = VoiceSessionState()
        state.apply(chat(replyId = "a0", reply = "Earlier."), speaks = true)
        state.willSend("hello")
        state.apply(chat(running = true, replyId = "a0", reply = "Earlier.", revision = 5), speaks = true)
        state.gaveUp("Still no reply.")
        assertTrue(state.phase == VoicePhase.Ready && state.problem == "Still no reply.")
        // The same picture read again changes nothing.
        state.apply(chat(running = true, replyId = "a0", reply = "Earlier.", revision = 6), speaks = true)
        assertTrue(state.phase == VoicePhase.Ready && state.problem == "Still no reply.")
        // Nor does the computer going offline with the same old run.
        state.apply(chat(running = true, replyId = "a0", reply = "Earlier.", revision = 7, online = false), speaks = true)
        assertTrue(state.phase == VoicePhase.Ready && state.problem == "Still no reply.")
        // A new one does.
        state.apply(chat(running = true, replyId = "a1", reply = "Wor", revision = 8), speaks = true)
        assertEquals(VoicePhase.Thinking, state.phase)
    }

    @Test fun phasesKeepTheIPhoneLabels() {
        assertEquals(listOf("Tap to speak", "Listening", "Heard", "Thinking", "Talking", "Needs you"), VoicePhase.entries.map { it.label })
    }

    /** A chat opened from the cache with a stale run flag is not running, as the iPhone's `showsRunning`. */
    @Test fun aStaleRunFlagIsNotARun() {
        val cached = ChatState(title = "Persi", subtitle = "", isLoaded = true, isStale = true, isRunning = true, machineLabel = "M4", machineOnline = true)
        assertEquals(false, VoiceConversation.of(cached).isRunning)
        assertEquals(true, VoiceConversation.of(cached.copy(isStale = false)).isRunning)
    }
}
