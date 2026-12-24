package com.specwithcode.android.app.voice

import android.os.SystemClock
import android.util.Log
import com.specwithcode.android.app.AppSession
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
) {
    /** The Talk button's state description: the phase while a turn runs. */
    val phaseLabel: String get() = if (isRunning) phase.label else ""
}

/** The phone's parts a Talk turn uses; sample data swaps them for scripted ones. */
interface VoicePlatform {
    fun listener(): VoiceListener

    /** The phone's own voice, shared by every turn. */
    fun systemVoice(): VoiceSpeaker
    fun clipPlayer(): AudioClipPlayer
    fun audio(use: VoiceAudioUse)

    /** The microphone service and its notification, around each turn. */
    fun began()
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
) {
    private var session: AppSession? = null
    private var talk: VoiceTalk? = null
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
                    ui(state.aideEnabled && state.aide != null, turn, current.settings, notice)
                }
            }
        }.onEach { mutableUi.value = it }.launchIn(scope)
    }

    /** One Talk turn, or the tap rules of the one running. */
    fun talk() {
        notice.value = null
        val current = talk ?: return
        scope.launch { current.talk() }
    }

    /** "What needs me": asks Persi without listening. */
    fun askWhatNeedsMe() {
        notice.value = null
        val current = talk ?: return
        scope.launch { current.ask(PersiVoiceController.WHAT_NEEDS_ME) }
    }

    fun stop() {
        talk?.stop()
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

    /** Whether Talk asks for the microphone first: sample data hears scripted words and needs none. */
    val needsMicrophone: Boolean get() = session?.isSample != true

    private fun attach(next: AppSession) {
        if (next === session) return
        // Leaving sample data or real machines ends a turn and lets Persi's chat go.
        talk?.end()
        session = next
        val preferences = if (next.isSample) next.samplePreferences else phonePreferences
        val model = next.model
        val settings = VoiceSettings(preferences)
        val picker = VoiceMachinePicker(preferences, scope, now) { (model.engine.voiceStatus(it) as? VoiceStatusAnswer.Answered)?.status }
        lateinit var created: VoiceTalk
        created = VoiceTalk(
            model = model,
            scope = scope,
            settings = settings,
            picker = picker,
            makeController = { link -> controller(next, model, link, created) },
            now = now,
            traces = VoiceTurnTraceStore(preferences),
        )
        created.hooks = VoiceTalk.Hooks(
            began = { if (!next.isSample) devicePlatform().began() },
            phase = { phase, spoken -> if (!next.isSample) devicePlatform().phase(phase, spoken) },
            ended = {
                if (!next.isSample) devicePlatform().ended()
                // One line per turn: the path only, never the words.
                runCatching { Log.i(TAG, "turn path: ${created.lastPath}") }
            },
        )
        talk = created
        talks.value = created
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
        return PersiVoiceController(link, device.listener(), speaker, scope, audio = device::audio, hints = link::hints)
    }

    private fun devicePlatform(): VoicePlatform = devicePlatform ?: platform().also { devicePlatform = it }

    companion object {
        private const val TAG = "PersiTalk"

        fun ui(available: Boolean, turn: VoiceTalkState, settings: VoiceSettings, notice: String?): TalkUi = TalkUi(
            available = available,
            isRunning = turn.isRunning,
            phase = turn.phase,
            substitute = turn.substitute,
            showsVoiceMenu = LiveVoiceSections.showsMenu(settings),
            voiceLabel = settings.liveVoiceLabel,
            voiceGroups = LiveVoiceSections.of(settings.voices),
            chosenVoiceId = settings.liveVoiceId ?: LiveVoice.DEFAULT_ID.takeIf { id -> settings.voices.any { it.id == id } },
            notice = notice,
        )
    }
}

/** The microphone request before a Talk turn, and its refusal. */
object TalkMicrophone {
    const val DENIED = "Allow the microphone for Persi in Settings to talk to Persi."
    const val OPEN_SETTINGS = "Open settings"

    /** Talk asks for the microphone first only on real machines without it. */
    fun asksFirst(needsMicrophone: Boolean, granted: Boolean): Boolean = needsMicrophone && !granted
}
