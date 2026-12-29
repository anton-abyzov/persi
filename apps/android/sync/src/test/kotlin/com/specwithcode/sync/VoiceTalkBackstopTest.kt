package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The backstop of a built-in turn (review round 5): a turn that neither listens nor speaks is
 * never kept open longer than the reply wait plus a margin. Rounds 3, 4 and 5 each found another
 * way for a turn to sit in Thinking with no deadline; whatever the next one is, the turn still
 * ends by itself, with its microphone service and engine hold. Virtual time, sample engine.
 */
class VoiceTalkBackstopTest {
    private fun TestScope.settle(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private val deadline = PersiVoiceController.REPLY_TIMEOUT_MS + VoiceTalk.QUIET_MARGIN_MS

    /** Starts a turn whose words went, on a chat that follows the person's messages. */
    private fun TestScope.asked(): OwnedTalk {
        val parts = ownedTalk(speaker = FakeSpeaker())
        parts.link.tracks = true
        parts.recognizer.phrases += WORDS
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf(WORDS), parts.link.delivered)
        return parts
    }

    /**
     * The run writes past the reply wait; the notice is said at two minutes, not before. The
     * chat's stream then drops while the answer is still being written. The stale picture no
     * longer brings Thinking back after the notice: the turn ends once the notice was said,
     * well before the backstop, and says nothing more.
     */
    @Test fun aStreamThatDropsAfterTheTimeoutNoticeStillEndsTheTurn() = runTest {
        val parts = asked()
        parts.link.running = true
        parts.link.writing = "The build"
        parts.link.redraw()
        settle(PersiVoiceController.REPLY_TIMEOUT_MS - 1)
        assertTrue(parts.speaker.spoken.isEmpty(), "said before the reply wait ran out: ${parts.speaker.spoken}")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        settle(2)
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken, "the timeout notice was not said")
        parts.link.writing = "The build is"
        parts.link.redraw()
        parts.link.stale = true
        parts.link.redraw()
        runCurrent()
        parts.speaker.finish()
        settle(5_000)
        assertFalse(parts.talk.isRunning, "the turn still runs in ${parts.talk.phase} after the notice")
        settle(deadline)
        assertFalse(parts.talk.isRunning, "the turn still runs in ${parts.talk.phase}")
        assertFalse(parts.serviceOn, "the microphone service stayed on")
        assertTrue(parts.holds.holds.isEmpty(), "the engine hold stayed: ${parts.holds.holds}")
        assertEquals(0, parts.microphones)
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken, "the backstop said something")
    }

    /** A reply still being read when the deadline passes is never cut; the turn ends once it was read. */
    @Test fun theBackstopNeverCutsAReplyBeingRead() = runTest {
        val parts = asked()
        settle(PersiVoiceController.REPLY_TIMEOUT_MS - 20_000)
        parts.link.answer(parts.link.row(WORDS), "r1", "A long answer.")
        runCurrent()
        assertEquals(listOf("A long answer."), parts.speaker.spoken)
        settle(deadline)
        assertTrue(parts.talk.isRunning, "the backstop cut a reply being read")
        assertEquals(VoicePhase.Talking, parts.talk.phase)
        parts.speaker.finish()
        settle(1_000)
        assertFalse(parts.talk.isRunning)
        assertTrue(parts.holds.holds.isEmpty())
    }

    /**
     * The phone's wall clock keeps counting while the CPU sleeps; the reply timer does not. Time
     * asleep never brings the backstop before the timeout notice.
     */
    @Test fun timeAsleepNeverEndsTheTurnBeforeTheNotice() = runTest {
        var slept = 0L
        val parts = ownedTalk(speaker = FakeSpeaker(), asleep = { slept })
        parts.link.tracks = true
        parts.recognizer.phrases += WORDS
        backgroundScope.launch { parts.talk.talk() }
        runCurrent()
        assertEquals(listOf(WORDS), parts.link.delivered)
        parts.link.running = true
        parts.link.redraw()
        settle(60_000)
        slept = 70_000
        settle(1_000)
        assertTrue(parts.talk.isRunning, "the turn ended before its reply wait ran out")
        assertEquals(VoicePhase.Thinking, parts.talk.phase)
        settle(PersiVoiceController.REPLY_TIMEOUT_MS - 61_000)
        assertEquals(listOf(PersiVoiceController.TIMEOUT_LINE), parts.speaker.spoken, "the timeout notice was not said")
    }

    // The property: every phase and event of [VoiceTalkInterleavingTest], plus a send refused
    // while offline, a stale picture at any point and a timeout notice with late text, then no
    // further input past the deadline. A turn still running must be listening or live.

    enum class Running { OpeningBuiltIn, Listening, ListeningWithCard, Sending, Thinking, Speaking, LiveWaitingForMicrophone, LiveOpening, LiveRunning, AskWaiting, AskThinking }

    enum class Event {
        Stop, TapBuiltIn, TapLive, Ask, RelayEnded, SendFailsLate, SendSucceedsLate, OldReplyLate, ServiceRefused, StreamDropped,
        SendRefusedOffline, TimeoutWithLateText, RunsAgainAfterAnswer,
    }

    enum class Stale { Never, BeforeEvent, AfterEvent }

    /** The chat shows the run writing its answer, then its stream drops and stays down. */
    private fun TestScope.dropStream(link: SocketLink) {
        link.running = true
        link.writing = link.writing ?: "The answer so"
        link.redraw()
        runCurrent()
        link.stale = true
        link.redraw()
        runCurrent()
    }

    private fun TestScope.run(running: Running, event: Event, stale: Stale): List<String> {
        val problems = mutableListOf<String>()
        val parts = ownedTalk(holdOpen = running == Running.LiveOpening, speaker = FakeSpeaker())
        val talk = parts.talk
        val link = parts.link
        link.tracks = true
        val normalHooks = talk.hooks

        // P: a built-in turn whose words went, stopped before its answer came.
        parts.recognizer.phrases += "What changed before?"
        backgroundScope.launch { talk.talk() }
        runCurrent()
        talk.stop()
        runCurrent()

        when (running) {
            Running.OpeningBuiltIn -> {
                parts.model.update { it.copy(isLoading = true) }
                parts.recognizer.phrases += WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.Listening -> backgroundScope.launch { talk.talk() }
            Running.ListeningWithCard -> {
                link.approval = VoiceApproval("req-card", "Allow the command?")
                backgroundScope.launch { talk.talk() }
            }
            Running.Sending -> {
                link.socket = CompletableDeferred()
                parts.recognizer.phrases += WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.Thinking, Running.Speaking -> {
                parts.recognizer.phrases += WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.LiveOpening, Running.LiveRunning -> {
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            Running.LiveWaitingForMicrophone -> {
                parts.releasing = CompletableDeferred()
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            Running.AskWaiting -> {
                link.socket = CompletableDeferred()
                backgroundScope.launch { talk.ask(QUESTION) }
            }
            Running.AskThinking -> backgroundScope.launch { talk.ask(QUESTION) }
        }
        runCurrent()
        if (running == Running.Speaking) {
            link.answer(link.row(WORDS), "r-reply", "The answer to this turn.")
            runCurrent()
        }
        if (running == Running.LiveRunning) settle(1_000)
        if (stale == Stale.BeforeEvent) dropStream(link)

        when (event) {
            Event.Stop -> talk.stop()
            Event.TapBuiltIn -> {
                parts.settings.engine = VoiceEngineChoice.BuiltIn
                backgroundScope.launch { talk.talk() }
            }
            Event.TapLive -> {
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            Event.Ask -> backgroundScope.launch { talk.ask("Anything new?") }
            Event.RelayEnded -> parts.relays.lastOrNull()?.push(LiveDownlink.Ended(null))
            Event.SendFailsLate -> {
                link.answer = VoiceReply.refused("That did not go through.")
                link.socket?.complete(Unit)
            }
            Event.SendSucceedsLate -> link.socket?.complete(Unit)
            Event.OldReplyLate -> link.answer(link.row("What changed before?"), "p-reply", "The answer to the stopped turn.")
            Event.StreamDropped -> {
                link.running = true
                link.redraw()
                runCurrent()
                link.stale = true
                link.redraw()
                runCurrent()
                settle(5_000)
            }
            Event.ServiceRefused -> {
                talk.hooks = VoiceTalk.Hooks(
                    began = normalHooks.began,
                    phase = normalHooks.phase,
                    ended = normalHooks.ended,
                    capture = { throw VoiceTalk.CaptureRefused() },
                )
                parts.settings.engine = VoiceEngineChoice.BuiltIn
                backgroundScope.launch { talk.talk() }
            }
            // F1: a stale picture with the offline problem while the words wait, then the refusal.
            Event.SendRefusedOffline -> {
                link.offline = OFFLINE
                link.stale = true
                link.redraw()
                runCurrent()
                link.answer = VoiceReply.refused(OFFLINE)
                link.socket?.complete(Unit)
            }
            // F2: the run writes past the reply wait and adds text while the notice is said.
            Event.TimeoutWithLateText -> {
                link.running = true
                link.writing = "The build"
                link.redraw()
                settle(PersiVoiceController.REPLY_TIMEOUT_MS + 1)
                link.writing = "The build is"
                link.redraw()
            }
            // The answer is read, then the chat runs again with no new row and never settles.
            Event.RunsAgainAfterAnswer -> {
                link.row(WORDS)?.let { link.answer(it, "r-own", "The answer to this turn.") }
                link.row(QUESTION)?.let { link.answer(it, "q-own", "The answer to the question.") }
                runCurrent()
                link.running = true
                link.redraw()
            }
        }
        runCurrent()
        talk.hooks = normalHooks
        if (stale == Stale.AfterEvent) dropStream(link)

        // No further input. Speech plays to its end, a held microphone release completes, and a
        // send still waiting for the socket is refused once the link's own socket wait runs out.
        parts.releasing?.complete(Unit)
        parts.releasing = null
        runCurrent()
        val holdsTheMicrophone = talk.isRunning && (parts.microphones > 0 || talk.state.value.live != null)
        val start = currentTime
        var socketGaveUp = false
        while (currentTime - start < HORIZON_MS) {
            settle(5_000)
            if (!socketGaveUp && currentTime - start >= SOCKET_WAIT_MS) {
                socketGaveUp = true
                link.answer = VoiceReply.refused(OFFLINE)
                link.socket?.complete(Unit)
                runCurrent()
            }
            parts.speaker.finish()
            runCurrent()
        }
        val listensOrLive = parts.microphones > 0 || talk.state.value.live != null
        if (talk.isRunning && !listensOrLive) problems += "still running in ${talk.phase} with nothing listening, speaking or live"
        if (!talk.isRunning && (parts.holds.holds.isNotEmpty() || parts.serviceOn || parts.microphones > 0)) {
            problems += "ended but holds=${parts.holds.holds} service=${parts.serviceOn} microphones=${parts.microphones}"
        }
        if (holdsTheMicrophone && event !in ending && !talk.isRunning) problems += "the backstop cut a turn that listens or runs live"

        talk.stop()
        parts.speaker.finish()
        settle(30_000)
        if (talk.isRunning || parts.holds.holds.isNotEmpty() || parts.serviceOn || parts.microphones != 0) problems += "not released after the final Stop"
        return problems
    }

    /** Events that end or replace the turn of the phase, or end it with its own refusal. */
    private val ending = setOf(Event.Stop, Event.TapBuiltIn, Event.TapLive, Event.Ask, Event.ServiceRefused, Event.RelayEnded)

    @Test fun everyQuietTurnEndsByItselfPastTheDeadline() = runTest {
        val failures = mutableListOf<String>()
        var cases = 0
        for (running in Running.entries) for (event in Event.entries) for (stale in Stale.entries) {
            cases += 1
            val problems = run(running, event, stale)
            if (problems.isNotEmpty()) failures += "$running x $event x stale $stale: ${problems.joinToString("; ")}"
        }
        if (failures.isNotEmpty()) fail("${failures.size} of $cases cases kept a quiet turn open:\n" + failures.joinToString("\n"))
    }

    companion object {
        const val WORDS = "What changed now?"
        const val QUESTION = "What needs me right now?"
        const val OFFLINE = "The computer is offline."

        /** The link's own wait for the socket before it refuses a send (`socketWaitMillis`). */
        const val SOCKET_WAIT_MS = 10_000L

        /** Past the socket wait, the reply wait, the margin and a notice, with room to spare. */
        const val HORIZON_MS = 400_000L
    }
}
