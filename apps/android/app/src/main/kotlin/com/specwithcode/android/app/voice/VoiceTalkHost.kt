package com.specwithcode.android.app.voice

import android.os.SystemClock
import android.util.Log
import com.specwithcode.android.app.AppSession
import com.specwithcode.sync.EngineHolds
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AudioClipPlayer
import com.specwithcode.sync.ComputerVoiceSpeaker
import com.specwithcode.sync.LiveVoiceSections
import com.specwithcode.sync.PersiVoiceController
import com.specwithcode.sync.PhonePreferences
import com.specwithcode.sync.VoiceAudioUse
import com.specwithcode.sync.VoiceListener
import com.specwithcode.sync.VoiceMachinePicker
import com.specwithcode.sync.VoicePhase
import com.specwithcode.sync.VoiceSettings
import com.specwithcode.sync.VoiceSpeaker
import com.specwithcode.sync.VoiceStatusAnswer
import com.specwithcode.sync.VoiceTalk
import com.specwithcode.sync.VoiceTalkState
import com.specwithcode.sync.VoiceTurnTraceStore
import com.specwithcode.sync.VoiceEngineChoice
import com.specwithcode.sync.VoiceSeats
import com.specwithcode.sync.UtteranceRecorder
import com.specwithcode.sync.ScribeVoiceListener
import com.specwithcode.sync.ReplyVoiceEditor
import com.specwithcode.sync.LiveAudioDevice
import com.specwithcode.sync.LivePhase
import com.specwithcode.sync.LiveRelayChannel
import com.specwithcode.sync.QuietLiveAudio
import com.specwithcode.sync.RpcLiveRelayChannel
import com.specwithcode.wire.LiveVoice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.launch

/** What the Talk controls show: the turn, Persi's voice menu and the microphone notice. */
data class TalkUi(
    /** Persi is on and set up, so Talk can reach him. */
    val available: Boolean = false,
    val isRunning: Boolean = false,
    val phase: VoicePhase = VoicePhase.Ready,
    /** The voice the last live talk used instead of the chosen one. */
    val substitute: String? = null,
    /** Persi's voice menu shows beside Talk (GPT-Live chosen, voices listed). */
    val showsVoiceMenu: Boolean = false,
    val voiceLabel: String = "Default",
    val voiceGroups: List<LiveVoiceSections.Group> = emptyList(),
    val chosenVoiceId: String? = null,
    /** Why Talk could not start, with a way to Settings. */
    val notice: String? = null,
    /** The Voice card in Settings. */
    val settings: VoiceCardUi = VoiceCardUi(),
    /** The GPT-Live turn running now, for the live panel; null for built-in or no turn. */
    val live: LivePhase? = null,
) {
    /** The Talk button's state description: the phase while a turn runs. */
    val phaseLabel: String get() = if (isRunning) phase.label else ""

    /** The waveform's bars light in turn while Persi listens, as the iPhone's `variableColor.iterative`. */
    val animatesWaveform: Boolean get() = isRunning && phase == VoicePhase.Listening
}

/** What the Voice card in Settings shows (1690 AC-08), in the iPhone's order. */
data class VoiceCardUi(
    val engine: VoiceEngineChoice = VoiceEngineChoice.BuiltIn,
    /** GPT-Live can be chosen: this phone runs it and the computer has it ready. */
    val engineChoosable: Boolean = false,
    /** Said under the engine while GPT-Live cannot run on this phone; null when it can. */
    val engineNote: String? = null,
    val voiceLabel: String = "Default",
    val voiceGroups: List<LiveVoiceSections.Group> = emptyList(),
    val chosenVoiceId: String? = null,
    val voiceChoosable: Boolean = false,
    val spend: String = VoiceSettings.NO_SPEND,
    /** The Scribe switch shows: this phone can hand the recognizer its own capture. */
    val scribeShown: Boolean = false,
    val scribe: Boolean = false,
    val scribeAvailable: Boolean = false,
    /** The computer whose reply voice the editor changes, and whether it is online. */
    val replyMachineId: String? = null,
    val replyMachineName: String = "",
    val replyMachineOnline: Boolean = false,
) {
    /** The Scribe switch's subtitle: what it sends, and what is missing on the computer. */
    val scribeSubtitle: String
        get() = listOfNotNull(VoiceSettings.SCRIBE_LINE, VoiceSettings.SCRIBE_MISSING_LINE.takeIf { !scribeAvailable }).joinToString("\n")

    companion object {
        const val GPT_LIVE_NOT_HERE = "GPT-Live is not available on this phone yet."
    }
}

