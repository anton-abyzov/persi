package com.specwithcode.sync

import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.VoiceSpend
import com.specwithcode.wire.VoiceStatus

/** Which engine runs a voice turn. */
enum class VoiceEngineChoice(val rawValue: String, val label: String) {
    /** The phone's own speech; free. */
    BuiltIn("builtIn", "Built-in"),

    /** OpenAI GPT-Live through the computer's voice bridge, on the owner's key. */
    GptLive("gptLive", "GPT-Live"),
    ;

    companion object {
        fun fromRaw(raw: String?): VoiceEngineChoice? = entries.firstOrNull { it.rawValue == raw }
    }
}

/** What asking a computer for its voice status gave. Port of the iOS `VoiceStatusAnswer`. */
sealed interface VoiceStatusAnswer {
    /** The computer's own status. */
    data class Answered(val status: VoiceStatus) : VoiceStatusAnswer

    /** The call failed (no such call, refused, unreadable): it reads as unavailable. */
    data object Failed : VoiceStatusAnswer

    /** The computer could not be reached. */
    data object None : VoiceStatusAnswer
}

/**
 * The phone's voice settings (1690 AC-08), kept in [PhonePreferences] under the iPhone's keys.
 * Port of the iOS `VoiceSettings`, without Talk while locked: Android has no lock-screen entry, so
 * a turn started unlocked keeps the full session.
 */
class VoiceSettings(
    private val preferences: PhonePreferences,
    /**
     * This phone can run GPT-Live (it has the live audio parts). False on sample data and where
     * the app has no live audio: a ready computer then never chooses it for an engine nobody
     * chose, so turns stay built-in without a notice.
     */
    val liveSupported: Boolean = true,
) {
    /** What the computer last reported. Not saved: read again on each visit. */
    var status: VoiceStatus = VoiceStatus.Unavailable
        private set

    val gptLiveReady: Boolean get() = status.gptLiveReady
    val spend: VoiceSpend? get() = status.spend

    /** The voices the computer offers for live sessions (1705), GPT-Live's first. */
    val voices: List<LiveVoice> get() = status.voices ?: emptyList()

    /** The chosen voice as the computer listed it; null while it is not listed. */
    val liveVoice: LiveVoice? get() {
        val id = liveVoiceId ?: LiveVoice.DEFAULT_ID
        return voices.firstOrNull { it.id == id }
    }

    /** "Marin", or "Default" before the computer has listed its voices. */
    val liveVoiceLabel: String get() = liveVoice?.name ?: "Default"

    /** The computer said it can transcribe with ElevenLabs (1886). */
    val scribeAvailable: Boolean get() = status.transcribeAvailable == true

    /** A built-in turn sends its words through Scribe: the switch is on and the computer can. */
    val scribeReady: Boolean get() = transcribeWithElevenLabs && scribeAvailable

    /** The engine a turn runs on: GPT-Live only while the computer has it ready. */
    val effectiveEngine: VoiceEngineChoice get() = if (engine == VoiceEngineChoice.GptLive && gptLiveReady) VoiceEngineChoice.GptLive else VoiceEngineChoice.BuiltIn

    /**
     * False until an engine was saved, by the person or by the first ready answer: an unset engine
     * means "GPT-Live when the computer has it".
     */
    var engineChosen: Boolean = VoiceEngineChoice.fromRaw(preferences.string(ENGINE_KEY)) != null
        private set

    var engine: VoiceEngineChoice = VoiceEngineChoice.fromRaw(preferences.string(ENGINE_KEY)) ?: VoiceEngineChoice.BuiltIn
        set(value) {
            field = value
            engineChosen = true
            preferences.setString(ENGINE_KEY, value.rawValue)
        }

    /** The live voice for Persi from this phone (1705); null is the computer's default. */
    var liveVoiceId: String? = preferences.string(LIVE_VOICE_KEY)
        set(value) {
            field = value
            preferences.setString(LIVE_VOICE_KEY, value)
        }

    /** "Transcribe with ElevenLabs" for built-in turns (1886). Off by default: each utterance is billed. */
    var transcribeWithElevenLabs: Boolean = preferences.string(SCRIBE_KEY) == "true"
        set(value) {
            field = value
            preferences.setString(SCRIBE_KEY, value.toString())
        }

    /** Takes the computer's status. Never chosen: GPT-Live once the computer has it ready (1886 AC-01). */
    fun apply(status: VoiceStatus) {
        this.status = status
        if (!engineChosen && liveSupported && status.gptLiveReady) engine = VoiceEngineChoice.GptLive
    }

    /** A live session said what this month's GPT-Live cost so far, as the Voice card shows it. */
    fun spent(usedUsd: Double, capUsd: Double) {
        status = status.copy(monthlySpentUsd = usedUsd, monthlyCapUsd = capUsd)
    }

    /** Takes one answer to a status read: a failed call reads as unavailable; offline keeps everything. */
    fun take(answer: VoiceStatusAnswer) {
        when (answer) {
            is VoiceStatusAnswer.Answered -> apply(answer.status)
            VoiceStatusAnswer.Failed -> apply(VoiceStatus.Unavailable)
            VoiceStatusAnswer.None -> Unit
        }
    }

    companion object {
        const val ENGINE_KEY = "swc.voice.engine"
        const val LIVE_VOICE_KEY = "swc.voice.liveVoice"
        const val SCRIBE_KEY = "swc.voice.scribe"

        const val CONSENT_LINE = "GPT-Live sends what you say to OpenAI, on your own OpenAI key saved on your computer. " +
            "Built-in keeps speech on this phone when your language allows."
        const val NO_SPEND = "Shown once your computer counts it"
        const val SCRIBE_LINE = "Built-in sends what you say to ElevenLabs once you stop talking, on the ElevenLabs account saved on your computer."
        const val SCRIBE_MISSING_LINE = "Add an ElevenLabs key in Persi's voice settings on your computer to use it."
    }
}

