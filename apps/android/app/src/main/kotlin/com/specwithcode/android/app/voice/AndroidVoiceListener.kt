package com.specwithcode.android.app.voice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import com.specwithcode.sync.VoiceListenException
import com.specwithcode.sync.VoiceListener
import com.specwithcode.sync.RecognizerHints
import com.specwithcode.sync.RecognizerKind
import com.specwithcode.sync.VoicePhrase
import com.specwithcode.sync.VoiceRecognizerError
import com.specwithcode.sync.VoiceRecognizerOutcome
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Hears one Talk phrase with Android's recognizer: on the phone when it has an on-device
 * recognizer (Android 12 and newer), partial results, and biasing strings (Android 13 and newer)
 * as [RecognizerHints] allows them: the product's and the person's words for the on-device
 * recognizer, the product's words only for the system service, also on the retry with it when
 * the on-device recognizer lacks the language. The phrase ends on [VoicePhrase]'s own timers, as
 * on the iPhone; the recognizer is stopped then and its last words are taken. Main thread only.
 *
 * With [capture] set and saying so at the start of a phrase (Transcribe with ElevenLabs on,
 * Android 13 and newer), the app opens the microphone itself and feeds the recognizer through a
 * pipe, keeping a copy of the phrase in [capture]'s recorder for Scribe.
 */
class AndroidVoiceListener(private val context: Context, private val capture: ScribeCapture? = null) : VoiceListener {
    private val main = Handler(Looper.getMainLooper())
    private var recognizer: SpeechRecognizer? = null
    private var waiting: CancellableContinuation<String>? = null
    private var phrase: VoicePhrase? = null
    private var onDevice = false
    private var tap: MicrophoneTap? = null

    /** Starts the recognizer; replaced in tests to stand for one that refuses at once. */
    internal var startRecognizer: (SpeechRecognizer, Intent) -> Unit = { recognizer, intent -> recognizer.startListening(intent) }

    /** Whether a recognizer is available; replaced in tests on a phone without one. */
    internal var recognitionAvailable: () -> Boolean = { SpeechRecognizer.isRecognitionAvailable(context) }

    /** Whether the phone has an on-device recognizer; replaced in tests to choose the recognizer kind. */
    internal var onDeviceAvailable: () -> Boolean = {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    }

    /** Makes the recognizer, on the phone or the system service; replaced in tests on a phone without an on-device one. */
    internal var createRecognizer: (onDevice: Boolean) -> SpeechRecognizer = { onDevice ->
        if (onDevice && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        } else {
            SpeechRecognizer.createSpeechRecognizer(context)
        }
    }

    /** The open recognizer's listener, for tests that play its errors. */
    internal var recognitionListener: RecognitionListener? = null
        private set

    /** Counts [cancel]s, so a phrase still waiting for a memo's recorder sees one that came meanwhile. */
    private var cancels = 0L

    /** True while a recognizer or the app's own microphone capture is open. */
    internal val isOpen: Boolean get() = recognizer != null || tap != null

