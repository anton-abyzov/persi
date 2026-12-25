package com.specwithcode.sync

import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.VoiceSurface
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import com.specwithcode.wire.LiveSessionInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

// Talking to Persi on this phone: the Talk button, the composer's "Talk live with Persi", the
// launcher shortcuts and the `specwithcode://talk` link all start a turn here (1690). Port of the
// iOS `VoiceTalk` for an unlocked phone; the app hands in the controller's platform parts and
// runs the microphone service around each turn through [VoiceTalk.Hooks].

/** A GPT-Live turn as the tap rules see it ([LiveTurn]). */
interface LiveTalkTurn {
    /** Persi's live reply is playing. */
    val isSpeaking: Boolean

    /** Stops the reply and keeps the session listening. */
    fun interrupt()

    /** Ends the live session. */
    fun stop()
}

/** Where a GPT-Live turn is, for the live panel. */
enum class LivePhase(val label: String) {
    /** From the tap until the computer opened the session; the microphone already listens. */
    Connecting("Connecting"),
    Listening("Listening"),

    /** Persi's live reply is playing; a tap stops it and keeps listening. */
    Speaking("Persi is speaking"),
}

/** What the Talk controls show. */
data class VoiceTalkState(
    /** A turn runs: from the tap until the reply was read, Persi needs the phone, or Stop. */
    val isRunning: Boolean = false,
    val phase: VoicePhase = VoicePhase.Ready,
    /** The name of the voice the last live talk used instead of the chosen one. */
    val substitute: String? = null,
    /** What was last read aloud, for the notification. */
    val lastSpoken: String? = null,
    /** The GPT-Live turn running now; null for built-in or no turn. */
    val live: LivePhase? = null,
)

/**
 * One controller per model. Call it from one thread (the main thread in the app). [makeController]
 * builds the turn's controller over the link to Persi's seat chosen on this phone, with the
 * phone's recognizer and voice. With [live] parts a turn can run on GPT-Live through the computer
 * chosen for voice; without them ([liveSupported] false) an engine never chosen stays built-in
 * without a word.
 *
 * Ownership: exactly one turn owns the microphone, the live relay, the microphone service, the
 * engine hold, the reply subscription and every pending send at a time. Starting anything new (a
 * Talk tap, a live open, a typed question, a shortcut) first ends the previous owner completely
 * and cancels all its coroutines. Every suspension point in a turn checks that it still is the
 * owner before it sends, speaks, installs a callback or settles. Ending is idempotent and lets
 * everything go together. The owner token is the private `Turn`; the controller's sends and the
 * live start re-check it through the `current` predicate they are given.
 */
