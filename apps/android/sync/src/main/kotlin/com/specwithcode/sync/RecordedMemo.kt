package com.specwithcode.sync

import kotlinx.coroutines.CancellationException

/**
 * A voice or video memo analysed on the computer (1810), apart from the recorder and the picker:
 * the limits, the words, and the on-device fallback. Port of the iOS `RecordedMemo` rules, saying
 * "this phone" and "your computer".
 */
object RecordedMemo {
    /** A voice memo is AAC in an MPEG-4 container, 24 kHz mono (MediaRecorder MPEG_4 / AAC). */
    const val AUDIO_MIME = "audio/mp4"
    const val VIDEO_MIME = "video/mp4"
    const val QUICKTIME_MIME = "video/quicktime"
    const val AUDIO_SAMPLE_RATE = 24_000

    /** Recordings stop at six minutes (MediaRecorder setMaxDuration, EXTRA_DURATION_LIMIT). */
    const val MAX_SECONDS = 360
    const val MAX_AUDIO_BYTES = 10 * 1024 * 1024
    const val MAX_VIDEO_BYTES = 50 * 1024 * 1024

    /** How long the on-device transcription may take. */
    const val ON_DEVICE_TIMEOUT_MS = 90_000L

    const val TITLE = "Recorded memo"
    const val RECORD_VOICE = "Record voice memo"
    const val RECORD_VIDEO = "Record video"
    const val CHOOSE_VIDEO = "Choose video"
    const val STOP_RECORDING = "Stop recording"
    const val LIMITS_FOOTER = "Up to 6 minutes. Videos need sound and must be under 50 MB."
    const val CONSENT = "Send this recording to Astra"
    const val ANALYZE = "Analyze recording"
    const val TRANSCRIBE_HERE = "Transcribe on this phone"
    const val DISCARD = "Discard"
    const val ANALYZE_FOOTER = "Your computer sends audio and video frames to OpenAI using its ChatGPT sign-in. " +
        "Persi removes temporary media after analysis. If Astra is unavailable, this phone tries on-device transcription. " +
        "Review the text before sending it to your chat."
    const val ASTRA_SECTION = "Astra"
    const val READ_ALOUD = "Read aloud"
    const val SEND_TO_CHAT = "Send request to chat"
    const val ADD_TO_DRAFT = "Add to draft"

    const val TOO_LARGE = "Choose a smaller recording or try again."
    const val MICROPHONE_DENIED = "Allow microphone access in Settings."
    const val MICROPHONE_FAILED = "Could not start the microphone."
    const val PLAYBACK_FAILED = "Could not start playback."
    const val LOADING_VIDEO = "Loading video…"
    const val SENDING = "Sending to your computer…"
    const val TRANSCRIBING = "Transcribing…"
    const val TRANSCRIBING_HERE = "Transcribing on this phone…"
    const val REVIEW = "Review request for chat and files"
    const val ON_DEVICE = "On-device transcript"
    const val ASTRA_UNAVAILABLE = "Astra unavailable · On-device transcript"
    const val NO_TRANSCRIPT = "No on-device transcript available. Check Speech Recognition permission and language support."
    const val SENDING_REQUEST = "Sending request…"
    const val CHECK_CHAT = "Check your chat before retrying."

    /** The largest recording of this type the computer takes. */
    fun limit(mime: String): Int = if (mime == AUDIO_MIME) MAX_AUDIO_BYTES else MAX_VIDEO_BYTES

    /** Null when the recording can be sent, else what to say: an empty or too large recording. */
    fun refusal(sizeBytes: Int, mime: String): String? = if (sizeBytes <= 0 || sizeBytes > limit(mime)) TOO_LARGE else null

    /** A picked video's type: MPEG-4 when the file says so, QuickTime otherwise. */
    fun videoMime(isMpeg4: Boolean): String = if (isMpeg4) VIDEO_MIME else QUICKTIME_MIME

    /** "1.2 MB", as the picked recording's size reads. */
    fun sizeLabel(bytes: Long): String = when {
        bytes < 1_000 -> "$bytes bytes"
        bytes < 1_000_000 -> String.format(java.util.Locale.US, "%d KB", Math.round(bytes / 1_000.0))
        else -> String.format(java.util.Locale.US, "%.1f MB", bytes / 1_000_000.0)
    }

    /** What the review screen shows after an analysis. */
    data class Review(val status: String, val words: String, val reply: String)

    /**
     * Analyses a memo: on the computer when the person agreed ([consent]) and did not ask for
     * [local], else, or when that fails, on this phone. Null when neither gave words; the status
     * is then [NO_TRANSCRIPT]. [onDevice] returns null when it cannot transcribe.
     */
    suspend fun analyze(
        local: Boolean,
        consent: Boolean,
        remote: suspend () -> RecordingAnalysis,
        onDevice: suspend () -> String?,
        status: (String) -> Unit = {},
    ): Review? {
        if (!local && !consent) return null
        status(if (local) TRANSCRIBING else SENDING)
        if (!local) {
            val answer = try {
                remote()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (answer != null) return Review(REVIEW, answer.request, answer.answer)
        }
        status(TRANSCRIBING_HERE)
        val words = try {
            onDevice()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        if (words.isNullOrEmpty()) {
            status(NO_TRANSCRIPT)
            return null
        }
        return Review(if (local) ON_DEVICE else ASTRA_UNAVAILABLE, words, "")
    }
}
