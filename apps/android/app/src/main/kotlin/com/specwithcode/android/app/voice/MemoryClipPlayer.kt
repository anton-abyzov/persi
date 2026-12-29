package com.specwithcode.android.app.voice

import android.media.AudioAttributes
import android.media.MediaDataSource
import android.media.MediaPlayer
import com.specwithcode.sync.AudioClipPlayer

/**
 * Plays the computer's MP3 reply from memory with MediaPlayer and a [MediaDataSource]: nothing is
 * written to disk. A clip that cannot be read or played ends with `false`, and
 * [com.specwithcode.sync.ComputerVoiceSpeaker] reads the same reply in the phone's voice. Main thread only.
 */
class MemoryClipPlayer : AudioClipPlayer {
    private var player: MediaPlayer? = null

    override fun play(mp3: ByteArray, onEnd: (Boolean) -> Unit): Boolean {
        stop()
        val next = MediaPlayer()
        var ended = false
        fun end(played: Boolean) {
            if (ended || player !== next) return
            ended = true
            release()
            onEnd(played)
        }
        return try {
            next.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            next.setDataSource(ByteSource(mp3))
            next.setOnPreparedListener { it.start() }
            next.setOnCompletionListener { end(played = true) }
            next.setOnErrorListener { _, _, _ ->
                end(played = false)
                true
            }
            player = next
            next.prepareAsync()
            true
        } catch (_: Exception) {
            player = null
            next.release()
            false
        }
    }

    override fun stop() = release()

    private fun release() {
        val current = player ?: return
        player = null
        runCatching { current.stop() }
        current.release()
    }

    /** One clip in memory, read as a file would be. */
    private class ByteSource(private val bytes: ByteArray) : MediaDataSource() {
        override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
            if (position >= bytes.size) return -1
            val count = minOf(size.toLong(), bytes.size - position).toInt()
            System.arraycopy(bytes, position.toInt(), buffer, offset, count)
            return count
        }

        override fun getSize(): Long = bytes.size.toLong()

        override fun close() {}
    }
}
