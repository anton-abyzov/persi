package com.specwithcode.sync

import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable

/**
 * One GPT-Live turn on the phone (1690 AC-03, D-08): microphone frames go to the transport, the
 * answer plays, and speaking over the answer drops it. Port of the iOS `LiveTurn`. Call it from
 * one thread; [now] is a monotonic clock in milliseconds.
 */
class LiveTurn(
    private val transport: LiveVoiceTransport,
    private val microphone: LiveMicrophone,
    private val playback: LivePlayback,
    private val now: () -> Long,
) : LiveTalkTurn {
    /** Stop arrived while the session was opening: the start ends with this. */
    class Abandoned : Exception("The live turn was stopped while it opened.")

    private val bargeIn = BargeInFlush(playback, transport, now = now)
    private val framer = PcmFramer()
    private var gate = QuietFrames()
    private var running = false
    private var paused = false
    private var capture = 0
    var allowLevelInterrupt = true

    /** Opens the microphone before the session is open, so words said right after the tap are kept (1886 AC-11). */
    var captureEarly = false
    private var opening = false
    private var abandoned = false

    /** The computer ended the session before [start] finished opening it; [endedEarlyProblem] says why. */
    private var endedEarly = false
    private var endedEarlyProblem: LiveUnavailable? = null

    /** [local] is true for a tap or speech on the phone, false when the computer heard it first. */
    var onInterrupt: ((local: Boolean) -> Unit)? = null

    /** A reply's first piece of audio started playing. */
    var onReplyStarted: (() -> Unit)? = null

    private var holdUntil: Long? = null

    /**
     * From the first loud frame to the flush, for the last interruption by voice, in milliseconds;
     * zero for a tap, null when the computer heard it first.
     */
    var lastInterruptDelayMs: Long? = null
        private set

    /** What the service heard, in order. */
    val heard = mutableListOf<String>()

    /** What the microphone said when it would not start; the start still throws [LiveUnavailable.Unsupported]. */
    var microphoneError: Throwable? = null
        private set

    /** Called once when the session ends; null is a normal end. */
    var onEnd: ((LiveUnavailable?) -> Unit)? = null

    val isRunning: Boolean get() = running

    /** Persi's reply is playing now. */
    override val isSpeaking: Boolean get() = running && !paused && playback.isPlaying

    /** The person tapped to stop the reply: it stops now, the computer is told, and the session keeps listening (1886 AC-03). */
    override fun interrupt() {
        if (!running || paused) return
        bargeIn.stopNow()
        hold()
        lastInterruptDelayMs = 0
        onInterrupt?.invoke(true)
    }

    private fun hold() {
        holdUntil = now() + HOLD_AFTER_FLUSH_MS
    }

    private val held: Boolean get() = holdUntil?.let { now() < it } ?: false

    /**
     * Opens the session, then the microphone. Throws [LiveUnavailableException], and the caller
     * falls back to built-in voice; [Abandoned] when stopped meanwhile or [canCapture] says no.
     * A session the computer ends while it opens is one that did not open: the microphone
     * closes and the start throws with the computer's reason.
     */
    suspend fun start(request: LiveSessionRequest, canCapture: () -> Boolean = { true }): LiveSessionInfo {
        endedEarly = false
        endedEarlyProblem = null
        abandoned = false
        transport.onEvent = { receive(it) }
        // The last turn's microphone lets go first, without holding the caller's thread.
        try {
            microphone.awaitReleased()
        } catch (e: Exception) {
            transport.onEvent = null
            if (e is kotlinx.coroutines.CancellationException) throw e
            microphoneError = e
            throw LiveUnavailableException(LiveUnavailable.Unsupported)
        }
        // Stopped while it waited: no microphone opens and nothing is started.
        if (abandoned) {
            transport.onEvent = null
            throw Abandoned()
        }
        var early = false
        if (captureEarly && canCapture()) {
            // A microphone that cannot open now is tried again once the session is.
            early = runCatching { startCapture() }.isSuccess
            opening = early
        }
        val info = try {
            transport.start(request)
        } catch (e: Throwable) {
            closeEarly()
            throw e
        }
        // A late server reply must not reopen the microphone after the owner stopped.
        if (!canCapture() || abandoned) {
            closeEarly()
            transport.onEvent = null
            transport.stop()
            throw Abandoned()
        }
        if (endedEarly) {
            closeEarly()
            transport.onEvent = null
            transport.stop()
            throw LiveUnavailableException(endedEarlyProblem ?: LiveUnavailable.Unreachable)
        }
        if (!early) {
            try {
                startCapture()
            } catch (e: Exception) {
                microphoneError = e
                transport.stop()
                transport.onEvent = null
                throw LiveUnavailableException(LiveUnavailable.Unsupported)
            }
        }
        opening = false
        running = true
        return info
    }

    /** Lets go of a microphone opened before the session was. */
    private fun closeEarly() {
        if (!opening) return
        opening = false
        capture += 1
        microphone.stop()
        framer.reset()
        gate = QuietFrames()
    }

    private fun startCapture() {
        capture += 1
        val mine = capture
        microphone.start { samples ->
            if (capture == mine && !paused) microphoneSamples(samples)
        }
    }

    /** The audio path went away for a moment: nothing is heard or played until [resumeAfterLink]. */
    fun pauseForLink() {
        if (!running || paused) return
        paused = true
        capture += 1
        playback.flush()
        microphone.stop()
        framer.reset()
        gate = QuietFrames()
        bargeIn.microphone(ShortArray(0), 0)
    }

    fun resumeAfterLink() {
        if (!running || !paused) return
        try {
            startCapture()
            paused = false
        } catch (e: Exception) {
            microphoneError = e
            finish(LiveUnavailable.Unsupported, closeTransport = true)
            throw LiveUnavailableException(LiveUnavailable.Unsupported)
        }
    }

    /** The driver ended the turn. */
    override fun stop() {
        // Stopped while the session opens: the microphone closes now, so the audio can be given
        // back, and nothing said is sent.
        if (!running) {
            abandoned = true
            closeEarly()
            transport.stop()
        }
        finish(null, closeTransport = true)
    }

    /** The phone's audio stopped by itself (the route went, the system restarted audio): the session ends. */
    fun audioStopped() {
        finish(null, closeTransport = true)
    }

    private fun microphoneSamples(samples: ShortArray) {
        if (!running && !opening) return
        for (frame in framer.push(samples)) {
            if (allowLevelInterrupt && bargeIn.microphone(frame, PcmFramer.FRAME_MS)) {
                hold()
                val onset = bargeIn.lastOnset
                val flushed = bargeIn.lastFlush
                lastInterruptDelayMs = if (onset != null && flushed != null) flushed - onset else null
                onInterrupt?.invoke(true)
            }
            // A microphone that gates before the main thread sends what it hands over.
            if (microphone is QuietFilteringMicrophone) {
                transport.send(PcmFramer.bytes(frame))
            } else {
                gate.forward(frame) { transport.send(PcmFramer.bytes(it)) }
            }
        }
    }

    private fun receive(event: LiveEvent) {
        when (event) {
            is LiveEvent.OutputAudio -> {
                if (!running || paused) return
                holdUntil?.let { until ->
                    if (now() < until) return
                    holdUntil = null
                }
                val starting = !playback.isPlaying
                playback.play(event.pcm)
                if (starting) onReplyStarted?.invoke()
            }
            LiveEvent.InputSpeechStarted -> {
                // Only a reply that is playing is stopped, and only once: after the phone's own
                // flush the computer already knows. Words heard just after a reply ended are a
                // normal turn.
                if (!playback.isPlaying || held) return
                lastInterruptDelayMs = null
                onInterrupt?.invoke(false)
                bargeIn.serviceHeardSpeech()
                hold()
            }
            // In order on the stream: everything after it is a new reply.
            LiveEvent.OutputInterrupted -> holdUntil = null
            is LiveEvent.Heard -> heard += event.text
            is LiveEvent.Ended -> {
                // Still opening: [start] ends the turn once the open returns, rather than run on.
                if (!running) {
                    endedEarly = true
                    endedEarlyProblem = event.problem
                }
                finish(event.problem, closeTransport = false)
            }
        }
    }

    private fun finish(problem: LiveUnavailable?, closeTransport: Boolean) {
        if (!running) return
        running = false
        microphone.stop()
        playback.stop()
        framer.reset()
        gate = QuietFrames()
        if (closeTransport) transport.stop()
        transport.onEvent = null
        onEnd?.invoke(problem)
    }

    companion object {
        /**
         * After a flush, answer audio already on its way is not played: until the computer
         * confirms the interrupt, or this long for one that never does (1886 AC-04).
         */
        const val HOLD_AFTER_FLUSH_MS = 1_200L
    }
}
