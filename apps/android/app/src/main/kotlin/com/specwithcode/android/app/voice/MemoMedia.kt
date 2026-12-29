package com.specwithcode.android.app.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import androidx.core.content.ContextCompat
import com.specwithcode.sync.PcmMix
import com.specwithcode.sync.RecordedMemo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.nio.ByteOrder
import java.util.UUID
import kotlin.coroutines.resume

/** Records a voice memo; the sheet's only way to the microphone. */
interface VoiceMemoRecorder {
    /** Starts recording; false when the microphone could not start. */
    fun start(onLimit: () -> Unit): Boolean

    /** Stops and returns the recording, or null when nothing usable was recorded. */
    fun stop(): ByteArray?

    /**
     * Ends the recording now, on the calling (main) thread, and returns the slow part: stopping
     * the recorder and reading the file, to run off the main thread. A second stop finds nothing.
     */
    fun stopLater(): () -> ByteArray? {
        val bytes = stop()
        return { bytes }
    }

    /** Stops and throws the recording away. */
    fun discard()
}

/**
 * Ends a memo recording without blocking the main thread: the recorder is let go at once, and
 * stopping it and reading the file run on [io] before [select] gets the bytes. The stop runs
 * outside the sheet's [scope], so a sheet disposed in the same message (a rotation, a theme
 * change) still stops and releases the recorder and deletes its file; only [select] is skipped.
 */
object MemoStop {
    /** Memo stops still letting go of the recorder; Talk waits for none ([released]). */
    private val stopping = kotlinx.coroutines.flow.MutableStateFlow(0)

    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    fun finish(
        recorder: VoiceMemoRecorder,
        scope: kotlinx.coroutines.CoroutineScope,
        io: kotlin.coroutines.CoroutineContext = Dispatchers.IO,
        select: (ByteArray?) -> Unit,
    ) {
        val rest = recorder.stopLater()
        stopping.update { it + 1 }
        // Atomic: the coroutine starts even when the scope was cancelled before it was
        // dispatched, and the stop itself cannot be cancelled; a cancelled scope skips [select].
        scope.launch(start = kotlinx.coroutines.CoroutineStart.ATOMIC) {
            val bytes = try {
                withContext(kotlinx.coroutines.NonCancellable + io) { runCatching { rest() }.getOrNull() }
            } finally {
                stopping.update { it - 1 }
            }
            select(bytes)
        }
    }

    /**
     * Suspends, without blocking, until every memo stop has let go of its recorder, at most [ms].
     * False when one took longer. A Talk turn waits here before it opens the microphone.
     */
    suspend fun released(ms: Long): Boolean = withTimeoutOrNull(ms) { stopping.first { it == 0 } } != null
}

/** The recorder calls a memo's stop makes, apart from [MediaRecorder] so their order is tested on the JVM. */
interface MemoCapture {
    fun pause()
    fun stop()
    fun release()
}

/** Where a memo ends: at the Stop tap, never later when a worker gets to it. */
object MemoCut {
    /**
     * Ends capture now, on the calling thread: the recorder pauses, so nothing said after the tap
     * reaches the file (a recorder that will not pause is stopped here instead). Returns the slow
     * part, to run off the main thread: stopping, releasing, then [read] with whether the file
     * was finished.
     */
    fun stopLater(capture: MemoCapture, read: (finished: Boolean) -> ByteArray?): () -> ByteArray? {
        val paused = runCatching { capture.pause() }.isSuccess
        val stoppedNow = if (paused) null else runCatching { capture.stop() }.isSuccess
        return {
            val stopped = stoppedNow ?: runCatching { capture.stop() }.isSuccess
            runCatching { capture.release() }
            read(stopped)
        }
    }
}

/** Transcribes a memo on this phone, or null when it cannot. */
fun interface MemoTranscriber {
    suspend fun transcribe(data: ByteArray, mime: String): String?
}

/** Reads a picked or captured file, at most [limit] bytes; a longer file comes back one byte over. */
/** Which memo cache files are left over. Pure, so it is unit tested. */
object MemoCache {
    fun stale(lastModified: Long, now: Long, olderThanMs: Long): Boolean = lastModified in 1..(now - olderThanMs)
}

object MemoFiles {
    fun read(context: Context, uri: Uri, limit: Int): ByteArray? = runCatching {
        context.contentResolver.openInputStream(uri)?.use { readCapped(it, limit) }
    }.getOrNull()

