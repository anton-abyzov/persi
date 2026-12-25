package com.specwithcode.sync

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale
import java.util.UUID

// The built-in voice turn with Persi, apart from the platform (1690). The app hands in a
// listener (SpeechRecognizer), a speaker (TextToSpeech or the computer's voice) and an audio
// callback (audio focus and the microphone foreground service); everything else is here.

/** Hears one phrase. Port of the iOS `VoiceListening`. */
interface VoiceListener {
    /**
     * The words of one phrase, empty for silence or a cancel. [locale] is a BCP 47 tag such as
     * `en-US`; [hints] are words the recognizer should know (at most [HeardText.MAX_HINTS]).
     * Throws [VoiceListenException] when listening cannot start.
     */
    suspend fun listen(locale: String, hints: List<String>): String

    /** Stops listening; a pending [listen] returns nothing, so nothing is sent. */
    fun cancel()
}

/** Why listening could not start, in words for the person. */
class VoiceListenException(val reason: Reason) : Exception(reason.message) {
    enum class Reason(val message: String) {
        NotAllowed("Allow the microphone and speech recognition for Persi in Settings."),
        Unavailable("Speech recognition is not available right now."),

        /** A voice memo still holds the microphone after the wait for it to let go: no recognizer opens over it. */
        MicrophoneBusy("The microphone on this phone is still busy. Try again in a moment."),
    }
}

/** When a phrase ends, for a listener that keeps its own timers (Android's silence extras are unreliable). */
object VoiceListenTiming {
    /** The phrase ends this long after the last new words. */
    const val SILENCE_MS = 1_500L

    /** Before the first word the listener waits this long, so a slow start is not taken for silence. */
    const val FIRST_WORDS_MS = 6_000L

    /** A phrase never runs longer. */
    const val LIMIT_MS = 30_000L

    /** How long to wait for the next words, given what was heard so far. */
    fun quietWait(heard: String): Long = if (heard.isBlank()) FIRST_WORDS_MS else SILENCE_MS
}

/** Reads text aloud. Port of the iOS `VoiceSpeaking`. */
interface VoiceSpeaker {
    /** The text was read to its end. */
    var onFinish: (() -> Unit)?

    /** Reading was cut short. */
    var onStop: (() -> Unit)?
    fun speak(text: String)
    fun stop()
}

/** What the audio session is doing for a turn. Port of the iOS `VoiceAudioUse`. */
enum class VoiceAudioUse {
    /** No turn: give audio focus back and stop the microphone service. */
    Idle,

    /** The microphone is open. */
    Listening,

    /** Waiting for Persi: the turn keeps its audio focus and service. */
    Waiting,

    /** A reply or notice is being read. */
    Speaking,
}

/** The answer to a send. Port of the iOS `WatchReply` as a voice turn reads it. */
data class VoiceReply(val ok: Boolean, val message: String? = null, val conversation: VoiceConversation? = null) {
    companion object {
        fun refused(message: String): VoiceReply = VoiceReply(ok = false, message = message)
    }
}

/** How a voice turn reaches Persi: say words under an id, and follow Persi's chat. */
interface PersiVoiceLink {
    /** Called with each new picture of Persi's chat. */
    var onConversation: ((VoiceConversation) -> Unit)?

    /** Opens Persi's chat; null when Persi is off or not on this phone. */
    suspend fun open(): VoiceConversation?

    /** Sends the words once under [utterance], also when said again after a lost answer. */
    suspend fun say(words: String, utterance: String): VoiceReply
    fun close()
}

/**
 * One voice conversation with Persi: listen, send under an id, read the reply aloud once. Holds
 * no view and no audio hardware of its own. Port of the iOS `PercyVoiceController`. Call it from
 * one thread (the main thread in the app); [scope] runs the reply timeout and [announce].
 */