/** The phone's parts a Talk turn uses; sample data swaps them for scripted ones. */
interface VoicePlatform {
    fun listener(): VoiceListener

    /** The listener for a phrase Scribe may hear too; [capture] keeps its audio when it says so. */
    fun listener(capture: ScribeCapture): VoiceListener = listener()

    /** This phone can give the recognizer its own capture (Android 13 and newer), so Scribe can hear it. */
    val capturesAudio: Boolean get() = false

    /** This phone can run a GPT-Live turn: it has [liveAudio]. */
    val supportsLive: Boolean get() = false

    /**
     * The echo-cancelled microphone and speaker for one GPT-Live turn; null where there is none.
     * [onStopped] says why the audio stopped by itself (the route went, the system restarted audio).
     */
    fun liveAudio(onStopped: (String) -> Unit): LiveAudioDevice? = null

    /** The phone's own voice, shared by every turn. */
    fun systemVoice(): VoiceSpeaker
    fun clipPlayer(): AudioClipPlayer
    fun audio(use: VoiceAudioUse)

    /** The microphone service and its notification, for a turn that opens the microphone; [ended] lets it go. */
    fun began()

    /**
     * Starts the microphone service as [began] does, and says at once why it may not start (no
     * microphone permission, the app not in front); null when it started or is starting. The
     * turn ends on a refusal before anything listens.
     */
    fun beginCapture(): com.specwithcode.sync.VoiceServiceLifecycle.Refusal? {
        began()
        return null
    }
    fun phase(phase: VoicePhase, spoken: String?)
    fun ended()
}

/**
 * Owns Talk for the app: one [VoiceTalk] per session, built over the session's model, with the
 * phone's recognizer and voice for real machines and scripted ones for sample data. The
 * microphone service keeps a turn going with the screen off; the Stop action and a new session
 * end it. Main thread only.
 */
