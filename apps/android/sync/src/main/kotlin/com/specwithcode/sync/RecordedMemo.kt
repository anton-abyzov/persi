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
    const val SAVING_RECORDING = "Saving the recording…"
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

    /**
     * Whether a video file's first bytes say MPEG-4: an `ftyp` box whose brand is not QuickTime's
     * `qt  `. A QuickTime movie, or anything else, is sent as QuickTime, as the iPhone does.
     */
    fun isMpeg4(header: ByteArray): Boolean {
        if (header.size < 12) return false
        val box = String(header, 4, 4, Charsets.US_ASCII)
        val brand = String(header, 8, 4, Charsets.US_ASCII)
        return box == "ftyp" && brand != "qt  "
    }

    /** The type a picked or captured video is sent as, from its first bytes. */
    fun videoMime(header: ByteArray): String = videoMime(isMpeg4(header))

    /** A file name's ending for the on-device transcription's temporary copy. */
    fun fileExtension(mime: String): String = when (mime) {
        AUDIO_MIME -> ".m4a"
        VIDEO_MIME -> ".mp4"
        else -> ".mov"
    }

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

/** What the "Recorded memo" sheet shows. Port of the iOS `RecordedMemo` view's states. */
data class MemoSheetState(
    val stage: Stage = Stage.Choosing,
    /** The size after a pick, what is happening while working, the review's heading, or an error. */
    val status: String = "",
    /** "Send this recording to Astra" was switched on for this recording. */
    val consent: Boolean = false,
    /** The request to review, editable before it goes to the chat. */
    val words: String = "",
    /** The computer's answer; empty after an on-device transcript. */
    val reply: String = "",
) {
    enum class Stage {
        /** Record, record a video or choose one. */
        Choosing,

        /** The voice memo recorder is running. */
        Recording,

        /** A recording waits to be analysed, transcribed here or discarded. */
        Picked,

        /** Loading, analysing, transcribing or sending. */
        Working,

        /** The request and the answer, before they go to the chat. */
        Reviewing,
    }

    val canAnalyze: Boolean get() = stage == Stage.Picked && consent
    val canUseWords: Boolean get() = stage == Stage.Reviewing && words.isNotBlank()

    /** The text "Read aloud" reads: the answer, else the request. */
    val readAloud: String get() = reply.ifEmpty { words }

    /** Dragging the sheet away must not lose a request being edited; Cancel still closes. */
    val keepsOpenOnSwipe: Boolean get() = stage == Stage.Reviewing && words.any { !it.isWhitespace() }
}

/**
 * The "Recorded memo" sheet's flow apart from the recorder, camera and picker (1810): one
 * recording at a time, analysed on the computer with consent, transcribed on this phone otherwise
 * or when that fails, then reviewed before the request goes to the chat. Main thread only.
 */
class RecordedMemoFlow(
    private val remote: suspend (data: ByteArray, mime: String, consent: Boolean) -> RecordingAnalysis,
    private val onDevice: suspend (data: ByteArray, mime: String) -> String?,
    private val send: suspend (String) -> Unit,
) {
    var state: MemoSheetState = MemoSheetState()
        private set(value) {
            field = value
            onChange(value)
        }

    var onChange: (MemoSheetState) -> Unit = {}

    private var media: ByteArray? = null
    private var mime: String = RecordedMemo.AUDIO_MIME

    /** The recording kept for analysis; null before a pick or after a review began. */
    val recording: ByteArray? get() = media

    fun recordingStarted() {
        state = state.copy(stage = MemoSheetState.Stage.Recording, status = "")
    }

    /** The recorder or the picker could not start: say why on the first screen. */
    fun failed(message: String) {
        state = MemoSheetState(stage = if (media != null) MemoSheetState.Stage.Picked else MemoSheetState.Stage.Choosing, status = message)
    }

    fun loading(message: String = RecordedMemo.LOADING_VIDEO) {
        state = state.copy(stage = MemoSheetState.Stage.Working, status = message)
    }

    /** A recording arrived: kept when it is a sendable size, else refused with the reason. */
    fun select(data: ByteArray?, type: String) {
        val refusal = RecordedMemo.refusal(data?.size ?: 0, type)
        if (data == null || refusal != null) {
            state = MemoSheetState(stage = if (media != null) MemoSheetState.Stage.Picked else MemoSheetState.Stage.Choosing, status = refusal ?: RecordedMemo.TOO_LARGE)
            return
        }
        media = data
        mime = type
        state = MemoSheetState(stage = MemoSheetState.Stage.Picked, status = RecordedMemo.sizeLabel(data.size.toLong()))
    }

    fun consent(on: Boolean) {
        state = state.copy(consent = on)
    }

    fun discard() {
        media = null
        state = MemoSheetState()
    }

    fun editWords(words: String) {
        state = state.copy(words = words)
    }

    /**
     * Analyses the recording on the computer ([local] false, needs consent), else on this phone.
     * A review replaces the recording; without words the recording stays for another try.
     */
    suspend fun analyze(local: Boolean = false) {
        val data = media ?: return
        val consent = state.consent
        if (!local && !consent) return
        val type = mime
        var status = ""
        val review = RecordedMemo.analyze(
            local = local,
            consent = consent,
            remote = { remote(data, type, consent) },
            onDevice = { onDevice(data, type) },
            status = { status = it; state = state.copy(stage = MemoSheetState.Stage.Working, status = it) },
        )
        if (review == null) {
            state = MemoSheetState(stage = MemoSheetState.Stage.Picked, status = status.ifEmpty { RecordedMemo.NO_TRANSCRIPT })
            return
        }
        media = null
        state = MemoSheetState(stage = MemoSheetState.Stage.Reviewing, status = review.status, words = review.words, reply = review.reply)
    }

    /** "Send request to chat": true once it went; a failure keeps the review with a warning. */
    suspend fun sendRequest(): Boolean {
        val reviewing = state
        if (!reviewing.canUseWords) return false
        state = reviewing.copy(stage = MemoSheetState.Stage.Working, status = RecordedMemo.SENDING_REQUEST)
        return try {
            send(reviewing.words)
            state = reviewing
            true
        } catch (e: CancellationException) {
            state = reviewing
            throw e
        } catch (_: Exception) {
            state = reviewing.copy(status = RecordedMemo.CHECK_CHAT)
            false
        }
    }
}

/** 16-bit PCM helpers for the on-device transcription of a memo. */
object PcmMix {
    /** Interleaved 16-bit samples of [channels] channels as one channel, each frame the mean of its channels. */
    fun mono(samples: ShortArray, channels: Int, length: Int = samples.size): ShortArray {
        if (channels <= 1) return samples.copyOf(length)
        val frames = length / channels
        return ShortArray(frames) { frame ->
            var sum = 0
            for (channel in 0 until channels) sum += samples[frame * channels + channel]
            (sum / channels).toShort()
        }
    }

    /** Little-endian bytes of [samples]. */
    fun bytes(samples: ShortArray): ByteArray {
        val out = ByteArray(samples.size * 2)
        for ((index, value) in samples.withIndex()) {
            out[index * 2] = (value.toInt() and 0xFF).toByte()
            out[index * 2 + 1] = ((value.toInt() shr 8) and 0xFF).toByte()
        }
        return out
    }

    /** The words of a segmented recognition, in order, as one text. */
    fun joined(segments: List<String>): String = segments.map { it.trim() }.filter { it.isNotEmpty() }.joinToString(" ")
}