class PersiVoiceController(
    private val link: PersiVoiceLink,
    private val listener: VoiceListener,
    private val speaker: VoiceSpeaker,
    private val scope: CoroutineScope,
    private val audio: (VoiceAudioUse) -> Unit,
    private val hints: () -> List<String> = { HeardText.hints },
    private val makeId: () -> String = { UUID.randomUUID().toString().lowercase() },
) {
    val state = VoiceSessionState()
    val phase: VoicePhase get() = state.phase

    private val phases = MutableStateFlow(VoicePhase.Ready)

    /** The phase, for the notification and the Talk button. */
    val phaseFlow: StateFlow<VoicePhase> = phases.asStateFlow()

    /** What the person said in this turn, after product-word fixes. */
    var lastHeard: String? = null
        private set

    /** What was last read aloud, for the notification and tests. */
    var lastSpoken: String? = null
        private set

    private val uses = MutableStateFlow(VoiceAudioUse.Idle)

    /** The audio use now in force: [VoiceAudioUse.Idle] whenever no turn is running. */
    val audioUse: VoiceAudioUse get() = uses.value
    val audioUseFlow: StateFlow<VoiceAudioUse> = uses.asStateFlow()

    /** The recognizer's language, a BCP 47 tag. */
    var locale: String = Locale.getDefault().toLanguageTag()

    /** Called after every phase change, with what was last read aloud. */
    var onPhase: ((VoicePhase) -> Unit)? = null

    /** How long the controller waits for a reply before it says so. */
    var replyTimeoutMillis: Long = REPLY_TIMEOUT_MS

    private var opened = false
    private var waiting: Job? = null
    private var announcedRequest: String? = null

    /**
     * Bumped when a turn closes ([closeTurn], [end]). A step that was suspended across the close
     * (opening the chat, listening, sending) sees another number and does nothing more: no words
     * go, no reply wait starts.
     */
    private var turn = 0L

    /**
     * This turn sent its words. Only then is a reply read aloud: a reply that comes while the
     * next turn still listens belongs to the turn before (1886, review R5).
     */
    private var asked = false

    /** The person's latest message in the chat just before this turn's words went. */
    private var askedAfter: String? = null

    init {
        // Only while Persi's chat is open for a turn: after [closeTurn] or [end] no later reply is read aloud.
        link.onConversation = { if (opened) receive(it) }
        speaker.onFinish = { spokenToTheEnd() }
        speaker.onStop = { spokenToTheEnd() }
    }

    /** A turn is running: listening, waiting for Persi or reading his reply. */
    val isBusy: Boolean get() = audioUse != VoiceAudioUse.Idle || state.awaitingRun

    /**
     * One turn: open Persi's chat, hear a phrase, send it. The reply is read aloud when it comes.
     * Returns the words heard, empty when none. [current] is the owner check of the turn that
     * called: asked after each wait, false sends, says and listens no more.
     */
    suspend fun talk(current: () -> Boolean = { true }): String {
        val mine = turn
        if (!openPersi(mine, current)) return ""
        if (closedSince(mine) || !current()) return ""
        run(state.startListening())
        use(VoiceAudioUse.Listening)
        changed()
        val raw = try {
            listener.listen(locale, hints())
        } catch (e: VoiceListenException) {
            if (closedSince(mine) || !current()) return ""
            state.stopListening()
            changed()
            say(e.message ?: VoiceListenException.Reason.Unavailable.message)
            return ""
        }
        // Stopped while the phrase was heard: words the recognizer already had are not sent.
        if (closedSince(mine) || !current()) return ""
        val words = HeardText.corrected(raw, hints())
        if (words.isEmpty()) {
            state.stopListening()
            use(VoiceAudioUse.Idle)
            changed()
            return ""
        }
        lastHeard = words
        run(state.heard(words))
        send(words, mine, current)
        return words
    }

    /**
     * Sends words that were not heard here, such as a fixed question, and reads the reply like any
     * other. [current] is asked once Persi's chat is open, just before the words go: false (the
     * turn was stopped meanwhile) sends nothing.
     */
    suspend fun ask(words: String, current: () -> Boolean = { true }) {
        val mine = turn
        if (!openPersi(mine, current)) return
        if (closedSince(mine) || !current()) return
        send(words, mine, current)
    }

    /**
     * The turn that started as [mine] was closed meanwhile. A chat its open brought back after
     * the close is let go again.
     */
    private fun closedSince(mine: Long): Boolean {
        if (turn == mine) return false
        if (opened) {
            link.close()
            opened = false
        }
        return true
    }

    private suspend fun openPersi(mine: Long, current: () -> Boolean): Boolean {
        if (opened) return true
        val chat = link.open()
        if (chat == null) {
            if (turn == mine && current()) say(NO_PERSI_LINE)
            return false
        }
        opened = true
        state.apply(chat, speaks = false)
        return true
    }

    private suspend fun send(words: String, mine: Long, current: () -> Boolean) {
        if (turn != mine || !current()) return
        askedAfter = state.conversation?.latestUserId
        asked = true
        run(state.willSend(words))
        use(VoiceAudioUse.Waiting)
        changed()
        val reply = link.say(words, makeId())
        // Stopped while the words went out: the turn is over, so no reply wait and no refusal is read.
        if (turn != mine || !current()) return
        reply.conversation?.let { receive(it) }
        if (!reply.ok) {
            val message = reply.message ?: SEND_FAILED_LINE
            state.failed(message)
            changed()
            say(message)
        } else {
            waitForReply()
        }
    }

    /** Says a short notice before a turn, such as a fallback to built-in voice, and returns once it was read. */
    suspend fun announce(text: String) {
        say(text)
        uses.first { it != VoiceAudioUse.Speaking }
    }

    /** The person spoke over the reply, or tapped Stop. */
    fun interrupt() {
        listener.cancel()
        val speaking = audioUse == VoiceAudioUse.Speaking
        val effect = state.interrupt()
        run(effect)
        // A line said here ("needs you", a refusal, no answer yet) is no reply the state reads,
        // so it is stopped here too.
        if (speaking && effect == null) speaker.stop()
        if (state.isListening) state.stopListening()
        use(VoiceAudioUse.Idle)
        changed()
    }

    /**
     * The turn is over: Persi's chat closes and the reply wait stops, so a reply that comes later
     * is never read aloud. The next turn opens the chat again, and what came meanwhile is passed
     * over as already there.
     */
    fun closeTurn() {
        turn += 1
        asked = false
        askedAfter = null
        state.closed()
        phases.value = state.phase
        waiting?.cancel()
        waiting = null
        if (opened) link.close()
        opened = false
    }

    /** Ends the conversation: nothing more is read, the audio is let go. */
    fun end() {
        turn += 1
        asked = false
        askedAfter = null
        state.closed()
        phases.value = state.phase
        waiting?.cancel()
        waiting = null
        listener.cancel()
        speaker.stop()
        link.close()
        opened = false
        use(VoiceAudioUse.Idle)
    }

    /**
     * Whether [chat]'s latest reply answers this turn's own words: the person's latest message is
     * a newer one than when they went, and the reply comes after it. A picture that does not
     * follow the person's messages (a test link) cannot tell, and counts.
     */
    private fun answersThisTurn(chat: VoiceConversation): Boolean =
        !chat.tracksMessages || (chat.answersOwn ?: (chat.latestUserId != askedAfter && chat.replyAnswersLatest))

    /** A new picture of Persi's chat. */
    fun receive(chat: VoiceConversation) {
        val ours = asked && answersThisTurn(chat)
        val effect = state.apply(chat, speaks = ours, ours = ours || !asked)
        val approval = chat.approval
        // A card is announced only to a turn that asked something; one that only listens says nothing.
        if (asked && approval != null && approval.requestId != announcedRequest) {
            // A card is never answered by voice: it waits for a tap on the phone.
            announcedRequest = approval.requestId
            say(NEEDS_YOU_LINE)
        }
        run(effect)
        if (!state.awaitingRun && !state.replyCutOff && !chat.ownRunWorking) {
            waiting?.cancel()
            // This turn's run ended (another device's next run may still work): the turn is over
            // once anything it read was spoken.
            if (audioUse == VoiceAudioUse.Waiting) use(VoiceAudioUse.Idle)
        }
        changed()
    }

    private fun waitForReply() {
        waiting?.cancel()
        val timeout = replyTimeoutMillis
        waiting = scope.launch {
            delay(timeout)
            if (state.phase != VoicePhase.Thinking && audioUse != VoiceAudioUse.Waiting) return@launch
            state.timedOut(TIMEOUT_LINE)
            changed()
            say(TIMEOUT_LINE)
        }
    }

    private fun run(effect: VoiceSessionState.Effect?) {
        when (effect) {
            is VoiceSessionState.Effect.Speak -> say(SpokenText.forListening(effect.text, SpokenText.PHONE_LIMIT, answering = state.said))
            VoiceSessionState.Effect.StopSpeaking -> {
                speaker.stop()
                if (audioUse == VoiceAudioUse.Speaking && !state.awaitingRun) use(VoiceAudioUse.Idle)
            }
            null -> Unit
        }
    }

    private fun say(text: String) {
        lastSpoken = text
        use(VoiceAudioUse.Speaking)
        speaker.speak(text)
    }

    private fun spokenToTheEnd() {
        state.speechFinished()
        // Still waiting for Persi (a "needs you" line or a refusal was read): keep the session.
        if (audioUse == VoiceAudioUse.Speaking) use(if (state.awaitingRun) VoiceAudioUse.Waiting else VoiceAudioUse.Idle)
        changed()
    }

    private fun use(next: VoiceAudioUse) {
        if (next == uses.value) return
        uses.value = next
        audio(next)
    }

    private fun changed() {
        phases.value = state.phase
        onPhase?.invoke(state.phase)
    }

    companion object {
        const val NEEDS_YOU_LINE = "Persi needs you on the phone."
        const val NO_PERSI_LINE = "Persi is not set up on this phone."
        const val TIMEOUT_LINE = "No answer yet. It will be on your phone."
        const val SEND_FAILED_LINE = "That did not go through."
        const val REPLY_TIMEOUT_MS = 120_000L

        /** The question "What needs me" asks. */
        const val WHAT_NEEDS_ME = "What needs me right now?"

        /** What sample data hears, so the flow runs without a microphone. */
        const val FIXTURE_WORDS = "What needs me?"
    }
}
