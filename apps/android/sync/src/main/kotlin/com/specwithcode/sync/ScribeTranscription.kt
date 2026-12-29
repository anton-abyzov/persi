package com.specwithcode.sync

import com.specwithcode.wire.VoiceTranscribeRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.util.Locale

/**
 * Which words a built-in turn sends to Persi when "Transcribe with ElevenLabs" is on (1886). The
 * phone's recognizer still runs for the live words and the end of speech; the utterance then goes
 * once to the computer's Scribe (`voice.transcribe`), and its words win only if they come back in
 * time. Port of the iOS `ScribeChoice`.
 */
object ScribeChoice {
    /** How long the phone waits for Scribe before it keeps the recognizer's words. */
    const val WAIT_MS = 2_000L

    /**
     * Whether this utterance goes to Scribe at all: the switch is on, the computer said it can,
     * the recognizer heard words (none means silence or a cancel, so nothing is spent), and the
     * audio is a sendable length.
     */
    fun sends(enabled: Boolean, available: Boolean, heardText: String, audioBytes: Int): Boolean =
        enabled && available && heardText.isNotBlank() &&
            audioBytes in VoiceTranscribeRequest.MIN_BYTES..VoiceTranscribeRequest.MAX_BYTES

    /** Scribe's words when they came in time and are not blank, else the recognizer's. Never both. */
    fun words(heard: String, scribe: String?): String = scribe?.trim()?.takeIf { it.isNotEmpty() } ?: heard

    /**
     * Sends once and waits at most until [deadline] returns; null when the send failed or the
     * deadline came first. Returns at the deadline even when the send ignores cancellation: the
     * send is then left running in [scope] and its answer is dropped.
     */
    suspend fun race(
        scope: CoroutineScope,
        send: suspend () -> String?,
        deadline: suspend () -> Unit = { delay(WAIT_MS) },
    ): String? {
        val answer = CompletableDeferred<String?>()
        val sending = scope.launch {
            val value = try {
                send()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            answer.complete(value)
        }
        val timer = scope.launch {
            deadline()
            answer.complete(null)
        }
        try {
            return answer.await()
        } finally {
            answer.complete(null)
            sending.cancel()
            timer.cancel()
        }
    }

    /** The language code alone: a full locale can carry extensions the computer does not want. */
    fun language(locale: String): String? = Locale.forLanguageTag(locale).language.takeIf { it.isNotEmpty() }
}

/**
 * One utterance's audio, in memory only, as 16 kHz mono 16-bit little-endian PCM (1886). The
 * capture feeds it at the microphone's own rate; each 16 kHz sample is the mean of the input
 * samples it covers. Holds at most 60 s. Never written to disk. Port of the iOS `UtteranceRecorder`.
 */
class UtteranceRecorder {
    private val lock = Any()
    private var capturing = false
    private var pcm = ByteArrayOutputStream()
    private var sum = 0f
    private var count = 0
    private var position = 0.0

    /** Starts an utterance; with [capturing] false nothing is kept. */
    fun begin(capturing: Boolean) = synchronized(lock) {
        this.capturing = capturing
        pcm = ByteArrayOutputStream(if (capturing) 32_000 * 10 else 0)
        sum = 0f
        count = 0
        position = 0.0
    }

    /** Mono float samples in -1...1 at [sampleRate]. A rate below 16 kHz is not kept. */
    fun append(samples: FloatArray, sampleRate: Double, length: Int = samples.size) = synchronized(lock) {
        if (sampleRate < RATE || !capturing) return@synchronized
        val step = sampleRate / RATE
        for (index in 0 until length) {
            sum += samples[index]
            count += 1
            position += 1
            if (position < step) continue
            position -= step
            val mean = (sum / count).coerceIn(-1f, 1f)
            sum = 0f
            count = 0
            if (pcm.size() >= VoiceTranscribeRequest.MAX_BYTES) { capturing = false; return@synchronized }
            val value = (mean * Short.MAX_VALUE).toInt()
            pcm.write(value and 0xFF)
            pcm.write((value shr 8) and 0xFF)
        }
    }

    /** 16-bit samples, as AudioRecord's ENCODING_PCM_16BIT delivers them. */
    fun append(samples: ShortArray, sampleRate: Double, length: Int = samples.size) {
        val floats = FloatArray(length) { samples[it] / 32_768f }
        append(floats, sampleRate)
    }

    /** The utterance so far, and forgets it. */
    fun take(): ByteArray = synchronized(lock) {
        val out = pcm.toByteArray()
        pcm = ByteArrayOutputStream()
        capturing = false
        out
    }

    companion object {
        const val RATE = 16_000.0
    }
}

/**
 * The built-in listener with Scribe after it (1886): [inner] hears the phrase and decides when it
 * ends, while [recorder] keeps its audio when [capture] says so at the start (the switch is on);
 * then, when [ready] says so (the computer can), the audio goes once to [send], for at most
 * [ScribeChoice.WAIT_MS]. A cancel during that wait sends nothing to Persi. Port of the iOS
 * `ScribeVoiceListener`. The app feeds [recorder] from the same capture that feeds the recognizer.
 */
class ScribeVoiceListener(
    private val inner: VoiceListener,
    private val recorder: UtteranceRecorder,
    private val scope: CoroutineScope,
    private val capture: () -> Boolean,
    private val ready: () -> Boolean,
    private val deadline: suspend () -> Unit = { delay(ScribeChoice.WAIT_MS) },
    private val send: suspend (VoiceTranscribeRequest) -> String?,
) : VoiceListener {
    /** The listen in progress; a cancel clears it, so a late answer is dropped. */
    private var turn: Any? = null
    private var pending: Job? = null

    override suspend fun listen(locale: String, hints: List<String>): String {
        val id = Any()
        turn = id
        recorder.begin(capturing = capture())
        val heard = try {
            inner.listen(locale, hints)
        } catch (e: Exception) {
            recorder.take()
            throw e
        }
        val audio = recorder.take()
        // Cancelled as the recognizer answered: nothing goes to Persi.
        if (turn !== id) return ""
        if (!ScribeChoice.sends(capture(), ready(), heard, audio.size)) return heard
        val request = VoiceTranscribeRequest(audio, ScribeChoice.language(locale))
        val scribe = coroutineScope {
            val waiting = CompletableDeferred<String?>()
            val job = scope.launch { waiting.complete(ScribeChoice.race(scope, { send(request) }, deadline)) }
            pending = job
            job.invokeOnCompletion { waiting.complete(null) }
            waiting.await()
        }
        if (turn !== id) return ""
        pending = null
        turn = null
        return ScribeChoice.words(heard, scribe)
    }

    override fun cancel() {
        turn = null
        pending?.cancel()
        pending = null
        recorder.take()
        inner.cancel()
    }
}
