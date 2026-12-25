package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveUplink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.fail

/**
 * The ownership rule of [VoiceTalk] over every pair of a running phase and an event that can
 * land in it (review round 2). Each case runs a turn P to its Stop first, so P's answer can
 * still arrive late, then brings turn R to the phase, lets the event happen, and then lets
 * everything late happen too: held sends fail, P's and R's answers arrive, and the old
 * microphones deliver frames. After each step:
 *
 * - at most one microphone is open, counted each time one opens;
 * - nothing is sent, and no audio frame goes up, for a turn that was stopped or replaced;
 * - nothing is read aloud that is not the current turn's: never P's answer, and nothing of R
 *   once R ended;
 * - the microphone service, the engine hold and the microphone end together, and a turn that
 *   is not running holds none of them.
 */
class VoiceTalkInterleavingTest {
    enum class Running { OpeningBuiltIn, Listening, ListeningWithCard, Sending, Thinking, Speaking, LiveWaitingForMicrophone, LiveOpening, LiveRunning, AskWaiting, AskThinking }

    enum class Event { Stop, TapBuiltIn, TapLive, Ask, RelayEnded, SendFailsLate, SendSucceedsLate, OldReplyLate, ServiceRefused, StreamDropped }

    private class Case(val running: Running, val event: Event) {
        val problems = mutableListOf<String>()
        override fun toString() = "$running x $event"
    }