class VoiceTalk(
    private val model: AppModel,
    private val scope: CoroutineScope,
    val settings: VoiceSettings,
    private val picker: VoiceMachinePicker,
    private val makeController: (EnginePersiLink) -> PersiVoiceController,
    now: () -> Long,
    liveSupported: Boolean = false,
    runLive: (suspend (String) -> VoiceTurnStart.LiveOpen)? = null,
    traces: VoiceTurnTraceStore? = null,
    /** This phone's GPT-Live parts; with them a turn can run live, as on the iPhone. */
    private val live: LiveParts? = null,
) {
    /**
     * What a GPT-Live turn needs from the app (1690 D-08): the relay to the computer chosen for
     * voice, and the phone's echo-cancelled microphone and speaker. Port of the iOS `liveRoute`
     * and `liveAudio`.
     */
    class LiveParts(
        /** The relay channel to one computer; null when it cannot be reached that way. */
        val channel: (String) -> LiveRelayChannel?,
        /** The microphone and speaker for one turn, with the audio set for a call; null where there is none. */
        val audio: () -> LiveAudioDevice?,
        /** The phone's language as a BCP 47 tag, sent as the session's locale. */
        val locale: () -> String,
        /** Gives the audio back (focus, call mode) after a live turn or one that did not open. */
        val release: () -> Unit = {},
        val makeTurnId: () -> String = { java.util.UUID.randomUUID().toString().lowercase() },
    )

    private val liveSupported: Boolean = liveSupported || live != null
    private val now = now

    /**
     * What the app does around a turn: [began] at its start (the engine hold), [capture] once the
     * turn is going to open the microphone (the microphone service and its notification; never
     * for a typed question), and [ended] when it is over, which lets all of them go together.
     * [capture] throws [CaptureRefused] when the microphone service may not start: the turn ends
     * there, before anything listens.
     */
    class Hooks(
        val began: () -> Unit = {},
        val phase: (VoicePhase, String?) -> Unit = { _, _ -> },
        val ended: () -> Unit = {},
        val capture: () -> Unit = {},
    )

    /** The microphone service refused to start (no microphone permission, the app not in front). */
    class CaptureRefused : Exception("The microphone service may not start now.")

    var hooks = Hooks()

    /** How long a turn waits for the model to load Persi on a cold start (a launcher shortcut). */
    var loadWaitMs: Long = LOAD_WAIT_MS

    /** Set by the live turn while it runs; null for built-in. */
    var liveTurn: LiveTalkTurn? = null

    val turnStart = VoiceTurnStart(
        settings = settings,
        picker = picker,
        scope = scope,
        now = now,
        seats = { VoiceSeats.of(model.value.aide) },
        status = { model.engine.voiceStatus(it) },
        runLive = runLive ?: { machine -> openLive(machine) },
        traces = traces,
    )

    private val mutableState = MutableStateFlow(VoiceTalkState())
    val state: StateFlow<VoiceTalkState> = mutableState.asStateFlow()

    val isRunning: Boolean get() = mutableState.value.isRunning
    val phase: VoicePhase get() = mutableState.value.phase

    /** What the last turn ran on and why: `live`, or `built-in: <why>`. */
    var lastPath: String = ""
        private set

    private var controller: PersiVoiceController? = null
    private var controllerSeat: Any? = null
    private var link: EnginePersiLink? = null

    /**
     * The owner of the phone's voice. The rule, kept here and nowhere else:
     *
     * - Exactly one turn owns the microphone, the live relay, the microphone service, the engine
     *   hold, Persi's chat (the reply subscription) and every send still on its way.
     * - Starting anything new (a Talk tap that does not only stop, a live open, a typed question,
     *   a launcher shortcut) first ends the previous owner completely with [endTurn], which cancels
     *   every coroutine that owner runs: a phrase still waiting for the socket never goes out.
     * - After every suspension a turn checks [Turn.current] before it sends, speaks, installs a
     *   callback or settles; a turn that is no longer the owner does nothing more.
     * - Ending is idempotent and lets everything go together: the microphone, the live session,
     *   the microphone service, the engine hold and Persi's chat.
     * - A turn waits only on what it started: Persi's run counts as its wait once its own words
     *   went, and only until another run takes the chat. A phrase refused or heard empty, or a
     *   send refused, ends the turn once its notice was said, whatever else runs in the chat.
     *
     * A notice said after a live session ended is a new owner of its own ([endWithNotice]), so
     * the coroutine of the turn it replaces stops even while it still runs.
     */
    private inner class Turn {
        /** Every coroutine of this turn: its tap or question, its live open, its settle poll, its notice. */
        val jobs = mutableListOf<Job>()

        /** Still opening: no phrase heard yet and no live session installed, so a tap stops it. */
        var starting = true

        /** It opens the microphone, so the microphone service was started for it. */
        var capturing = false

        val current: Boolean get() = owner === this

        fun launch(block: suspend () -> Unit) {
            jobs += scope.launch { if (current) block() }
        }
    }

    private var owner: Turn? = null

    /** Anything holds the phone's voice now: a turn, a live session, or one still opening. */
    private val owned: Boolean get() = owner != null || isRunning || openingLive != null || liveTurn != null

    /** The seat that received the turn: the computer whose voice reads the reply. */
    val replyEnvironmentId: String? get() = link?.replyEnvironmentId

    /** Makes the calling coroutine the owner. Whatever owned the phone before must have ended. */
    private suspend fun own(): Turn {
        val turn = Turn()
        currentCoroutineContext()[Job]?.let { turn.jobs += it }
        owner = turn
        return turn
    }

    /**
     * One voice turn with Persi, or the tap rules of a turn already running (1886 AC-03):
     * - during a live reply, the tap stops the reply and keeps the session;
     * - while listening, starting or in a live turn, the tap stops the turn;
     * - otherwise (a built-in reply, a send or a typed question still running) the running turn
     *   ends fully and a new one starts.
     * Returns the words heard.
     */
    suspend fun talk(): String {
        val running = owner
        val live = liveTurn
        if (running != null && live != null && live.isSpeaking) {
            // The live turn's own interrupt callback records the tap in the trace, once.
            live.interrupt()
            return ""
        }
        if (running != null && (listening || live != null || openingLive != null || running.starting)) {
            stop()
            return ""
        }
        if (owned) stop()
        val turn = own()
        try {
            val voice = controller()
            begin(turn, capture = true)
            waitForModel()
            if (!turn.current) return ""
            turnStart.prepare()
            val start = start { turn.current && turn.starting }
            if (!turn.current) return ""
            when (start) {
                VoiceTurnStart.Start.Running -> {
                    turn.starting = false
                    setPhase(VoicePhase.Listening)
                    return ""
                }
                is VoiceTurnStart.Start.BuiltIn -> start.notice?.let { voice.announce(it) }
            }
            if (!turn.current) return ""
            turn.starting = false
            val words = voice.talk { turn.current }
            // Stopped or replaced while the phrase was heard or sent: that turn already ended.
            if (!turn.current) return words
            if (words.isEmpty() && !voice.isBusy) endTurn() else finishWhenQuiet(turn, voice)
            return words
        } catch (_: CaptureRefused) {
            // The microphone service may not start: the turn ends here, before anything listens.
            if (turn.current) endTurn()
            return ""
        } catch (e: Throwable) {
            // Ended by a throw (a hook, the voice) or a cancel from outside rather than a return:
            // the turn ends here, with its microphone, service and engine hold. A turn that was
            // ended or replaced is no longer the owner, and that end already let everything go.
            if (turn.current) endTurn()
            throw e
        }
    }

    /**
     * Asks Persi fixed words, as "What needs me" does, and reads the answer like any other.
     * Stop before the words go (the model still loading Persi on a cold start, the socket still
     * coming back) cancels the question: nothing is sent.
     */
    suspend fun ask(words: String) {
        // One turn at a time: a turn already running (a live conversation, a phrase being heard,
        // another question) ends fully first, its microphone, service and engine hold with it.
        if (owned) stop()
        val turn = own()
        try {
            val voice = controller()
            // A typed question holds the engine but opens no microphone, so no microphone service.
            begin(turn, capture = false)
            waitForModel()
            if (!turn.current) return
            voice.ask(words) { turn.current }
            if (!turn.current) return
            turn.starting = false
            finishWhenQuiet(turn, voice)
        } catch (e: Throwable) {
            // A throw or a cancel from outside ends the question's turn here, as [talk] does.
            if (turn.current) endTurn()
            throw e
        }
    }

    /**
     * The owner's microphone is open: the phase says so, or the recognizer still hears a phrase
     * while an open card in Persi's chat shows "needs you" as the phase.
     */
    private val listening: Boolean
        get() = phase == VoicePhase.Listening || controller?.audioUse == VoiceAudioUse.Listening

    /** Stops listening and speaking now: the turn that owns the phone ends, with everything it holds. */
    fun stop() = endTurn()

    /** Persi's live reply stops and the session keeps listening; nothing else changes. */
    fun interruptReply() {
        val session = liveTurn ?: return
        if (owner != null && session.isSpeaking) session.interrupt()
    }

    /**
     * The phone's audio stopped by itself during a live turn (the route went, the system
     * restarted audio): the session ends and [what] is said in the phone's voice.
     */
    fun liveAudioStopped(what: String) {
        (liveTurn as? LiveTurn)?.let { turn ->
            audioStoppedNotice = what
            turn.audioStopped()
            return
        }
        // Still opening: the microphone opened at the tap is gone, so the turn ends here and says
        // why, rather than open a session that hears nothing.
        val (turn, task) = openingLive ?: return
        openingLive = null
        task.cancel()
        turn.stop()
        live?.release?.invoke()
        mutableState.update { it.copy(live = null) }
        endWithNotice(what)
    }

    /**
     * The app left the front (Home, Recents, the screen off). A typed question runs without the
     * microphone service, so nothing outside the app could stop its spoken answer: it stops here.
     * A turn that listens keeps going under its service, with Stop in the notification.
     */
    fun leftFront() {
        if (isRunning && owner?.capturing != true) stop()
    }

    /**
     * A screen is about to open the microphone (dictation, a voice memo): a turn that listens, or
     * is starting to, ends first, so two microphone users never overlap. A typed question opens no
     * microphone and keeps going.
     */
    fun yieldMicrophone() {
        if (owner?.capturing == true || openingLive != null || liveTurn != null) stop()
    }

    /** The model is going away (sample data on or off): stop, and let Persi's chat go. */
    fun end() {
        stop()
        controller?.end()
        controller = null
        link = null
    }

    private fun begin(turn: Turn, capture: Boolean) {
        val was = isRunning
        mutableState.update { it.copy(isRunning = true) }
        if (!was) hooks.began()
        if (capture && !turn.capturing) {
            turn.capturing = true
            hooks.capture()
        }
    }

    private suspend fun start(current: () -> Boolean): VoiceTurnStart.Start {
        // No GPT-Live on this phone: an engine never chosen is built-in without a word, and the
        // status read that would choose GPT-Live for it is skipped. One chosen on purpose still
        // hears why it cannot run.
        if (!liveSupported && !settings.engineChosen) {
            val start = turnStart.builtInOnly("no live voice on this phone")
            lastPath = turnStart.lastPath
            return start
        }
        val start = turnStart.start(current)
        lastPath = turnStart.lastPath
        mutableState.update { it.copy(substitute = turnStart.voice.substitute) }
        return start
    }

    /** The computer said which voice speaks from here on: another than chosen shows beside Talk. */
    fun voiceChanged(id: String) {
        turnStart.voiceChanged(id)
        mutableState.update { it.copy(substitute = turnStart.voice.substitute) }
    }

    /** A launcher shortcut can start the app cold: Persi is looked for once the model loaded it, or after [loadWaitMs]. */
    private suspend fun waitForModel() {
        withTimeoutOrNull(loadWaitMs) {
            model.state.first { !(it.isLoading || (it.aideEnabled && it.aide == null && !it.allShellsLoaded)) }
        }
    }

    private fun controller(): PersiVoiceController {
        // Persi's seat, or Persi being on at all, can change between turns: a turn goes to the
        // seat chosen now, never to the one the first turn opened.
        val seat = model.value.aide?.takeIf { model.value.aideEnabled }?.ref
        controller?.let { current ->
            if (seat == controllerSeat) return current
            current.end()
            controller = null
            link = null
        }
        controllerSeat = seat
        val persi = EnginePersiLink(model, scope)
        val voice = makeController(persi)
        voice.onPhase = { phase ->
            mutableState.update { it.copy(phase = phase, lastSpoken = voice.lastSpoken) }
            hooks.phase(phase, voice.lastSpoken)
        }
        link = persi
        controller = voice
        return voice
    }

    private fun setPhase(next: VoicePhase) {
        mutableState.update { it.copy(phase = next) }
        hooks.phase(next, null)
    }

    /**
     * The turn ends once the reply is read, or Persi needs the phone. A backstop bounds the wait:
     * the poll starts as the send returns (or, when nothing went, as the notice starts), and a
     * turn that neither listens nor speaks is kept open no longer than the reply wait plus
     * [QUIET_MARGIN_MS] after that. Then it ends as Stop ends it, saying nothing. The reply wait
     * and its notice come first, a line being read is never cut, and a live turn never polls here.
     */
    private fun finishWhenQuiet(turn: Turn, voice: PersiVoiceController) {
        turn.launch {
            // Counted on the same clock as the reply timer's delay, which stops while the CPU
            // sleeps: wall time asleep never brings the deadline before the notice.
            val limit = voice.replyTimeoutMillis + QUIET_MARGIN_MS
            var waited = 0L
            while (turn.current && (voice.isBusy || voice.phase == VoicePhase.Thinking || voice.phase == VoicePhase.Talking)) {
                val quiet = voice.audioUse != VoiceAudioUse.Listening && voice.audioUse != VoiceAudioUse.Speaking && liveTurn == null
                if (quiet && waited >= limit) break
                delay(QUIET_POLL_MS)
                waited += QUIET_POLL_MS
            }
            if (turn.current) endTurn()
        }
    }

    /**
     * Hands the phone to a new owner that only says [notice] and then ends: whatever the turn it
     * replaces still runs is cancelled. The microphone service and the engine hold carry over.
     */
    private fun endWithNotice(notice: String) {
        val old = owner
        val next = Turn().apply {
            starting = false
            capturing = old?.capturing == true
        }
        owner = next
        old?.jobs?.forEach { it.cancel() }
        val voice = controller()
        next.launch {
            voice.announce(notice)
            if (next.current) endTurn()
        }
    }

    /**
     * Ends the turn however it ends (Stop, an error, its reply read, a new turn starting): every
     * coroutine of the owner is cancelled, the live session and the microphone close, the
     * conversation it opened closes so no later reply is read aloud, and the app lets the
     * microphone service and the engine hold go. Safe to call again: a second call does nothing.
     */
    private fun endTurn() {
        val turn = owner
        owner = null
        audioStoppedNotice = null
        // Its coroutines first, so none of them sends, speaks or settles after this.
        turn?.jobs?.forEach { it.cancel() }
        turn?.jobs?.clear()
        // A session still opening lets the microphone go now, so the audio can be given back.
        val opening = openingLive
        openingLive = null
        opening?.let { (session, task) ->
            task.cancel()
            session.stop()
            live?.release?.invoke()
        }
        val running = liveTurn
        liveTurn = null
        speakingWatch?.cancel()
        speakingWatch = null
        if (running != null) {
            running.stop()
            live?.release?.invoke()
        }
        // The recognizer and the voice stop only where they run: a live turn never touched them.
        controller?.takeIf { it.isBusy }?.interrupt()
        // Closing settles the phase: the ended turn shows no wait it no longer owns.
        controller?.closeTurn()
        val phase = controller?.phase ?: VoicePhase.Ready
        if (isRunning) {
            mutableState.update { it.copy(isRunning = false, phase = phase, live = null) }
            hooks.ended()
        } else if (mutableState.value.live != null) {
            mutableState.update { it.copy(live = null) }
        }
    }

    private var openingLive: Pair<LiveTurn, Job>? = null
    private var audioStoppedNotice: String? = null
    private var speakingWatch: Job? = null

    /**
     * Opens the live turn on [machine] (1690 AC-03): the microphone opens at the tap, the session
     * through the computer, and the turn runs until it ends or the person stops it. Why it could
     * not open falls back to built-in with the spoken notice. Port of the iOS `runLive`.
     */
    private suspend fun openLive(machine: String): VoiceTurnStart.LiveOpen {
        val parts = live ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        val mine = owner?.takeIf { it.starting } ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        val channel = parts.channel(machine) ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unreachable)
        val audio = parts.audio() ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        val transport = RelayLiveTransport(channel)
        val session = LiveTurn(transport, audio, audio, now)
        // An answer in another voice is said so beside Talk, and cleared when the chosen one is back.
        transport.onVoice = { id -> if (liveTurn === session) voiceChanged(id) }
        session.captureEarly = true
        // The session can end once it opened but before this turn takes it over below: that end is
        // kept and acted on there, never dropped, so a dead session is not installed as running.
        var installed = false
        var endedBeforeInstall = false
        var earlyProblem: LiveUnavailable? = null
        session.onEnd = { problem ->
            if (installed) {
                if (liveTurn === session) liveEnded(problem)
            } else {
                endedBeforeInstall = true
                earlyProblem = problem
            }
        }
        mutableState.update { it.copy(live = LivePhase.Connecting) }
        val request = LiveSessionRequest(
            turnId = parts.makeTurnId(),
            locale = parts.locale(),
            surface = VoiceSurface.Phone,
            voice = settings.liveVoiceId,
        )
        // The microphone opens with the start, before the computer answers: the notification says
        // Listening from here, while the panel still shows Connecting.
        hooks.phase(VoicePhase.Listening, null)
        // Opened beside the tap's coroutine, so a stop can cancel the start and its retries.
        val opened = CompletableDeferred<Result<LiveSessionInfo>>()
        val task = scope.launch { opened.complete(runCatching { session.start(request) { mine.current && mine.starting } }) }
        task.invokeOnCompletion { opened.complete(Result.failure(it ?: CancellationException("The live start ended."))) }
        mine.jobs += task
        openingLive = session to task
        val info = try {
            opened.await().getOrThrow()
        } catch (e: Throwable) {
            if (openingLive?.first === session) openingLive = null
            currentCoroutineContext().ensureActive()
            // Stop or a newer turn released this attempt: the audio may be theirs now.
            if (!mine.current) return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
            mutableState.update { it.copy(live = null) }
            // The audio goes back before built-in voice runs, and the notification stops saying Listening.
            parts.release()
            hooks.phase(VoicePhase.Ready, null)
            val reason = (e as? LiveUnavailableException)?.reason ?: LiveUnavailable.Unreachable
            return VoiceTurnStart.LiveOpen.Failed(reason)
        }
        if (openingLive?.first === session) openingLive = null
        if (!mine.current || !mine.starting) {
            session.stop()
            parts.release()
            return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        }
        liveTurn = session
        installed = true
        mine.starting = false
        info.monthlySpentUsd?.let { spent -> info.monthlyCapUsd?.let { cap -> settings.spent(spent, cap) } }
        session.onReplyStarted = {
            if (liveTurn === session) {
                turnStart.replyStarted()
                showLive(session)
            }
        }
        session.onInterrupt = { local ->
            if (liveTurn === session) {
                // Silence follows a tap at once; for speech the time is from the first loud frame
                // to the flush (1886 AC-09).
                turnStart.interrupted(local, session.lastInterruptDelayMs)
                showLive(session)
            }
        }
        if (endedBeforeInstall || !session.isRunning) {
            // Ended between the open and here: the turn ends now as any live end does. The tap's
            // own coroutine sees it no longer owns the turn and shows nothing more.
            liveEnded(earlyProblem)
            return VoiceTurnStart.LiveOpen.Opened(info.voice)
        }
        mutableState.update { it.copy(live = LivePhase.Listening) }
        watchSpeaking(session)
        return VoiceTurnStart.LiveOpen.Opened(info.voice)
    }

    /** The live panel follows the reply: it ends when the phone has played it all. */
    private fun watchSpeaking(session: LiveTurn) {
        speakingWatch?.cancel()
        speakingWatch = scope.launch {
            while (liveTurn === session) {
                showLive(session)
                delay(SPEAKING_POLL_MS)
            }
        }
    }

    /**
     * The live panel and the microphone notification follow the reply: Persi speaking while it
     * plays, listening otherwise. The microphone stays open in both.
     */
    private fun showLive(session: LiveTurn) {
        if (liveTurn !== session) return
        val next = if (session.isSpeaking) LivePhase.Speaking else LivePhase.Listening
        if (mutableState.value.live == next) return
        mutableState.update { it.copy(live = next) }
        hooks.phase(if (next == LivePhase.Speaking) VoicePhase.Talking else VoicePhase.Listening, null)
    }

    /**
     * The computer closes GPT-Live at a limit without speaking, and the phone says why in the
     * built-in voice. Port of the iOS `liveEnded`.
     */
    private fun liveEnded(problem: LiveUnavailable?) {
        liveTurn = null
        speakingWatch?.cancel()
        speakingWatch = null
        mutableState.update { it.copy(live = null) }
        live?.release?.invoke()
        val notice = audioStoppedNotice ?: problem?.let { VoiceEngineResolver.endNotice(it) }
        audioStoppedNotice = null
        if (notice == null) {
            setPhase(VoicePhase.Ready)
            return endTurn()
        }
        endWithNotice(notice)
    }

    companion object {
        const val LOAD_WAIT_MS = 10_000L
        const val QUIET_POLL_MS = 250L

        /** How long past the reply wait a quiet turn may stay open before the backstop ends it. */
        const val QUIET_MARGIN_MS = 10_000L

        /** How often the live panel checks whether the reply still plays. */
        const val SPEAKING_POLL_MS = 200L
    }
}

/** The live voices grouped by who speaks them, for the voice menu beside Talk (1705 AC-04). */
object LiveVoiceSections {
    data class Group(val title: String, val voices: List<LiveVoice>)

    fun of(voices: List<LiveVoice>): List<Group> = listOf(
        Group("ElevenLabs", voices.filter { it.provider == LiveVoice.Provider.ElevenLabs }),
        Group("GPT-Live", voices.filter { it.provider == LiveVoice.Provider.GptLive }),
    ).filter { it.voices.isNotEmpty() }

    /** The voice menu shows beside Talk with GPT-Live chosen and voices listed. */
    fun showsMenu(settings: VoiceSettings): Boolean = settings.engine == VoiceEngineChoice.GptLive && settings.voices.isNotEmpty()
}
