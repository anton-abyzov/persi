package com.specwithcode.sync

import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.VoiceStatus
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Which engine and computer a Talk turn runs on. Port of the iOS `VoiceTalkLiveTests` engine
 * choices and `theVoiceMachinePickPrefersPersisOwnAndPassesOverSilentOnes`, with a virtual clock.
 */
class VoiceTurnStartTest {
    private fun ready(live: Boolean = true, voices: List<LiveVoice>? = null) =
        VoiceStatus(liveKeySaved = true, liveAvailable = live, monthlySpentUsd = 1.0, monthlyCapUsd = 10.0, sessionLimitMinutes = 20.0, lockedPhoneVoice = true, voices = voices)

    /** The computers a turn can reach: what each answers to `voice.status`, and whether it answers at all. */
    private inner class Machines(val scope: TestScope) {
        val statuses = mutableMapOf<String, VoiceStatus>("own" to ready())
        val silent = mutableMapOf<String, CompletableDeferred<Unit>>()
        val asked = mutableListOf<String>()
        val started = mutableListOf<String>()
        var startFails: LiveUnavailable? = null
        var startVoice: String? = null
        var seats = VoiceSeats("own")
        val preferences = MemoryPhonePreferences()
        val settings = VoiceSettings(preferences)
        val traces = VoiceTurnTraceStore(preferences)

        suspend fun answer(machine: String): VoiceStatusAnswer {
            asked += machine
            silent[machine]?.await()
            return statuses[machine]?.let { VoiceStatusAnswer.Answered(it) } ?: VoiceStatusAnswer.None
        }

        val picker = VoiceMachinePicker(preferences, scope, { scope.testScheduler.currentTime }) { id ->
            (answer(id) as? VoiceStatusAnswer.Answered)?.status
        }

        val start = VoiceTurnStart(
            settings, picker, scope, { scope.testScheduler.currentTime }, { seats },
            status = { answer(it) },
            runLive = { machine ->
                started += machine
                startFails?.let { VoiceTurnStart.LiveOpen.Failed(it) } ?: VoiceTurnStart.LiveOpen.Opened(startVoice)
            },
            traces = traces,
            wallClock = { Instant.ofEpochMilli(scope.testScheduler.currentTime) },
        )
    }

    private fun TestScope.machines(engine: VoiceEngineChoice? = VoiceEngineChoice.GptLive) = Machines(this).also { m ->
        engine?.let { m.settings.engine = it }
    }

    @Test fun aReadyMachineRunsTheTurnLive() = runTest {
        val m = machines()
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals("live", m.start.lastPath)
        assertEquals(listOf("own"), m.asked)
        assertEquals(listOf("own"), m.started)
    }

    @Test fun aChosenBuiltInNeverAsksTheMachineForLive() = runTest {
        val m = machines(VoiceEngineChoice.BuiltIn)
        assertEquals(VoiceTurnStart.Start.BuiltIn(null), m.start.start())
        assertEquals("built-in: chosen", m.start.lastPath)
        assertTrue(m.asked.isEmpty() && m.started.isEmpty())
    }

    /** With "Transcribe with ElevenLabs" on, a chosen Built-in reads whether the computer can beside the turn, never before it. */
    @Test fun aChosenBuiltInWithScribeReadsStatusWithoutWaiting() = runTest {
        val m = machines(VoiceEngineChoice.BuiltIn)
        m.settings.transcribeWithElevenLabs = true
        m.statuses["own"] = ready().copy(transcribeAvailable = true)
        m.silent["own"] = CompletableDeferred()
        val start = testScheduler.currentTime
        assertEquals(VoiceTurnStart.Start.BuiltIn(null), m.start.start())
        assertEquals(start, testScheduler.currentTime, "no wait before listening")
        runCurrent()
        assertEquals(listOf("own"), m.asked)
        assertFalse(m.settings.scribeReady)
        m.silent.getValue("own").complete(Unit)
        advanceUntilIdle()
        assertTrue(m.settings.scribeReady, "the answer arrives beside the turn")
        assertTrue(m.started.isEmpty())
    }

    @Test fun aStatusReadWithNoAnswerInTimeStillStartsLive() = runTest {
        val m = machines()
        m.silent["own"] = CompletableDeferred()
        m.start.statusWaitMs = 30
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals("live", m.start.lastPath, "the start went out without the status")
        assertEquals(1, m.asked.count { it == "own" }, "one wait, not a second read of the same computer")
        assertEquals(30, testScheduler.currentTime)
        m.silent.getValue("own").complete(Unit)
    }