    fun readCapped(input: InputStream, limit: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        while (out.size() <= limit) {
            val read = input.read(buffer)
            if (read < 0) break
            out.write(buffer, 0, read)
        }
        return out.toByteArray()
    }

    /**
     * Deletes memo files older than [olderThanMs]: a video the camera app wrote while the app was
     * gone, which nothing would read. Files in use are newer.
     */
    fun sweep(context: Context, olderThanMs: Long = SWEEP_AGE_MS, now: Long = System.currentTimeMillis()) {
        File(context.cacheDir, "memo").listFiles()?.forEach { file ->
            if (MemoCache.stale(file.lastModified(), now, olderThanMs)) file.delete()
        }
    }

    const val SWEEP_AGE_MS = 60_000L

    /** A new empty file in the app's cache for memos, shared with the camera app only for "Record video". */
    fun newFile(context: Context, extension: String): File {
        val folder = File(context.cacheDir, "memo").apply { mkdirs() }
        return File(folder, "memo-${UUID.randomUUID()}$extension")
    }
}

/**
 * The voice memo recorder: AAC in MPEG-4 at 24 kHz mono, stopped at six minutes, into a cache
 * file that is read once and deleted, as the iPhone's `AVAudioRecorder` memo is.
 */
class AndroidMemoRecorder(private val context: Context) : VoiceMemoRecorder {
    private var recorder: MediaRecorder? = null
    private var file: File? = null

    override fun start(onLimit: () -> Unit): Boolean {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return false
        discard()
        val target = MemoFiles.newFile(context, RecordedMemo.fileExtension(RecordedMemo.AUDIO_MIME))
        @Suppress("DEPRECATION")
        val created = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else MediaRecorder()
        return try {
            created.setAudioSource(MediaRecorder.AudioSource.MIC)
            created.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            created.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            created.setAudioSamplingRate(RecordedMemo.AUDIO_SAMPLE_RATE)
            created.setAudioChannels(1)
            created.setAudioEncodingBitRate(BIT_RATE)
            created.setMaxDuration(RecordedMemo.MAX_SECONDS * 1_000)
            created.setOutputFile(target.path)
            created.setOnInfoListener { _, what, _ -> if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED) onLimit() }
            created.prepare()
            created.start()
            recorder = created
            file = target
            true
        } catch (e: Exception) {
            Log.w(TAG, "memo recorder did not start: ${e.javaClass.simpleName}")
            created.release()
            target.delete()
            false
        }
    }

    override fun stop(): ByteArray? = stopLater()()

    override fun stopLater(): () -> ByteArray? {
        val current = recorder ?: return { null }
        val target = file
        recorder = null
        file = null
        val capture = object : MemoCapture {
            override fun pause() = current.pause()
            override fun stop() = current.stop()
            override fun release() = current.release()
        }
        return MemoCut.stopLater(capture) { stopped ->
            // Stopping a recorder that captured nothing throws; then there is nothing to send.
            val bytes = if (stopped) target?.let { runCatching { it.readBytes() }.getOrNull() } else null
            target?.delete()
            bytes
        }
    }

    override fun discard() {
        recorder?.let {
            runCatching { it.stop() }
            it.release()
        }
        recorder = null
        file?.delete()
        file = null
    }

    private companion object {
        /** About 2.9 MB for six minutes, well under the 10 MB a voice memo may be. */
        const val BIT_RATE = 64_000
        const val TAG = "PersiMemo"
    }
}

/**
 * Transcribes a memo on this phone when Astra cannot (Android 13 and newer, with an on-device
 * recognizer): its audio track is decoded to PCM and fed to the recognizer in one segmented
 * session, for at most [RecordedMemo.ON_DEVICE_TIMEOUT_MS]. Null elsewhere, as the iPhone's
 * on-device-only `SFSpeechURLRecognitionRequest` is when it cannot run.
 */
