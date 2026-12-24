package com.specwithcode.sync

/**
 * When one Talk phrase is over, for a recognizer that keeps its own timers (Android's silence
 * extras are unreliable). Port of the iOS listener's phrase end: 1.5 s after the last new words,
 * 6 s before the first word, never past 30 s ([VoiceListenTiming]). Times are on a monotonic clock.
 */
class VoicePhrase(private val startedAt: Long) {
    /** The best words so far: the latest partial result, or the final one. */
    var heard: String = ""
        private set

    private var lastNewWordsAt: Long = startedAt

    /** The recognizer reported [text] at [now]; only a change in the words restarts the silence wait. */
    fun words(text: String, now: Long) {
        val clean = text.trim()
        if (clean.isEmpty() || clean == heard) return
        heard = clean
        lastNewWordsAt = now
    }

    /** When the phrase ends unless new words come first. */
    val deadline: Long
        get() = minOf(startedAt + VoiceListenTiming.LIMIT_MS, lastNewWordsAt + VoiceListenTiming.quietWait(heard))

    fun isOver(now: Long): Boolean = now >= deadline
}

/** What a recognizer error means for one Talk phrase. */
sealed interface VoiceRecognizerOutcome {
    /** The phrase ends with what was heard (maybe nothing, so nothing is sent). */
    data class Heard(val words: String) : VoiceRecognizerOutcome

    /** The phone's on-device recognizer lacks the language: listen again with the system one. */
    data object TrySystemRecognizer : VoiceRecognizerOutcome

    /** Listening cannot go on; said aloud in the person's words. */
    data class Refused(val reason: VoiceListenException.Reason) : VoiceRecognizerOutcome

    companion object {
        /**
         * [kind] is the recognizer's error, sorted by the app; [onDevice] says whether the phone's
         * own recognizer was in use. Words already heard are kept on any error but a refusal.
         */
        fun of(kind: VoiceRecognizerError, heard: String, onDevice: Boolean): VoiceRecognizerOutcome = when (kind) {
            VoiceRecognizerError.NotAllowed -> Refused(VoiceListenException.Reason.NotAllowed)
            VoiceRecognizerError.Language -> if (onDevice && heard.isEmpty()) TrySystemRecognizer else heardOr(heard)
            VoiceRecognizerError.Silence -> Heard(heard)
            // Listening had started: the phrase ends with what was heard, silently, as the iPhone's.
            VoiceRecognizerError.Lost -> Heard(heard)
            VoiceRecognizerError.Other -> heardOr(heard)
        }

        private fun heardOr(heard: String): VoiceRecognizerOutcome =
            if (heard.isNotEmpty()) Heard(heard) else Refused(VoiceListenException.Reason.Unavailable)
    }
}

/** A recognizer error, sorted. */
enum class VoiceRecognizerError {
    /** No microphone or speech permission. */
    NotAllowed,

    /** The language is not supported or not downloaded. */
    Language,

    /** Nothing was said, or nothing matched. */
    Silence,

    /** The audio, the network or the server failed after listening started. */
    Lost,

    /** The recognizer could not take the phrase at all: busy, or the client failed. */
    Other,
}