    @Test fun aSecondTurnSoonAfterSkipsTheStatusWait() = runTest {
        val m = machines()
        m.start.start()
        m.silent["own"] = CompletableDeferred()
        val before = testScheduler.currentTime
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals(before, testScheduler.currentTime, "started on the status read a moment ago")
        assertEquals(listOf("own", "own"), m.started)
        m.silent.getValue("own").complete(Unit)
    }

    @Test fun aMachineWithoutLiveFallsBackToBuiltInWithItsReason() = runTest {
        val m = machines()
        m.statuses["own"] = ready(live = false)
        val result = assertIs<VoiceTurnStart.Start.BuiltIn>(m.start.start())
        assertEquals("built-in: computer not ready", m.start.lastPath)
        assertEquals(VoiceEngineResolver.notice(LiveUnavailable.Unsupported), result.notice)
        assertTrue(m.started.isEmpty())
        // A computer without a key says so.
        m.statuses["own"] = VoiceStatus(liveKeySaved = false, liveAvailable = false, lockedPhoneVoice = false)
        assertEquals(VoiceEngineResolver.notice(LiveUnavailable.NotSetUp), assertIs<VoiceTurnStart.Start.BuiltIn>(m.start.start()).notice)
    }

    @Test fun anEngineNeverChosenRunsLiveWhenTheMachineHasIt() = runTest {
        val m = machines(engine = null)
        assertFalse(m.settings.engineChosen)
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals("live", m.start.lastPath)
        assertTrue(m.settings.engine == VoiceEngineChoice.GptLive && m.settings.engineChosen, "saved, so Settings shows it")
    }

    @Test fun anEngineNeverChosenStaysBuiltInWithoutAWordWhenTheMachineLacksLive() = runTest {
        val m = machines(engine = null)
        m.statuses["own"] = ready(live = false)
        assertEquals(VoiceTurnStart.Start.BuiltIn(null), m.start.start(), "no notice for a choice nobody made")
        assertTrue(m.start.lastPath.startsWith("built-in"))
        assertTrue(m.started.isEmpty())
        assertFalse(m.settings.engineChosen)
    }

    @Test fun gptLiveFallsBackToBuiltInWithANoticeWhenTheStartFails() = runTest {
        val m = machines()
        m.startFails = LiveUnavailable.SpendLimit
        assertEquals(VoiceTurnStart.Start.BuiltIn("You reached this month's GPT-Live limit. Using built-in voice."), m.start.start())
        assertEquals("built-in: start failed: spendLimit", m.start.lastPath)
    }

    @Test fun noPersiMeansNoComputer() = runTest {
        val m = machines()
        val start = VoiceTurnStart(m.settings, m.picker, this, { testScheduler.currentTime }, { null }, { m.answer(it) }, { error("never") })
        assertEquals(VoiceTurnStart.Start.BuiltIn(VoiceEngineResolver.notice(LiveUnavailable.Unsupported)), start.start())
        assertEquals("built-in: no computer", start.lastPath)
    }

