package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import com.specwithcode.wire.LiveVoice
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * A GPT-Live relay that answers on this phone: it opens at once (or refuses with [failure]),
 * keeps what the phone sent, and passes on what [push] gives it as if the computer sent it. For
 * sample data checks and tests; no computer, no network.
 */
class FixtureLiveRelay(
    var info: LiveSessionInfo = LiveSessionInfo(
        sessionId = "sample-live",
        secondsLeft = 1_200,
        monthlySpentUsd = FixtureVoice.status.monthlySpentUsd,
        monthlyCapUsd = FixtureVoice.status.monthlyCapUsd,
        voice = LiveVoice.DEFAULT_ID,
    ),
) : LiveRelayChannel {
    val requests = mutableListOf<LiveSessionRequest>()
    val sent = mutableListOf<LiveUplink>()
    var failure: LiveUnavailable? = null
    var cancels = 0
    private var deliver: ((LiveDownlink) -> Unit)? = null

    /** A session is open and the phone has not hung up. */
    val isOpen: Boolean get() = deliver != null

    override suspend fun open(request: LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): LiveSessionInfo {
        requests += request
        failure?.let { throw LiveUnavailableException(it) }
        deliver = onMessage
        return info
    }

    override fun send(message: LiveUplink) {
        if (deliver == null) return
        sent += message
        if (message == LiveUplink.Close) deliver = null
    }

    override fun cancel() {
        cancels += 1
        deliver = null
    }

    /** What the computer would send. An `ended` message closes the session. */
    fun push(message: LiveDownlink) {
        val handler = deliver ?: return
        if (message is LiveDownlink.Ended) deliver = null
        handler(message)
    }
}

/**
 * Sample data's live microphone and speaker: the microphone hears nothing, and a reply "plays"
 * for as long as its audio lasts, without a sound. Port of the iOS test `SilentLiveAudio`.
 */
class QuietLiveAudio(private val scope: CoroutineScope) : LiveAudioDevice {
    var listening = false
        private set
    var flushes = 0
        private set
    private var playing: Job? = null
    private var queuedMs = 0L

    override val isPlaying: Boolean get() = playing?.isActive == true

    override fun start(onSamples: (ShortArray) -> Unit) {
        listening = true
    }

    override fun stop() {
        listening = false
        flushNow()
    }

    override fun play(pcm: ByteArray) {
        queuedMs += pcm.size / 2 * 1_000L / PcmFramer.SAMPLE_RATE
        if (isPlaying) return
        playing = scope.launch {
            while (queuedMs > 0) {
                val step = queuedMs
                queuedMs = 0
                delay(step)
            }
        }
    }

    override fun flush() {
        flushes += 1
        flushNow()
    }

    private fun flushNow() {
        queuedMs = 0
        playing?.cancel()
        playing = null
    }
}
