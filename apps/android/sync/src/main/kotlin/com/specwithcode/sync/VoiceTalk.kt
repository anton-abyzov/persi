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
     */
    class Hooks(
        val began: () -> Unit = {},
        val phase: (VoicePhase, String?) -> Unit = { _, _ -> },
        val ended: () -> Unit = {},
        val capture: () -> Unit = {},
    )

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
    private var starting: Any? = null
    private var settle: Job? = null

    /** The question [ask] runs, until its words went; Stop cancels it. */
    private var asking: Job? = null

    /** The running turn opens the microphone, so its microphone service was started. */
    private var capturing = false

    /** Bumped each time a turn ends, so a step suspended across the end leaves the next turn alone. */
    private var ended = 0L

    /** The seat that received the turn: the computer whose voice reads the reply. */
    val replyEnvironmentId: String? get() = link?.replyEnvironmentId

    /**
     * One voice turn with Persi, or the tap rules of a turn already running (1886 AC-03):
     * - during a live reply, the tap stops the reply and keeps the session;
     * - while listening, starting or in a live turn, the tap stops the turn;
     * - during a built-in reply, the tap stops the reply and starts a new turn.
     * Returns the words heard.
     */
    suspend fun talk(): String {
        val live = liveTurn
        if (isRunning && live != null && live.isSpeaking) {
            // The live turn's own interrupt callback records the tap in the trace, once.
            live.interrupt()
            return ""
        }
        if (isRunning && (phase == VoicePhase.Listening || live != null || starting != null)) {
            stop()
            return ""
        }
        if (isRunning && phase == VoicePhase.Talking) controller?.interrupt()
        val attempt = Any()
        val generation = ended
        starting = attempt
        try {
            val voice = controller()
            begin(capture = true)
            waitForModel()
            if (starting !== attempt) return ""
            turnStart.prepare()
            val start = start { starting === attempt }
            if (starting !== attempt) return ""
            when (start) {
                VoiceTurnStart.Start.Running -> {
                    setPhase(VoicePhase.Listening)
                    return ""
                }
                is VoiceTurnStart.Start.BuiltIn -> start.notice?.let { voice.announce(it) }
            }
            if (starting !== attempt) return ""
            starting = null
            val turn = ended
            val words = voice.talk()
            // Stopped while the phrase was heard or sent: that turn already ended.
            if (ended != turn) return words
            if (words.isEmpty() && !voice.isBusy) finish() else finishWhenQuiet(voice)
            return words
        } catch (e: Throwable) {
            // Ended by a throw (a hook, the microphone service, the voice) or a cancel rather than a
            // return: the turn it began ends here, with its microphone, service and engine hold.
            if (ended == generation) abandon()
            throw e
        } finally {
            if (starting === attempt) starting = null
        }
    }

    /**
     * Asks Persi fixed words, as "What needs me" does, and reads the answer like any other.
     * Stop before the words go (the model still loading Persi on a cold start) cancels the
     * question: nothing is sent.
     */
    suspend fun ask(words: String) {
        // One turn at a time: a turn already running (a live conversation, a phrase being heard,
        // another question) ends fully first, its microphone, service and engine hold with it.
        if (isRunning || starting != null) stop()
        val attempt = Any()
        val job = currentCoroutineContext()[Job]
        val generation = ended
        starting = attempt
        asking = job
        try {
            val voice = controller()
            // A typed question holds the engine but opens no microphone, so no microphone service.
            begin(capture = false)
            waitForModel()
            if (starting !== attempt) return
            voice.ask(words) { starting === attempt }
            if (starting !== attempt) {
                // Stopped while Persi's chat opened: nothing was sent, and the chat goes again.
                if (!isRunning) voice.closeTurn()
                return
            }
            starting = null
            finishWhenQuiet(voice)
        } catch (e: Throwable) {
            // A throw or a cancel ends the question's turn here, as [talk] does.
            if (asking === job) asking = null
            if (ended == generation) abandon()
            throw e
        } finally {
            if (starting === attempt) starting = null
            if (asking === job) asking = null
        }
    }

    /** A turn whose start or phrase threw: it ends as Stop would end it, if it is still running. */
    private fun abandon() {
        if (isRunning || openingLive != null || liveTurn != null) stop()
    }

    /** Stops listening and speaking now. */
    fun stop() {
        starting = null
        // A question still waiting for Persi to load is cancelled with the turn.
        asking?.cancel()
        asking = null
        // A session still opening lets the microphone go now, so the audio can be given back.
        val opening = openingLive
        openingLive = null
        opening?.let { (turn, task) ->
            task.cancel()
            turn.stop()
            live?.release?.invoke()
        }
        // Ends the live session; its end lets the audio go.
        liveTurn?.stop()
        liveTurn = null
        controller?.interrupt()
        finish()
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
        starting = null
        task.cancel()
        turn.stop()
        live?.release?.invoke()
        mutableState.update { it.copy(live = null) }
        val voice = controller()
        settle?.cancel()
        settle = scope.launch {
            voice.announce(what)
            finish()
        }
    }

    /**
     * The app left the front (Home, Recents, the screen off). A typed question runs without the
     * microphone service, so nothing outside the app could stop its spoken answer: it stops here.
     * A turn that listens keeps going under its service, with Stop in the notification.
     */
    fun leftFront() {
        if (isRunning && !capturing) stop()
    }

    /**
     * A screen is about to open the microphone (dictation, a voice memo): a turn that listens, or
     * is starting to, ends first, so two microphone users never overlap. A typed question opens no
     * microphone and keeps going.
     */
    fun yieldMicrophone() {
        if ((isRunning && capturing) || (starting != null && asking == null) || openingLive != null || liveTurn != null) stop()
    }

    /** The model is going away (sample data on or off): stop, and let Persi's chat go. */
    fun end() {
        stop()
        controller?.end()
        controller = null
        link = null
    }

    private fun begin(capture: Boolean) {
        val was = isRunning
        settle?.cancel()
        mutableState.update { it.copy(isRunning = true) }
        if (!was) hooks.began()
        if (capture && !capturing) {
            capturing = true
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

    /** The turn ends once the reply is read, or Persi needs the phone. */
    private fun finishWhenQuiet(voice: PersiVoiceController) {
        settle?.cancel()
        settle = scope.launch {
            while (voice.isBusy || voice.phase == VoicePhase.Thinking || voice.phase == VoicePhase.Talking) delay(QUIET_POLL_MS)
            finish()
        }
    }

    /**
     * Ends the turn however it ends (Stop, an error, its reply read): the conversation it opened
     * closes with it, so no later reply is read aloud and no reply wait runs on.
     */
    private fun finish() {
        val waiting = settle
        settle = null
        if (isRunning) {
            val phase = controller?.phase ?: VoicePhase.Ready
            controller?.closeTurn()
            capturing = false
            ended += 1
            mutableState.update { it.copy(isRunning = false, phase = phase, live = null) }
            try {
                hooks.ended()
            } finally {
                waiting?.cancel()
            }
            return
        }
        waiting?.cancel()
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
        val attempt = starting ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        val channel = parts.channel(machine) ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unreachable)
        val audio = parts.audio() ?: return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        val transport = RelayLiveTransport(channel)
        val turn = LiveTurn(transport, audio, audio, now)
        // An answer in another voice is said so beside Talk, and cleared when the chosen one is back.
        transport.onVoice = { id -> if (liveTurn === turn) voiceChanged(id) }
        turn.captureEarly = true
        // The session can end once it opened but before this turn takes it over below: that end is
        // kept and acted on there, never dropped, so a dead session is not installed as running.
        var installed = false
        var endedBeforeInstall = false
        var earlyProblem: LiveUnavailable? = null
        turn.onEnd = { problem ->
            if (installed) {
                if (liveTurn === turn) liveEnded(problem)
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
        val task = scope.launch { opened.complete(runCatching { turn.start(request) { starting === attempt } }) }
        task.invokeOnCompletion { opened.complete(Result.failure(it ?: CancellationException("The live start ended."))) }
        openingLive = turn to task
        val info = try {
            opened.await().getOrThrow()
        } catch (e: Throwable) {
            if (openingLive?.first === turn) openingLive = null
            currentCoroutineContext().ensureActive()
            // Stop released this attempt: a newer turn may own the audio now.
            if (starting !== attempt) return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
            mutableState.update { it.copy(live = null) }
            // The audio goes back before built-in voice runs, and the notification stops saying Listening.
            parts.release()
            hooks.phase(VoicePhase.Ready, null)
            val reason = (e as? LiveUnavailableException)?.reason ?: LiveUnavailable.Unreachable
            return VoiceTurnStart.LiveOpen.Failed(reason)
        }
        if (openingLive?.first === turn) openingLive = null
        if (starting !== attempt) {
            turn.stop()
            parts.release()
            return VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported)
        }
        liveTurn = turn
        installed = true
        info.monthlySpentUsd?.let { spent -> info.monthlyCapUsd?.let { cap -> settings.spent(spent, cap) } }
        turn.onReplyStarted = {
            turnStart.replyStarted()
            showLive(turn)
        }
        turn.onInterrupt = { local ->
            // Silence follows a tap at once; for speech the time is from the first loud frame to
            // the flush (1886 AC-09).
            turnStart.interrupted(local, turn.lastInterruptDelayMs)
            showLive(turn)
        }
        if (endedBeforeInstall || !turn.isRunning) {
            // Ended between the open and here: the turn ends now as any live end does. The tap's
            // own coroutine sees it no longer owns the turn and shows nothing more.
            starting = null
            liveEnded(earlyProblem)
            return VoiceTurnStart.LiveOpen.Opened(info.voice)
        }
        mutableState.update { it.copy(live = LivePhase.Listening) }
        watchSpeaking(turn)
        return VoiceTurnStart.LiveOpen.Opened(info.voice)
    }

    /** The live panel follows the reply: it ends when the phone has played it all. */
    private fun watchSpeaking(turn: LiveTurn) {
        speakingWatch?.cancel()
        speakingWatch = scope.launch {
            while (liveTurn === turn) {
                showLive(turn)
                delay(SPEAKING_POLL_MS)
            }
        }
    }

    private fun showLive(turn: LiveTurn) {
        if (liveTurn !== turn) return
        val next = if (turn.isSpeaking) LivePhase.Speaking else LivePhase.Listening
        if (mutableState.value.live != next) mutableState.update { it.copy(live = next) }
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
            return finish()
        }
        val voice = controller()
        settle?.cancel()
        settle = scope.launch {
            voice.announce(notice)
            finish()
        }
    }

    companion object {
        const val LOAD_WAIT_MS = 10_000L
        const val QUIET_POLL_MS = 250L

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