/** Which engine a turn runs on, and what is said first when GPT-Live cannot run it. */
data class ResolvedVoiceEngine(val engine: VoiceEngineChoice, val notice: String? = null)

/** The spoken fallback notices. Port of the iOS `VoiceEngineResolver`, saying "this phone". */
object VoiceEngineResolver {
    fun notice(reason: com.specwithcode.wire.LiveUnavailable): String = when (reason) {
        com.specwithcode.wire.LiveUnavailable.PhoneUnreachable -> "Your phone didn't answer. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.PhoneIncompatible -> "Update Persi on this phone. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.NotSetUp -> "GPT-Live is not set up on your computer. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.Unreachable -> "Your computer is not reachable for GPT-Live. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.SpendLimit -> "You reached this month's GPT-Live limit. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.SessionLimit -> "This GPT-Live session reached its time limit. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.Unsupported -> "GPT-Live is not available on this phone yet. Using built-in voice."
        com.specwithcode.wire.LiveUnavailable.LockedOff -> LOCKED_OFF
        com.specwithcode.wire.LiveUnavailable.NeedsUnlock -> UNLOCK
        com.specwithcode.wire.LiveUnavailable.LockedDisabled -> UNLOCK
        com.specwithcode.wire.LiveUnavailable.PhoneSuspended -> "This phone paused live voice in the background. Using built-in voice."
    }

    /**
     * Said in the built-in voice when the computer ends a live session early: it closes GPT-Live
     * at a limit without speaking, so the phone does. Others end silently.
     */
    fun endNotice(reason: com.specwithcode.wire.LiveUnavailable): String? = when (reason) {
        com.specwithcode.wire.LiveUnavailable.SpendLimit -> "You reached this month's GPT-Live limit."
        com.specwithcode.wire.LiveUnavailable.SessionLimit -> "This GPT-Live session reached its time limit."
        com.specwithcode.wire.LiveUnavailable.Unreachable -> "Lost the connection to your computer."
        com.specwithcode.wire.LiveUnavailable.LockedOff -> LOCKED_OFF
        com.specwithcode.wire.LiveUnavailable.NeedsUnlock, com.specwithcode.wire.LiveUnavailable.LockedDisabled -> UNLOCK
        else -> null
    }

    /** [liveProblem] is why the last attempt to open GPT-Live failed, if it did. */
    fun resolve(chosen: VoiceEngineChoice, liveProblem: com.specwithcode.wire.LiveUnavailable?): ResolvedVoiceEngine = when {
        chosen != VoiceEngineChoice.GptLive -> ResolvedVoiceEngine(VoiceEngineChoice.BuiltIn)
        liveProblem != null -> ResolvedVoiceEngine(VoiceEngineChoice.BuiltIn, notice(liveProblem))
        else -> ResolvedVoiceEngine(VoiceEngineChoice.GptLive)
    }

    // Locked-phone voice is iPhone only; the computer can still end a session this way.
    private const val LOCKED_OFF = "Locked-phone voice is turned off on this machine. Unlock your phone to talk to Persi."
    private const val UNLOCK = "Unlock your phone to talk to Persi."
}