    override suspend fun listen(locale: String, hints: List<String>): String {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw VoiceListenException(VoiceListenException.Reason.NotAllowed)
        }
        onDevice = onDeviceAvailable()
        if (!onDevice && !recognitionAvailable()) {
            throw VoiceListenException(VoiceListenException.Reason.Unavailable)
        }
        // A voice memo this Talk tap stopped lets go of its recorder before the recognizer opens.
        val asked = cancels
        val released = MemoStop.released(MEMO_RELEASE_WAIT_MS)
        // Cancelled during that wait: the phrase ends empty and no recognizer opens.
        if (cancels != asked) return ""
        // Still not let go after the wait: no recognizer opens over the memo's recorder, and the
        // turn ends with the notice that the microphone is busy, as a live start refuses then.
        if (!released) throw VoiceListenException(VoiceListenException.Reason.MicrophoneBusy)
        return suspendCancellableCoroutine { continuation ->
            waiting = continuation
            phrase = VoicePhrase(SystemClock.elapsedRealtime())
            // The phrase owns the recognizer only while it is the one waiting (VoiceTalk's rule):
            // a cancel lets go of its own recognizer, at once on the main thread where turns end,
            // and never of a phrase that a new turn started meanwhile.
            continuation.invokeOnCancellation {
                if (Looper.myLooper() == Looper.getMainLooper()) letGo(continuation) else main.post { letGo(continuation) }
            }
            start(locale, hints)
        }
    }

    override fun cancel() {
        // A cancel sends nothing: the phrase ends empty, also one still waiting to open.
        cancels += 1
        finish("")
    }

    /**
     * Starts a recognizer for the phrase. One that throws as it starts (no recognition service,
     * a busy microphone) closes the app's own capture with it and refuses the phrase, so the
     * microphone never stays open behind a phrase that cannot end.
     */
    private fun start(locale: String, hints: List<String>) {
        try {
            open(locale, hints)
        } catch (_: RuntimeException) {
            refuse(VoiceListenException.Reason.Unavailable)
        }
    }

    private fun open(locale: String, hints: List<String>) {
        recognizer?.destroy()
        recognizer = null
        val created = createRecognizer(onDevice)
        val listener = Listener(locale, hints)
        created.setRecognitionListener(listener)
        recognitionListener = listener
        recognizer = created
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale)
        if (Build.VERSION.SDK_INT >= 33) {
            // The person's titles only for a recognizer on this phone; the system service, which
            // may use the network, hears the product's words only.
            val allowed = RecognizerHints.forRecognizer(RecognizerKind.android(onDevice), hints)
            intent.putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, ArrayList(allowed))
            intent.putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
            feedFromMicrophone(intent)
        }
        startRecognizer(created, intent)
        schedule()
    }

    /** With Scribe on, the recognizer hears the app's own capture, and the recorder keeps a copy. */
    @androidx.annotation.RequiresApi(33)
    private fun feedFromMicrophone(intent: Intent) {
        tap?.stop()
        tap = null
        val scribe = capture ?: return
        if (!scribe.wanted()) return
        val started = MicrophoneTap(context) { samples, count -> scribe.recorder.append(samples, MicrophoneTap.RATE.toDouble(), count) }
        val pipe = if (started.start()) started.pipe else null
        // Without the app's own capture the recognizer listens as usual and Scribe is skipped.
        if (pipe == null) return
        tap = started
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe.readSide)
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
        intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, MicrophoneTap.RATE)
    }

    /** Checks the phrase's deadline again when it may have passed. */
    private fun schedule() {
        main.removeCallbacks(tick)
        val current = phrase ?: return
        main.postDelayed(tick, (current.deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0))
    }

    private val tick = Runnable {
        val current = phrase ?: return@Runnable
        if (current.isOver(SystemClock.elapsedRealtime())) finish(current.heard) else schedule()
    }

    private fun finish(words: String) {
        val continuation = waiting ?: return
        waiting = null
        release()
        if (continuation.isActive) continuation.resume(words)
    }

    private fun refuse(reason: VoiceListenException.Reason) {
        val continuation = waiting ?: return
        waiting = null
        release()
        if (continuation.isActive) continuation.resumeWithException(VoiceListenException(reason))
    }

    /** Releases the recognizer of [phrase], a cancelled phrase, only while it is still the one waiting. */
    private fun letGo(phrase: CancellableContinuation<String>) {
        if (waiting !== phrase) return
        waiting = null
        release()
    }

    private fun release() {
        main.removeCallbacks(tick)
        phrase = null
        tap?.stop()
        tap = null
        recognizer?.let {
            it.cancel()
            it.destroy()
        }
        recognizer = null
        recognitionListener = null
    }

    private inner class Listener(private val locale: String, private val hints: List<String>) : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            val current = phrase ?: return
            partialResults.best()?.let { current.words(it, SystemClock.elapsedRealtime()) }
            schedule()
        }

        override fun onResults(results: Bundle?) {
            val current = phrase ?: return
            results.best()?.let { current.words(it, SystemClock.elapsedRealtime()) }
            finish(current.heard)
        }

        @SuppressLint("InlinedApi")
        override fun onError(error: Int) {
            val current = phrase ?: return
            val kind = when (error) {
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> VoiceRecognizerError.NotAllowed
                SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> VoiceRecognizerError.Language
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> VoiceRecognizerError.Silence
                SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT,
                SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED, SpeechRecognizer.ERROR_TOO_MANY_REQUESTS,
                -> VoiceRecognizerError.Lost
                else -> VoiceRecognizerError.Other
            }
            when (val outcome = VoiceRecognizerOutcome.of(kind, current.heard, onDevice)) {
                is VoiceRecognizerOutcome.Heard -> finish(outcome.words)
                is VoiceRecognizerOutcome.Refused -> refuse(outcome.reason)
                VoiceRecognizerOutcome.TrySystemRecognizer -> {
                    onDevice = false
                    if (recognitionAvailable()) start(locale, hints) else refuse(VoiceListenException.Reason.Unavailable)
                }
            }
        }
    }

    private fun Bundle?.best(): String? =
        this?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.takeIf { it.isNotBlank() }

    private companion object {
        /** How long a phrase waits, suspended, for a stopped memo's recorder to let go. */
        const val MEMO_RELEASE_WAIT_MS = 1_000L
    }
}

/** Scribe's copy of a Talk phrase: [wanted] is read when each phrase starts, [recorder] keeps it. */
class ScribeCapture(val recorder: com.specwithcode.sync.UtteranceRecorder, val wanted: () -> Boolean)
