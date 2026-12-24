package com.specwithcode.sync

import com.specwithcode.wire.ReplyVoiceSettings
import com.specwithcode.wire.ServerSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Plays one short MP3 from memory (MediaPlayer with a MediaDataSource on the phone). Nothing is
 * written to disk.
 */
interface AudioClipPlayer {
    /**
     * Starts playing [mp3]; false when it cannot start (undecodable audio, no output). [onEnd] is
     * called once: true when it played to the end, false on a playback error. Not called after [stop].
     */
    fun play(mp3: ByteArray, onEnd: (Boolean) -> Unit): Boolean
    fun stop()
}

/** Which reply voice a computer asks for, and how its audio is fetched. Port of `ComputerVoiceSpeaker.audio`. */
object ComputerVoice {
    /** How long a reply waits for the computer's voice before the system voice reads it. */
    const val TIMEOUT_MS = 6_000L

    /** The computer reads replies in its ElevenLabs voice: chosen there, with a key saved. */
    fun uses(voice: ReplyVoiceSettings?): Boolean = voice?.provider == "elevenlabs" && voice.hasKey

    /**
     * The computer's MP3 for [text], or null when it does not use its own voice. [unlocked] is
     * checked before each call, and a result that arrives once it is false is dropped.
     */
    suspend fun audio(
        text: String,
        unlocked: () -> Boolean,
        settings: suspend () -> ServerSettings,
        synthesize: suspend (String) -> ByteArray,
    ): ByteArray? {
        if (!unlocked() || !currentCoroutineContext().isActive) return null
        val read = settings()
        if (!uses(read.voice) || !unlocked() || !currentCoroutineContext().isActive) return null
        val audio = synthesize(text)
        return if (unlocked() && currentCoroutineContext().isActive) audio else null
    }
}

/**
 * Speaks a reply in the computer's ElevenLabs voice (`voice.synthesize`), with the system voice
 * as the fallback. Each request owns its timeout and playback: on a timeout, a fetch error,
 * undecodable audio or a playback error the system voice reads the same text exactly once, and a
 * late answer never plays. Port of the iOS `ComputerVoiceSpeaker`. Call from one thread.
 */
class ComputerVoiceSpeaker(
    private val scope: CoroutineScope,
    private val player: AudioClipPlayer,
    private val makeFallback: () -> VoiceSpeaker,
    private val timeoutMillis: Long = ComputerVoice.TIMEOUT_MS,
    /** The computer's audio for a text, or null for none; see [ComputerVoice.audio] and [AppEngine.synthesizeReply]. */
    private val fetch: suspend (String) -> ByteArray?,
) : VoiceSpeaker {
    override var onFinish: (() -> Unit)? = null
    override var onStop: (() -> Unit)? = null

    private class Request(val text: String) {
        /** The answer or the timeout already decided this request. */
        var settled = false
        var lookup: Job? = null
        var timer: Job? = null
        var fallback: VoiceSpeaker? = null
        var playing = false
    }

    private var request: Request? = null

    override fun speak(text: String) {
        cancelCurrent()
        val current = Request(text)
        request = current
        current.lookup = scope.launch {
            val bytes = try {
                fetch(text)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (request !== current || current.settled) return@launch
            current.settled = true
            current.timer?.cancel()
            if (bytes != null && bytes.isNotEmpty() && start(current, bytes)) return@launch
            speakLocally(current)
        }
        current.timer = scope.launch {
            delay(timeoutMillis)
            if (request !== current || current.settled) return@launch
            current.settled = true
            current.lookup?.cancel()
            speakLocally(current)
        }
    }

    private fun start(current: Request, bytes: ByteArray): Boolean {
        current.playing = true
        val started = player.play(bytes) { ended ->
            if (request !== current || !current.playing) return@play
            current.playing = false
            // A playback error reads the same reply in the system voice.
            if (ended) finish(current, ended = true) else speakLocally(current)
        }
        if (!started) current.playing = false
        return started
    }

    private fun speakLocally(current: Request) {
        if (current.playing) player.stop()
        current.playing = false
        val voice = makeFallback()
        current.fallback = voice
        voice.onFinish = { finish(current, ended = true) }
        voice.onStop = { finish(current, ended = false) }
        voice.speak(current.text)
    }

    private fun finish(current: Request, ended: Boolean) {
        if (request !== current) return
        request = null
        current.fallback = null
        if (ended) onFinish?.invoke() else onStop?.invoke()
    }

    override fun stop() {
        if (request == null) return
        cancelCurrent()
        onStop?.invoke()
    }

    private fun cancelCurrent() {
        val current = request ?: return
        request = null
        current.settled = true
        current.lookup?.cancel()
        current.timer?.cancel()
        current.fallback?.let { voice ->
            voice.onFinish = null
            voice.onStop = null
            voice.stop()
        }
        current.fallback = null
        if (current.playing) player.stop()
        current.playing = false
    }
}