    private fun TestScope.settle(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    /** The texts R's own turn may read: its answer and its refusals. */
    private val ownTexts = setOf(R_REPLY, R_LATE_REPLY, R_REFUSAL, LATE_REFUSAL)

    /** Where a Talk tap only stops the turn (1886 AC-03): listening, still opening, or live. */
    private val stopsOnTap = setOf(Running.OpeningBuiltIn, Running.Listening, Running.ListeningWithCard, Running.LiveWaitingForMicrophone, Running.LiveOpening, Running.LiveRunning)

    /** Where R's words went and its answer is still to come. */
    private val waitsForAnswer = setOf(Running.Thinking, Running.AskThinking)

    /** Whether [event] in [running] ends R: Stop, anything new, or the relay ending a live R. */
    private fun ends(running: Running, event: Event): Boolean = when (event) {
        Event.Stop, Event.TapBuiltIn, Event.TapLive, Event.Ask, Event.ServiceRefused -> true
        Event.RelayEnded -> running == Running.LiveRunning
        else -> false
    }

    private fun TestScope.run(case: Case) {
        val parts = ownedTalk(holdOpen = case.running == Running.LiveOpening, speaker = FakeSpeaker())
        val talk = parts.talk
        val link = parts.link
        link.tracks = true
        val normalHooks = talk.hooks

        fun check(step: String) {
            if (parts.mostMicrophones > 1) case.problems += "$step: ${parts.mostMicrophones} microphones open at once"
            if (parts.microphones > 0 && !(talk.isRunning && parts.serviceOn && parts.holds.holds.isNotEmpty())) {
                case.problems += "$step: a microphone is open outside a running turn with its service and hold"
            }
            if (!talk.isRunning && (parts.holds.holds.isNotEmpty() || parts.serviceOn || parts.microphones > 0)) {
                case.problems += "$step: not running but holds=${parts.holds.holds} service=${parts.serviceOn} microphones=${parts.microphones}"
            }
            if (talk.isRunning && parts.holds.holds.isEmpty()) case.problems += "$step: running without the engine hold"
        }

        // P: a built-in turn whose words went, stopped before its answer came.
        parts.recognizer.phrases += P_WORDS
        backgroundScope.launch { talk.talk() }
        runCurrent()
        talk.stop()
        runCurrent()
        val pRow = link.row(P_WORDS)

        // R, brought to its phase.
        when (case.running) {
            Running.OpeningBuiltIn -> {
                parts.model.update { it.copy(isLoading = true) }
                parts.recognizer.phrases += R_WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.Listening -> backgroundScope.launch { talk.talk() }
            // Persi's chat has an open card, so the phase reads "needs you" while the microphone listens.
            Running.ListeningWithCard -> {
                link.approval = VoiceApproval("req-card", "Allow the command?")
                backgroundScope.launch { talk.talk() }
            }
            Running.Sending -> {
                link.socket = CompletableDeferred()
                parts.recognizer.phrases += R_WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.Thinking, Running.Speaking -> {
                parts.recognizer.phrases += R_WORDS
                backgroundScope.launch { talk.talk() }
            }
            Running.LiveOpening, Running.LiveRunning -> {
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            // The last microphone is still closing off the main thread: the live start waits for
            // it, suspended, and opens nothing until it let go.
            Running.LiveWaitingForMicrophone -> {
                parts.releasing = CompletableDeferred()
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            Running.AskWaiting -> {
                link.socket = CompletableDeferred()
                backgroundScope.launch { talk.ask(Q_WORDS) }
            }
            Running.AskThinking -> backgroundScope.launch { talk.ask(Q_WORDS) }
        }
        runCurrent()
        if (case.running == Running.Speaking) {
            link.answer(link.row(R_WORDS), "r-reply", R_REPLY)
            runCurrent()
        }
        if (case.running == Running.LiveRunning) settle(1_000)
        check("in ${case.running}")
        if (case.running == Running.LiveWaitingForMicrophone && parts.microphones > 0) {
            case.problems += "a microphone opened before the last one let go"
        }
        if (!talk.isRunning) case.problems += "R did not reach ${case.running}"

        // The event.
        val spokenBefore = parts.speaker.spoken.size
        val deliveredBefore = link.delivered.size
        val oldFeeds = parts.devices.flatMap { it.feeds }
        val oldRelays = parts.relays.toList()
        val audioBefore = oldRelays.sumOf { relay -> relay.sent.count { it is LiveUplink.Audio } }
        val listensBefore = parts.recognizer.listens
        when (case.event) {
            Event.Stop -> talk.stop()
            Event.TapBuiltIn -> {
                parts.settings.engine = VoiceEngineChoice.BuiltIn
                backgroundScope.launch { talk.talk() }
            }
            Event.TapLive -> {
                parts.settings.engine = VoiceEngineChoice.GptLive
                backgroundScope.launch { talk.talk() }
            }
            Event.Ask -> backgroundScope.launch { talk.ask(NEW_WORDS) }
            Event.RelayEnded -> parts.relays.lastOrNull()?.push(LiveDownlink.Ended(null))
            Event.SendFailsLate -> {
                link.answer = VoiceReply.refused(R_REFUSAL)
                link.socket?.complete(Unit)
            }
            Event.SendSucceedsLate -> link.socket?.complete(Unit)
            Event.OldReplyLate -> link.answer(pRow, "p-reply", P_REPLY)
            // R's run shows, works in a tool call with no answer yet, and the chat's stream drops
            // while the socket stays up.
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
        }
        runCurrent()
        talk.hooks = normalHooks
        check("after the event")
        // The tap rule: a tap while R listens, opens or runs live only stops it; nothing new listens.
        if ((case.event == Event.TapBuiltIn || case.event == Event.TapLive) && case.running in stopsOnTap) {
            if (talk.isRunning) case.problems += "a tap while ${case.running} started a new turn instead of stopping"
            if (parts.recognizer.listens != listensBefore) case.problems += "a tap while ${case.running} listened again"
        }
        val rEnded = ends(case.running, case.event)
        if (rEnded && case.event == Event.Stop && talk.isRunning) case.problems += "still running after Stop"
        // A dropped stream is no answer: a turn whose words went keeps waiting for its own.
        val waitsThroughDrop = case.event == Event.StreamDropped && case.running in waitsForAnswer
        if (waitsThroughDrop && !talk.isRunning) case.problems += "a dropped stream ended R before its answer"

        // Everything late: the last microphone lets go, held sends fail, both answers arrive, the
        // old microphones deliver frames.
        val ownerBeforeRelease = talk.isRunning
        parts.releasing?.complete(Unit)
        parts.releasing = null
        runCurrent()
        if (case.running == Running.LiveWaitingForMicrophone && !ownerBeforeRelease && parts.microphones > 0) {
            case.problems += "a microphone opened for a turn that ended while it waited"
        }
        // The stream catches up: the chat is live again and the run is over.
        link.stale = false
        link.running = false
        link.answer = VoiceReply.refused(LATE_REFUSAL)
        link.socket?.complete(Unit)
        runCurrent()
        link.answer(pRow, "p-reply", P_REPLY)
        runCurrent()
        link.row(R_WORDS)?.let { link.answer(it, "r-late", R_LATE_REPLY) }
        link.row(Q_WORDS)?.let { link.answer(it, "q-late", R_LATE_REPLY) }
        runCurrent()
        repeat(10) { oldFeeds.forEach { feed -> feed(ShortArray(480) { 600 }) } }
        check("after the late events")
        settle(1_000)
        parts.speaker.finish()
        settle(20_000)
        check("once settled")

        val spoken = parts.speaker.spoken.drop(spokenBefore)
        if (P_REPLY in parts.speaker.spoken) case.problems += "P's answer was read"
        if (waitsThroughDrop && R_LATE_REPLY !in spoken) case.problems += "R's answer after a dropped stream was never read"
        // A new question shares the socket R's words waited for: the refusal that comes back late
        // for it is its own, not R's.
        val allowed = if (rEnded) setOfNotNull(LATE_REFUSAL.takeIf { case.event == Event.Ask }) else ownTexts
        spoken.filter { it in ownTexts && it !in allowed }.takeIf { it.isNotEmpty() }?.let { case.problems += "read for an ended R: $it" }
        val sent = link.delivered.drop(deliveredBefore)
        val allowedSends = buildSet {
            if (!rEnded) addAll(listOf(R_WORDS, Q_WORDS))
            if (case.event == Event.Ask) add(NEW_WORDS)
        }
        sent.filter { it !in allowedSends }.takeIf { it.isNotEmpty() }?.let { case.problems += "sent after R ended: $it" }
        if (P_WORDS in sent) case.problems += "P's words went again"
        if (rEnded) {
            val audioAfter = oldRelays.sumOf { relay -> relay.sent.count { it is LiveUplink.Audio } }
            if (audioAfter != audioBefore) case.problems += "${audioAfter - audioBefore} audio frames went up after R ended"
        }
        for (relay in oldRelays) {
            val close = relay.sent.indexOf(LiveUplink.Close)
            if (close >= 0 && close != relay.sent.lastIndex) case.problems += "sent after the close: ${relay.sent.drop(close + 1)}"
        }

        // The end: everything goes together, and nothing runs on.
        talk.stop()
        parts.speaker.finish()
        settle(30_000)
        check("after the final Stop")
        if (talk.isRunning || talk.state.value.live != null) case.problems += "still running after the final Stop"
        if (parts.microphones != 0) case.problems += "${parts.microphones} microphones open after the final Stop"
        if (parts.events.count { it == "began" } != parts.events.count { it == "ended" }) case.problems += "began ${parts.events.count { it == "began" }} times, ended ${parts.events.count { it == "ended" }}"
    }

    @Test fun everyRunningPhaseAndEventKeepsOneOwner() = runTest {
        val failures = mutableListOf<String>()
        for (running in Running.entries) {
            for (event in Event.entries) {
                val case = Case(running, event)
                run(case)
                if (case.problems.isNotEmpty()) failures += "$case: ${case.problems.joinToString("; ")}"
            }
        }
        if (failures.isNotEmpty()) fail("${failures.size} of ${Running.entries.size * Event.entries.size} cases broke the rule:\n" + failures.joinToString("\n"))
    }

    companion object {
        const val P_WORDS = "What changed before?"
        const val P_REPLY = "The answer to the stopped turn."
        const val R_WORDS = "What changed now?"
        const val Q_WORDS = "What needs me right now?"
        const val NEW_WORDS = "Anything new?"
        const val R_REPLY = "The answer to this turn."
        const val R_LATE_REPLY = "The late answer to this turn."
        const val R_REFUSAL = "That did not go through."
        const val LATE_REFUSAL = "The computer is offline."
    }
}
