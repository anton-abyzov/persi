package com.specwithcode.sync

import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveVoice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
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

/** A GPT-Live turn as the tap rules see it. GPT-Live itself is not on Android yet. */
interface LiveTalkTurn {
    /** Persi's live reply is playing. */
    val isSpeaking: Boolean

    /** Stops the reply and keeps the session listening. */
    fun interrupt()

    /** Ends the live session. */
    fun stop()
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
)

/**
 * One controller per model. Call it from one thread (the main thread in the app). [makeController]
 * builds the turn's controller over the link to Persi's seat chosen on this phone, with the
 * phone's recognizer and voice; [liveSupported] is false until GPT-Live is ported, so an engine
 * never chosen stays built-in without a word.
 */
class VoiceTalk(
    private val model: AppModel,
    private val scope: CoroutineScope,
    val settings: VoiceSettings,
    private val picker: VoiceMachinePicker,
    private val makeController: (EnginePersiLink) -> PersiVoiceController,
    now: () -> Long,
    private val liveSupported: Boolean = false,
    runLive: suspend (String) -> VoiceTurnStart.LiveOpen = { VoiceTurnStart.LiveOpen.Failed(LiveUnavailable.Unsupported) },
    traces: VoiceTurnTraceStore? = null,
) {
    /** What the app does around a turn: start the microphone service and its notification, then let both go. */
    class Hooks(
        val began: () -> Unit = {},
        val phase: (VoicePhase, String?) -> Unit = { _, _ -> },
        val ended: () -> Unit = {},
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
        runLive = runLive,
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
        starting = attempt
        try {
            val voice = controller()
            begin()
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
            val words = voice.talk()
            if (words.isEmpty() && !voice.isBusy) finish() else finishWhenQuiet(voice)
            return words
        } finally {
            if (starting === attempt) starting = null
        }
    }

    /** Asks Persi fixed words, as "What needs me" does, and reads the answer like any other. */
    suspend fun ask(words: String) {
        val voice = controller()
        begin()
        waitForModel()
        voice.ask(words)
        finishWhenQuiet(voice)
    }

    /** Stops listening and speaking now. */
    fun stop() {
        starting = null
        liveTurn?.stop()
        liveTurn = null
        controller?.interrupt()
        finish()
    }

    /** The model is going away (sample data on or off): stop, and let Persi's chat go. */
    fun end() {
        stop()
        controller?.end()
        controller = null
        link = null
    }

    private fun begin() {
        val was = isRunning
        settle?.cancel()
        mutableState.update { it.copy(isRunning = true) }
        if (!was) hooks.began()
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

    private fun finish() {
        val waiting = settle
        settle = null
        if (isRunning) {
            mutableState.update { it.copy(isRunning = false, phase = controller?.phase ?: VoicePhase.Ready) }
            hooks.ended()
        }
        waiting?.cancel()
    }

    companion object {
        const val LOAD_WAIT_MS = 10_000L
        const val QUIET_POLL_MS = 250L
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
