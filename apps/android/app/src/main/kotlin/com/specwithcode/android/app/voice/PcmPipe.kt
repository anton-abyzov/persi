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

/**
 * The microphone at 16 kHz mono for a Talk turn with "Transcribe with ElevenLabs" on: one copy
 * goes to the recognizer through [pipe], which still decides when the phrase ends, and one to
 * [onSamples] for the utterance Scribe hears. Only Android 13 and newer can feed the recognizer
 * this way. Audio stays in memory; nothing is written to storage.
 */
class MicrophoneTap(private val context: Context, private val onSamples: (ShortArray, Int) -> Unit) {
    private var record: AudioRecord? = null
    private var thread: Thread? = null
    var pipe: PcmPipe? = null
        private set

    @Volatile private var running = false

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
        record = created
        pipe = opened
        running = true
        thread = Thread({ pump(created, opened) }, "talk-microphone").apply { start() }
        return true
    }

    private fun pump(source: AudioRecord, target: PcmPipe) {
        val samples = ShortArray(RATE / 50)
        val bytes = ByteArray(samples.size * 2)
        while (running) {
            val read = source.read(samples, 0, samples.size)
            if (read <= 0) break
            onSamples(samples, read)
            for (index in 0 until read) {
                bytes[index * 2] = (samples[index].toInt() and 0xFF).toByte()
                bytes[index * 2 + 1] = ((samples[index].toInt() shr 8) and 0xFF).toByte()
            }
            if (!target.write(bytes, read * 2)) break
        }
    }

    fun stop() {
        running = false
        record?.let { runCatching { it.stop() } }
        thread?.join(500)
        record?.release()
        record = null
        thread = null
        pipe?.close()
        pipe = null
    }

    companion object {
        const val RATE = 16_000
        private const val TAG = "PersiTalk"
    }
}
