package com.specwithcode.android.app.voice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.content.ContextCompat
import java.io.IOException
import java.io.OutputStream

/**
 * Audio handed to Android's recognizer through a pipe (`RecognizerIntent.EXTRA_AUDIO_SOURCE`,
 * Android 13 and newer), as 16-bit little-endian mono PCM at [sampleRate]. The recognizer reads
 * [readSide]; [write] feeds it; [close] ends the audio, which the recognizer takes as the end.
 */
class PcmPipe(val sampleRate: Int) {
    private val sides: Array<ParcelFileDescriptor> = ParcelFileDescriptor.createPipe()
    val readSide: ParcelFileDescriptor get() = sides[0]
    private val out: OutputStream = ParcelFileDescriptor.AutoCloseOutputStream(sides[1])

    @Volatile private var closed = false

    /** False once the recognizer stopped reading; the caller then stops writing. */
    fun write(bytes: ByteArray, length: Int = bytes.size): Boolean {
        if (closed) return false
        return try {
            out.write(bytes, 0, length)
            true
        } catch (_: IOException) {
            false
        }
    }

    fun close() {
        if (closed) return
        closed = true
        runCatching { out.close() }
        runCatching { sides[0].close() }
    }
}

/** Where [PcmPump] reads samples; [stop] makes a blocked [read] return, [release] frees it. */
interface PcmSource {
    fun read(samples: ShortArray, count: Int): Int
    fun stop()
    fun release()
}

/** Where [PcmPump] writes bytes; false once the reader is gone. [close] makes a blocked [write] fail. */
interface PcmSink {
    fun write(bytes: ByteArray, length: Int): Boolean
    fun close()
}

/**
 * Copies [source] into [sink] on its own thread, handing each block to [onSamples] first. [stop]
 * never waits for that thread: it closes the sink first, so a write the reader no longer drains
 * fails instead of holding the pump, stops the source so a blocked read returns, and leaves
 * releasing the source to the pump thread once its loop ends. The source is stopped once and
 * released once, in that order, whichever ends first: [stop], a failed read, or a recognizer
 * that closed its pipe. A released `AudioRecord` refuses `stop()`.
 */
class PcmPump(
    private val source: PcmSource,
    private val sink: PcmSink,
    private val blockSize: Int,
    private val onSamples: (ShortArray, Int) -> Unit,
) {
    @Volatile private var running = false
    private var thread: Thread? = null

    /** Guards the source's one terminal path: stopped, then released, each once. */
    private val terminal = Any()
    private var sourceStopped = false
    private var sourceReleased = false

    fun start() {
        running = true
        thread = Thread(::pump, "talk-microphone").apply { start() }
    }

    private fun pump() {
        try {
            val samples = ShortArray(blockSize)
            val bytes = ByteArray(samples.size * 2)
            while (running) {
                val read = source.read(samples, samples.size)
                if (read <= 0 || !running) break
                onSamples(samples, read)
                for (index in 0 until read) {
                    bytes[index * 2] = (samples[index].toInt() and 0xFF).toByte()
                    bytes[index * 2 + 1] = ((samples[index].toInt() shr 8) and 0xFF).toByte()
                }
                if (!sink.write(bytes, read * 2)) break
            }
        } finally {
            running = false
            // The loop ended by itself or after [stop]: stop the source if nobody did, then
            // release it, outside the lock so a [stop] on the main thread never waits for it.
            val release = synchronized(terminal) {
                stopSourceLocked()
                (!sourceReleased).also { sourceReleased = true }
            }
            if (release) runCatching { source.release() }
        }
    }

    fun stop() {
        running = false
        runCatching { sink.close() }
        synchronized(terminal) { if (!sourceReleased) stopSourceLocked() }
        thread = null
    }

    private fun stopSourceLocked() {
        if (sourceStopped) return
        sourceStopped = true
        runCatching { source.stop() }
    }
}

/**
 * The microphone at 16 kHz mono for a Talk turn with "Transcribe with ElevenLabs" on: one copy
 * goes to the recognizer through [pipe], which still decides when the phrase ends, and one to
 * [onSamples] for the utterance Scribe hears. Only Android 13 and newer can feed the recognizer
 * this way. Audio stays in memory; nothing is written to storage.
 */
class MicrophoneTap(private val context: Context, private val onSamples: (ShortArray, Int) -> Unit) {
    private var pump: PcmPump? = null
    var pipe: PcmPipe? = null
        private set

    /** Starts the microphone; false when it could not (no permission, busy, or no such input). */
    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return false
        val minimum = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minimum <= 0) return false
        val created = try {
            AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, minimum * 4)
        } catch (e: Exception) {
            Log.w(TAG, "microphone unavailable: ${e.javaClass.simpleName}")
            return false
        }
        if (created.state != AudioRecord.STATE_INITIALIZED) {
            created.release()
            return false
        }
        val opened = try {
            PcmPipe(RATE)
        } catch (_: IOException) {
            created.release()
            return false
        }
        try {
            created.startRecording()
        } catch (_: IllegalStateException) {
            created.release()
            opened.close()
            return false
        }
        pipe = opened
        val source = object : PcmSource {
            override fun read(samples: ShortArray, count: Int) = created.read(samples, 0, count)
            override fun stop() = created.stop()
            override fun release() = created.release()
        }
        val sink = object : PcmSink {
            override fun write(bytes: ByteArray, length: Int) = opened.write(bytes, length)
            override fun close() = opened.close()
        }
        pump = PcmPump(source, sink, RATE / 50, onSamples).also { it.start() }
        return true
    }

    /** Returns at once: the pump thread ends and frees the microphone on its own. */
    fun stop() {
        pump?.stop()
        pump = null
        pipe = null
    }

    companion object {
        const val RATE = 16_000
        private const val TAG = "PersiTalk"
    }
}