    /** 1719: Persi's own computer cannot run it, another of its seats can: the turn runs there, and the pick is kept. */
    @Test fun anotherSeatWithLiveTakesTheTurn() = runTest {
        val m = machines()
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("own", true), VoiceSeats.Member("m4", true)))
        m.statuses["own"] = ready(live = false)
        m.statuses["m4"] = ready()
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals(listOf("m4"), m.started)
        assertEquals("m4", m.picker.voiceMachineId)
        assertEquals("m4", m.preferences.string(VoiceMachinePicker.KEY))
        // The pick is only used while that seat is online.
        assertEquals("own", m.picker.voiceEnvironment(VoiceSeats("own", listOf(VoiceSeats.Member("m4", false)))))
    }

    @Test fun aSilentSeatIsPassedOverAfterThreeSeconds() = runTest {
        val m = machines()
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("m4", true), VoiceSeats.Member("m3", true)))
        m.statuses["own"] = ready(live = false)
        m.statuses["m3"] = ready()
        m.silent["m4"] = CompletableDeferred()
        val pick = async { m.picker.pick(m.seats, null) }
        runCurrent()
        assertFalse(pick.isCompleted, "m4 comes before m3 and has not answered")
        testScheduler.advanceTimeBy(VoiceMachinePicker.WAIT_MS + 100)
        runCurrent()
        assertTrue(pick.isCompleted)
        assertEquals("m3", m.picker.voiceMachineId)
        m.silent.getValue("m4").complete(Unit)
    }

    @Test fun callersAtTheSameTimeShareOneAskAndARecentAnswerIsReused() = runTest {
        val m = machines()
        m.statuses["own"] = ready(live = false)
        val first = async { m.picker.pick(m.seats, null) }
        val second = async { m.picker.pick(m.seats, null) }
        first.await()
        second.await()
        assertEquals(1, m.asked.size)
        m.picker.pick(m.seats, null, ifOlderThanMs = 600_000)
        assertEquals(1, m.asked.size)
    }

    /** A chosen ElevenLabs voice that Persi's own computer lacks sends the turn to the seat that has it. */
    @Test fun theSeatWithTheChosenVoiceWins() = runTest {
        val sarah = LiveVoice("elevenlabs:sarah", "Sarah", LiveVoice.Provider.ElevenLabs)
        val marin = LiveVoice("gpt:marin", "Marin", LiveVoice.Provider.GptLive)
        val m = machines()
        m.settings.liveVoiceId = sarah.id
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("m4", true)))
        m.statuses["own"] = ready(voices = listOf(marin))
        m.statuses["m4"] = ready(voices = listOf(marin, sarah))
        assertEquals(VoiceTurnStart.Start.Running, m.start.start())
        assertEquals(listOf("m4"), m.started)
    }

    @Test fun aLateStatusUpdatesTheSettingsOnlyForTheSameComputer() = runTest {
        val m = machines()
        m.statuses["own"] = ready().copy(transcribeAvailable = true)
        m.silent["own"] = CompletableDeferred()
        m.start.start()
        assertFalse(m.settings.scribeAvailable)
        m.silent.getValue("own").complete(Unit)
        advanceUntilIdle()
        assertTrue(m.settings.scribeAvailable, "the late answer counts for the next turn")

        val moved = machines()
        moved.statuses["own"] = ready().copy(transcribeAvailable = true)
        moved.silent["own"] = CompletableDeferred()
        moved.start.start()
        moved.seats = VoiceSeats("elsewhere")
        moved.silent.getValue("own").complete(Unit)
        advanceUntilIdle()
        assertFalse(moved.settings.scribeAvailable, "voice moved to another computer meanwhile")
    }

    @Test fun theVoiceMachinePickPrefersPersisOwnAndPassesOverSilentOnes() {
        val answers = VoiceMachineAnswers()
        val ids = listOf("own", "m4", "m3")
        assertNull(answers.decide(ids, waiting = true))
        answers.ready["m4"] = true
        answers.voiced["m4"] = true
        assertNull(answers.decide(ids, waiting = true))
        assertEquals(VoiceMachineAnswers.Pick.Machine("m4"), answers.decide(ids, waiting = false))
        answers.ready["own"] = false
        assertEquals(VoiceMachineAnswers.Pick.Machine("m4"), answers.decide(ids, waiting = true))
        answers.ready["own"] = true
        answers.voiced["own"] = true
        assertEquals(VoiceMachineAnswers.Pick.Machine("own"), answers.decide(ids, waiting = true))
        // A chosen voice: a ready machine without it waits for one that has it.
        val voiced = VoiceMachineAnswers()
        voiced.ready["own"] = true; voiced.voiced["own"] = false
        assertNull(voiced.decide(ids, waiting = true), "the others may have the voice")
        assertEquals(VoiceMachineAnswers.Pick.Machine("own"), voiced.decide(ids, waiting = false), "out of time: ready beats nothing")
        voiced.ready["m4"] = true; voiced.voiced["m4"] = true
        assertEquals(VoiceMachineAnswers.Pick.Machine("m4"), voiced.decide(ids, waiting = true), "the one with the voice wins over the first ready")
        // A faster peer never takes Persi's own place before it has answered.
        val fast = VoiceMachineAnswers()
        fast.ready["m4"] = true; fast.voiced["m4"] = true
        assertNull(fast.decide(ids, waiting = true), "Persi's own machine has not answered yet")
        fast.ready["own"] = true; fast.voiced["own"] = true
        assertEquals(VoiceMachineAnswers.Pick.Machine("own"), fast.decide(ids, waiting = true))
        val none = VoiceMachineAnswers()
        none.ready.putAll(mapOf("own" to false, "m4" to false, "m3" to false))
        assertEquals(VoiceMachineAnswers.Pick.NoneReady, none.decide(ids, waiting = true))
        assertNull(none.decide(ids, waiting = false))
    }

    /** One line per turn, no words or audio, the last 20 (1886 AC-09). */
    @Test fun eachTurnLeavesOneTraceLine() = runTest {
        val m = machines()
        m.settings.liveVoiceId = "gpt:cedar"
        m.startVoice = "gpt:marin"
        m.start.start()
        testScheduler.advanceTimeBy(420)
        m.start.replyStarted()
        m.start.replyStarted()
        m.start.interrupted(local = true, delayMs = 0)
        m.start.interrupted(local = true, delayMs = 180)
        m.start.interrupted(local = false, delayMs = null)
        val trace = m.traces.turns.single()
        assertEquals("live", trace.path)
        assertEquals("own", trace.machine)
        assertEquals("gpt:cedar", trace.voiceAsked)
        assertEquals("gpt:marin", trace.voiceUsed)
        assertEquals(0, trace.readyMs)
        assertEquals(420, trace.firstAudioMs)
        assertEquals(listOf("tap:0", "speech:180", "computer heard speech:-1"), trace.interrupts)
        repeat(25) {
            testScheduler.advanceTimeBy(1_000)
            m.start.start()
        }
        assertEquals(VoiceTurnTrace.LIMIT, m.traces.turns.size)
        val builtIn = machines(VoiceEngineChoice.BuiltIn)
        builtIn.start.start()
        assertEquals("built-in: chosen", builtIn.traces.turns.single().path)
    }

    /** Another voice than the chosen one shows beside Talk, and goes when the chosen one is back (1886 AC-13). */
    @Test fun aSubstitutedVoiceIsNamedUntilTheChosenOneReturns() = runTest {
        val m = machines()
        m.statuses["own"] = ready(voices = FixtureVoice.voices)
        m.settings.liveVoiceId = "elevenlabs:sample-sarah"
        m.startVoice = "gpt:marin"
        m.start.start()
        assertEquals("Marin", m.start.voice.substitute)
        assertEquals("gpt:marin", m.start.voice.voiceInUse)
        m.start.voiceChanged("gpt:unknown")
        assertEquals("the default voice", m.start.voice.substitute)
        m.start.voiceChanged("elevenlabs:sample-sarah")
        assertNull(m.start.voice.substitute)
        assertEquals("Last talk used Marin. Sarah is not on the computer that answered.", VoiceSubstitute.menuLine("Marin", "Sarah"))
        assertEquals("Persi's voice, Sarah. Last talk used Marin.", VoiceSubstitute.accessibilityLabel("Sarah", "Marin"))
        assertEquals("Persi's voice, Sarah", VoiceSubstitute.accessibilityLabel("Sarah", null))
        // Nothing chosen: whatever the computer speaks in is the choice.
        val plain = VoiceSubstitute()
        plain.changed("gpt:cedar", asked = null, voices = FixtureVoice.voices)
        assertNull(plain.substitute)
    }

    /** A tap stopped while the status read waits neither picks another machine nor opens a session (iPhone `starting == attempt`). */
    @Test fun aStoppedTapOpensNothingAfterItsStatusRead() = runTest {
        val m = machines()
        m.statuses["own"] = ready(live = false)
        m.statuses["m4"] = ready()
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("m4", true)))
        m.silent["own"] = CompletableDeferred()
        var current = true
        val result = async { m.start.start { current } }
        runCurrent()
        current = false
        m.silent.getValue("own").complete(Unit)
        advanceUntilIdle()
        assertEquals(VoiceTurnStart.Start.Running, result.await())
        assertEquals(listOf("own"), m.asked, "no pick after the stop")
        assertTrue(m.started.isEmpty(), "no live session for a stopped tap")
        assertEquals("", m.start.lastPath, "no false start-failed path")
    }

    /** Stopped while another machine is picked: the session is still not opened. */
    @Test fun aTapStoppedDuringThePickOpensNothing() = runTest {
        val m = machines()
        m.statuses["own"] = ready(live = false)
        m.statuses["m4"] = ready()
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("m4", true)))
        m.silent["m4"] = CompletableDeferred()
        var current = true
        val result = async { m.start.start { current } }
        runCurrent()
        assertTrue("m4" in m.asked, "the pick asks the other machine")
        current = false
        m.silent.getValue("m4").complete(Unit)
        advanceUntilIdle()
        assertEquals(VoiceTurnStart.Start.Running, result.await())
        assertTrue(m.started.isEmpty())
    }

    /** Each tap looks again, at most every five minutes, and moves back to Persi's own machine once it can run live. */
    @Test fun aTapMovesBackToPersisOwnMachineWithinFiveMinutes() = runTest {
        val m = machines()
        m.seats = VoiceSeats("own", listOf(VoiceSeats.Member("m4", true)))
        m.statuses["own"] = ready(live = false)
        m.statuses["m4"] = ready()
        m.start.prepare()
        advanceUntilIdle()
        assertEquals("m4", m.picker.voiceMachineId)
        // Persi's machine gets its key back; the next tap within five minutes does not ask again.
        m.statuses["own"] = ready()
        m.asked.clear()
        m.start.prepare()
        advanceUntilIdle()
        assertTrue(m.asked.isEmpty())
        assertEquals("m4", m.picker.voiceMachineId)
        testScheduler.advanceTimeBy(VoiceTurnStart.PICK_REUSE_MS)
        m.start.prepare()
        advanceUntilIdle()
        assertNull(m.picker.voiceMachineId, "Persi's own machine again")
    }
}