class AndroidMemoTranscriber(private val context: Context) : MemoTranscriber {
    override suspend fun transcribe(data: ByteArray, mime: String): String? {
        if (Build.VERSION.SDK_INT < 33) return null
        if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) return null
        val pcm = withContext(Dispatchers.IO) {
            val file = MemoFiles.newFile(context, RecordedMemo.fileExtension(mime))
            try {
                file.writeBytes(data)
                MemoAudioDecoder.decode(file)
            } catch (e: Exception) {
                Log.w(TAG, "memo audio could not be decoded: ${e.javaClass.simpleName}")
                null
            } finally {
                file.delete()
            }
        } ?: return null
        return withContext(Dispatchers.Main) {
            withTimeoutOrNull(RecordedMemo.ON_DEVICE_TIMEOUT_MS) { recognize(pcm) }
        }?.takeIf { it.isNotBlank() }
    }

    @androidx.annotation.RequiresApi(33)
    private suspend fun recognize(pcm: MemoAudioDecoder.Pcm): String? = suspendCancellableCoroutine { continuation ->
        val pipe = PcmPipe(pcm.rate)
        val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        val segments = mutableListOf<String>()
        var done = false
        fun finish(words: String?) {
            if (done) return
            done = true
            runCatching { recognizer.destroy() }
            pipe.close()
            if (continuation.isActive) continuation.resume(words)
        }
        continuation.invokeOnCancellation { android.os.Handler(android.os.Looper.getMainLooper()).post { finish(null) } }
        recognizer.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
            override fun onSegmentResults(segmentResults: Bundle) {
                segmentResults.best()?.let { segments += it }
            }
            override fun onEndOfSegmentedSession() = finish(PcmMix.joined(segments))
            override fun onResults(results: Bundle?) {
                results.best()?.let { segments += it }
                finish(PcmMix.joined(segments))
            }
            override fun onError(error: Int) = finish(PcmMix.joined(segments).ifEmpty { null })
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
            .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe.readSide)
            .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
            .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
            .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, pcm.rate)
            .putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
            .putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
        try {
            recognizer.startListening(intent)
        } catch (e: Exception) {
            finish(null)
            return@suspendCancellableCoroutine
        }
        // The whole memo goes in at once; the pipe holds back until the recognizer reads it.
        Thread({
            var offset = 0
            while (offset < pcm.bytes.size) {
                val length = minOf(CHUNK, pcm.bytes.size - offset)
                if (!pipe.write(pcm.bytes.copyOfRange(offset, offset + length))) break
                offset += length
            }
            pipe.close()
        }, "memo-transcribe").start()
    }

    private fun Bundle?.best(): String? =
        this?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.takeIf { it.isNotBlank() }

    private companion object {
        const val CHUNK = 32 * 1024
        const val TAG = "PersiMemo"
    }
}

/** A memo's first audio track as 16-bit little-endian mono PCM, at most a little over six minutes. */
object MemoAudioDecoder {
    class Pcm(val bytes: ByteArray, val rate: Int)

    fun decode(file: File): Pcm? {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(file.path)
            val track = (0 until extractor.trackCount).firstOrNull {
                extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
            } ?: return null
            extractor.selectTrack(track)
            val format = extractor.getTrackFormat(track)
            val type = format.getString(MediaFormat.KEY_MIME) ?: return null
            var rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            var channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            val codec = MediaCodec.createDecoderByType(type)
            val out = ByteArrayOutputStream()
            try {
                codec.configure(format, null, null, 0)
                codec.start()
                val info = MediaCodec.BufferInfo()
                var inputDone = false
                while (true) {
                    if (!inputDone) {
                        val index = codec.dequeueInputBuffer(TIMEOUT_US)
                        if (index >= 0) {
                            val buffer = codec.getInputBuffer(index) ?: break
                            val size = extractor.readSampleData(buffer, 0)
                            if (size < 0) {
                                codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputDone = true
                            } else {
                                codec.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
                                extractor.advance()
                            }
                        }
                    }
                    val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)
                    if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        rate = codec.outputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        channels = codec.outputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    } else if (index >= 0) {
                        val buffer = codec.getOutputBuffer(index)
                        if (buffer != null && info.size > 0) {
                            buffer.position(info.offset)
                            buffer.limit(info.offset + info.size)
                            val shorts = buffer.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                            val samples = ShortArray(shorts.remaining()).also { shorts.get(it) }
                            out.write(PcmMix.bytes(PcmMix.mono(samples, channels)))
                        }
                        codec.releaseOutputBuffer(index, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
                        if (out.size() > rate * 2L * (RecordedMemo.MAX_SECONDS + 30)) break
                    }
                }
            } finally {
                runCatching { codec.stop() }
                codec.release()
            }
            return if (out.size() == 0) null else Pcm(out.toByteArray(), rate)
        } finally {
            extractor.release()
        }
    }

    private const val TIMEOUT_US = 10_000L
}