class VoiceTalkHost(
    private val sessions: StateFlow<AppSession>,
    private val phonePreferences: PhonePreferences,
    private val scope: CoroutineScope,
    private val platform: () -> VoicePlatform,
    private val now: () -> Long = SystemClock::elapsedRealtime,
    /** Holds the engine up through each turn; null in tests that run no engine. */
    private val holds: EngineHolds? = null,
) {
    private var session: AppSession? = null
    private var talk: VoiceTalk? = null

    /**
     * A GPT-Live relay for sample data, read when a session starts; null (the default) keeps
     * sample turns built-in. Instrumented tests set it to drive the live panel without a computer.
     */
    var sampleLive: (() -> LiveRelayChannel)? = null
    private var picker: VoiceMachinePicker? = null
    private var devicePlatform: VoicePlatform? = null
    private val notice = MutableStateFlow<String?>(null)

    /** Bumped when a voice setting changes on this phone, so the menu reads it again. */
    private val settingsRevision = MutableStateFlow(0)
    private val talks = MutableStateFlow<VoiceTalk?>(null)
    private val mutableUi = MutableStateFlow(TalkUi())
    val ui: StateFlow<TalkUi> = mutableUi.asStateFlow()
    private var following: Job? = null

    fun start() {
        sessions.onEach { attach(it) }.launchIn(scope)
        @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
        following = talks.flatMapLatest { current ->
            val model = session?.model
            if (current == null || model == null) MutableStateFlow(TalkUi()) else {
                combine(model.state, current.state, notice, settingsRevision) { state, turn, notice, _ ->
                    val replyMachine = picker?.voiceEnvironment(VoiceSeats.of(state.aide))?.let { id -> state.machines.firstOrNull { it.id == id } }
                    ui(state.aideEnabled && state.aide != null, turn, current.settings, notice, scribeShown(), replyMachine)
                }
            }
        }.onEach { mutableUi.value = it }.launchIn(scope)
    }

    /** Stops for dictation that may hold the recognizer, registered by the screens that dictate. */
    private val dictationStops = mutableListOf<() -> Unit>()

    /**
     * A screen's dictation, stopped before any Talk turn starts from anywhere (the composer, the
     * sidebar, a shortcut), so the turn's recognizer is never busy. Returns the unregister.
     */
    fun stopsDictation(stop: () -> Unit): () -> Unit {
        dictationStops += stop
        return { dictationStops.remove(stop) }
    }

    private fun stopDictation() {
        dictationStops.toList().forEach { it() }
    }

    /**
     * Talk for the session on screen. A Talk link can ask in the moment between a session switch
     * and [sessions] telling this host, and the session before has another Persi, or none.
     */
    private fun currentTalk(): VoiceTalk? {
        attach(sessions.value)
        return talk
    }

    /**
     * One Talk turn, or the tap rules of the one running. Dictation and memos stop on every tap,
     * as on the iPhone: a tap during a built-in reply opens the recognizer for a new phrase too.
     */
    fun talk() {
        notice.value = null
        val current = currentTalk() ?: return
        stopDictation()
        scope.launch { current.talk() }
    }

    /**
     * A screen is about to open the microphone (composer or search dictation, a voice memo): a
     * Talk turn that listens ends first, so the two never overlap. A typed question keeps going.
     */
    fun microphoneWanted() {
        talk?.yieldMicrophone()
    }

    /** "What needs me": asks Persi without listening. */
    fun askWhatNeedsMe() {
        notice.value = null
        val current = currentTalk() ?: return
        stopDictation()
        scope.launch { current.ask(PersiVoiceController.WHAT_NEEDS_ME) }
    }

    /** "Ask a question": the typed words go to Persi as [AskQuestion.words] reads them; an empty question asks nothing. */
    fun askQuestion(typed: String): Boolean {
        val words = com.specwithcode.sync.AskQuestion.words(typed) ?: return false
        notice.value = null
        val current = currentTalk() ?: return false
        stopDictation()
        scope.launch { current.ask(words) }
        return true
    }

    fun stop() {
        talk?.stop()
    }

    /** "Stop reply" in the live panel: Persi's live reply stops and the session keeps listening. */
    fun interruptReply() {
        talk?.interruptReply()
    }

    /** The app left the front: a typed question, which has no notification with Stop, ends here. */
    fun leftFront() {
        talk?.leftFront()
    }

    /** The microphone was refused: Talk says so beside its button, with a way to Settings. */
    fun microphoneDenied() {
        notice.value = TalkMicrophone.DENIED
    }

    fun dismissNotice() {
        notice.value = null
    }

    /** Persi's voice, picked in the menu beside Talk. */
    fun chooseVoice(id: String) {
        talk?.settings?.liveVoiceId = id
        settingsRevision.value += 1
    }

    /** The engine, chosen on this phone. */
    fun chooseEngine(choice: com.specwithcode.sync.VoiceEngineChoice) {
        talk?.settings?.engine = choice
        settingsRevision.value += 1
    }

    /** "Transcribe with ElevenLabs" for built-in turns. Off by default. */
    fun setScribe(on: Boolean) {
        talk?.settings?.transcribeWithElevenLabs = on
        settingsRevision.value += 1
    }

    /**
     * Reads the voice computer's status again, as each visit to Settings does. With no computer
     * it reads as unavailable; an unreachable one keeps what it said last.
     */
    suspend fun refreshVoiceStatus() {
        val current = talk ?: return
        val model = session?.model ?: return
        val machine = picker?.voiceEnvironment(VoiceSeats.of(model.value.aide))
        current.settings.take(if (machine == null) VoiceStatusAnswer.Failed else model.engine.voiceStatus(machine))
        settingsRevision.value += 1
    }

    /** The reply voice editor for the voice computer, or null with none. */
    fun replyVoiceEditor(): ReplyVoiceEditor? {
        val model = session?.model ?: return null
        val machineId = picker?.voiceEnvironment(VoiceSeats.of(model.value.aide)) ?: return null
        val name = model.value.machines.firstOrNull { it.id == machineId }?.label ?: ""
        return ReplyVoiceEditor(
            machineName = name,
            load = { model.engine.loadReplyVoice(machineId) },
            save = { model.engine.saveReplyVoice(it, machineId) },
            voices = { (model.engine.voiceStatus(machineId) as? VoiceStatusAnswer.Answered)?.status?.voices.orEmpty() },
        )
    }

    /** The Scribe switch shows where a turn can capture its own audio; sample data needs none. */
    private fun scribeShown(): Boolean = session?.isSample == true || devicePlatform().capturesAudio

    /**
     * Whether Talk asks for the microphone first: sample data hears scripted words and needs none.
     * Read from the session on screen, as [currentTalk] is, because a Talk link asks this first.
     */
    val needsMicrophone: Boolean get() = !sessions.value.isSample

    private fun attach(next: AppSession) {
        if (next === session) return
        // Leaving sample data or real machines ends a turn and lets Persi's chat go.
        talk?.end()
        session = next
        val preferences = if (next.isSample) next.samplePreferences else phonePreferences
        val model = next.model
        lateinit var created: VoiceTalk
        val live = liveParts(next, model) { created }
        // Without live parts (sample data, a phone without live audio) a ready computer never
        // chooses GPT-Live for this phone.
        val settings = VoiceSettings(preferences, liveSupported = live != null)
        val picker = VoiceMachinePicker(preferences, scope, now) { (model.engine.voiceStatus(it) as? VoiceStatusAnswer.Answered)?.status }
        this.picker = picker
        created = VoiceTalk(
            model = model,
            scope = scope,
            settings = settings,
            picker = picker,
            makeController = { link -> controller(next, model, link, created) },
            now = now,
            traces = VoiceTurnTraceStore(preferences),
            live = live,
        )
        // The engine stays connected for the whole turn, with the screen off or the app behind
        // another: leaving the front closes the sockets only once the turn ends.
        // The microphone service starts only for a turn that opens the microphone; a typed
        // question keeps the engine hold (added below) without it.
        val turnHooks = VoiceTalk.Hooks(
            capture = {
                if (!next.isSample) {
                    devicePlatform().beginCapture()?.let { refusal ->
                        if (refusal == com.specwithcode.sync.VoiceServiceLifecycle.Refusal.NoMicrophone) microphoneDenied()
                        throw VoiceTalk.CaptureRefused()
                    }
                }
            },
            phase = { phase, spoken -> if (!next.isSample) devicePlatform().phase(phase, spoken) },
            ended = {
                if (!next.isSample) devicePlatform().ended()
                // One line per turn: the path only, never the words.
                runCatching { Log.i(TAG, "turn path: ${created.lastPath}") }
            },
        )
        created.hooks = holds?.holdingVoice(turnHooks) ?: turnHooks
        talk = created
        talks.value = created
    }

    /**
     * The GPT-Live parts for a session (1690 D-08): on real machines the voice machine's relay
     * and this phone's call-path audio; on sample data the test relay with a silent speaker, or
     * none. The session's locale is the phone's language as a BCP 47 tag.
     */
    private fun liveParts(session: AppSession, model: AppModel, talk: () -> VoiceTalk): VoiceTalk.LiveParts? {
        val locale = { java.util.Locale.getDefault().toLanguageTag() }
        if (session.isSample) {
            val relay = sampleLive ?: return null
            return VoiceTalk.LiveParts(channel = { relay() }, audio = { QuietLiveAudio(scope) }, locale = locale)
        }
        val device = devicePlatform()
        if (!device.supportsLive) return null
        return VoiceTalk.LiveParts(
            channel = { machine -> model.engine.voiceRpc(machine)?.let { RpcLiveRelayChannel(it, scope, now = now) } },
            audio = { device.liveAudio { what -> talk().liveAudioStopped(what) } },
            locale = locale,
            // The built-in turn's focus goes too, in case it was held.
            release = { device.audio(VoiceAudioUse.Idle) },
        )
    }

    private fun controller(session: AppSession, model: AppModel, link: com.specwithcode.sync.EnginePersiLink, talk: VoiceTalk): PersiVoiceController {
        if (session.isSample) {
            return PersiVoiceController(link, ScriptedVoiceListener(PersiVoiceController.FIXTURE_WORDS), QuietVoiceSpeaker(scope), scope, audio = {}, hints = link::hints)
        }
        val device = devicePlatform()
        // The computer's own voice for the reply, from the seat that received the question; the
        // phone's voice when it has none, or within 6 s it gave none.
        val speaker = ComputerVoiceSpeaker(scope, device.clipPlayer(), makeFallback = { device.systemVoice() }) { text ->
            talk.replyEnvironmentId?.let { model.engine.synthesizeReply(text, it) }
        }
        // With "Transcribe with ElevenLabs" on, the phrase also goes once to the voice computer's
        // Scribe, whose words win if they come back within 2 s.
        val recorder = UtteranceRecorder()
        val capturing = { talk.settings.transcribeWithElevenLabs && device.capturesAudio }
        val listener = ScribeVoiceListener(
            inner = device.listener(ScribeCapture(recorder, capturing)),
            recorder = recorder,
            scope = scope,
            capture = capturing,
            ready = { talk.settings.scribeReady },
        ) { request ->
            picker?.voiceEnvironment(VoiceSeats.of(model.value.aide))?.let { model.engine.transcribe(request, it) }
        }
        return PersiVoiceController(link, listener, speaker, scope, audio = device::audio, hints = link::hints)
    }

    private fun devicePlatform(): VoicePlatform = devicePlatform ?: platform().also { devicePlatform = it }

    companion object {
        private const val TAG = "PersiTalk"

        fun ui(
            available: Boolean,
            turn: VoiceTalkState,
            settings: VoiceSettings,
            notice: String?,
            scribeShown: Boolean = false,
            replyMachine: com.specwithcode.sync.MachineSummary? = null,
        ): TalkUi = TalkUi(
            available = available,
            isRunning = turn.isRunning,
            phase = turn.phase,
            substitute = turn.substitute,
            showsVoiceMenu = LiveVoiceSections.showsMenu(settings),
            voiceLabel = settings.liveVoiceLabel,
            voiceGroups = LiveVoiceSections.of(settings.voices),
            chosenVoiceId = settings.liveVoiceId ?: LiveVoice.DEFAULT_ID.takeIf { id -> settings.voices.any { it.id == id } },
            notice = notice,
            settings = card(settings, scribeShown, replyMachine),
            live = turn.live.takeIf { turn.isRunning },
        )

        /** The Voice card: GPT-Live rows stay off while this phone cannot run it. */
        fun card(settings: VoiceSettings, scribeShown: Boolean, replyMachine: com.specwithcode.sync.MachineSummary?): VoiceCardUi {
            val live = settings.liveSupported && settings.gptLiveReady
            return VoiceCardUi(
                engine = settings.engine,
                engineChoosable = live,
                engineNote = VoiceCardUi.GPT_LIVE_NOT_HERE.takeIf { !settings.liveSupported },
                voiceLabel = settings.liveVoiceLabel,
                voiceGroups = LiveVoiceSections.of(settings.voices),
                chosenVoiceId = settings.liveVoiceId ?: LiveVoice.DEFAULT_ID.takeIf { id -> settings.voices.any { it.id == id } },
                voiceChoosable = live && settings.voices.isNotEmpty(),
                spend = settings.spend?.label ?: VoiceSettings.NO_SPEND,
                scribeShown = scribeShown,
                scribe = settings.transcribeWithElevenLabs,
                scribeAvailable = settings.scribeAvailable,
                replyMachineId = replyMachine?.id,
                replyMachineName = replyMachine?.label ?: "",
                replyMachineOnline = replyMachine?.status?.isOnline == true,
            )
        }
    }
}

/** The microphone request before a Talk turn, and its refusal. */
object TalkMicrophone {
    const val DENIED = "Allow the microphone for Persi in Settings to talk to Persi."
    const val OPEN_SETTINGS = "Open settings"

    /** Talk asks for the microphone first only on real machines without it. */
    fun asksFirst(needsMicrophone: Boolean, granted: Boolean): Boolean = needsMicrophone && !granted

    /**
     * What a Talk tap asks Android for before the turn starts. The microphone as [asksFirst] says.
     * On Android 13 and later ([notificationsAreAsked]) the Talk notification with Stop shows only
     * with the notification permission, so a real turn asks for it once too, whether or not this
     * build has push; never on sample data.
     */
    fun permissions(
        needsMicrophone: Boolean,
        microphoneGranted: Boolean,
        notificationsAreAsked: Boolean,
        notificationsGranted: Boolean,
        notificationsAskedBefore: Boolean,
    ): List<String> = buildList {
        if (asksFirst(needsMicrophone, microphoneGranted)) add(android.Manifest.permission.RECORD_AUDIO)
        if (needsMicrophone && notificationsAreAsked && !notificationsGranted && !notificationsAskedBefore) {
            add(android.Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
