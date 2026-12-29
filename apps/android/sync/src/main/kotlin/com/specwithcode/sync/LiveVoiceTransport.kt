package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import kotlinx.coroutines.CancellationException

// One GPT-Live session, carried by the computer: the phone sends microphone frames and plays
// the answer, and the computer holds the OpenAI connection on its owner's key (1690 D-08). Ports
// of the iOS `LiveVoiceTransport` and `RelayLiveTransport`.

/** Why GPT-Live cannot run, as something to throw. Each reason falls back to built-in voice. */
class LiveUnavailableException(val reason: LiveUnavailable) : Exception(reason.rawValue)

/** What a live session tells the phone. */
sealed interface LiveEvent {
    /** A piece of Persi's spoken answer, ready to play. */
    class OutputAudio(val pcm: ByteArray) : LiveEvent {
        override fun equals(other: Any?): Boolean = other is OutputAudio && other.pcm.contentEquals(pcm)
        override fun hashCode(): Int = pcm.contentHashCode()
        override fun toString(): String = "OutputAudio(bytes=${pcm.size})"
    }

    /** The service heard the driver start speaking. */
    data object InputSpeechStarted : LiveEvent

    /** The computer acted on an interrupt: audio after this belongs to a new reply. */
    data object OutputInterrupted : LiveEvent

    /** Words the service heard, for the record. */
    data class Heard(val text: String) : LiveEvent

    /** The session ended; a null [problem] is a normal close. */
    data class Ended(val problem: LiveUnavailable?) : LiveEvent
}

/** Why a live session ended, for the log (1742 AC-03). The phone's subset of the iOS `LiveEndCause`. */
enum class LiveEndCause {
    /** The person ended it. */
    User,

    /** The computer closed it without a reason: its quiet window, or another start from this phone replaced it. */
    MacClosed,
    TimeLimit,
    Budget,
    PhonePaused,
    PhoneLocked,
    PhoneSilent,

    /** Persi's computer ended it or could not be reached. */
    MacEnded,
    AudioInterrupted,
    Unsupported,
    ;

    companion object {
        /** What the session's last message says. */
        fun ended(problem: LiveUnavailable?): LiveEndCause = when (problem) {
            null -> MacClosed
            LiveUnavailable.SessionLimit -> TimeLimit
            LiveUnavailable.SpendLimit -> Budget
            LiveUnavailable.PhoneSuspended -> PhonePaused
            LiveUnavailable.NeedsUnlock, LiveUnavailable.LockedDisabled, LiveUnavailable.LockedOff -> PhoneLocked
            LiveUnavailable.PhoneUnreachable, LiveUnavailable.PhoneIncompatible -> PhoneSilent
            LiveUnavailable.Unreachable, LiveUnavailable.NotSetUp -> MacEnded
            LiveUnavailable.Unsupported -> Unsupported
        }
    }
}

/** One live session, whatever carries it. The turn depends only on this. */
interface LiveVoiceTransport {
    var onEvent: ((LiveEvent) -> Unit)?

    /** Opens the session through the computer. Throws [LiveUnavailableException]. */
    suspend fun start(request: LiveSessionRequest): LiveSessionInfo

    /** Microphone audio, 24 kHz mono 16-bit PCM. */
    fun send(audio: ByteArray)

    /** Stops what the service is saying now: the driver spoke over it. */
    fun interruptOutput()
    fun stop()
}

/** The paired-connection stream the computer exposes: [RpcLiveRelayChannel] on a machine, a fake in tests. */
interface LiveRelayChannel {
    /** Opens the session. Throws [LiveUnavailableException]; any other error reads as unreachable. */
    suspend fun open(request: LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): LiveSessionInfo
    fun send(message: LiveUplink)

    /** Drops the stream without a close message, for a lost connection. */
    fun cancel()
}

/** GPT-Live through the computer: no key and no third-party package on the phone. Port of the iOS `RelayLiveTransport`. */
class RelayLiveTransport(private val channel: LiveRelayChannel) : LiveVoiceTransport {
    override var onEvent: ((LiveEvent) -> Unit)? = null

    /** The voice the answers that follow are spoken in, when the computer changes it. */
    var onVoice: ((String) -> Unit)? = null

    private var seq = 0
    private var open = false

    /** Speech captured while the session opens, sent once it is open (1886 AC-11). At most 3 s of frames. */
    private var opening = false
    private val early = ArrayDeque<ByteArray>()

    override suspend fun start(request: LiveSessionRequest): LiveSessionInfo {
        opening = true
        try {
            val info = try {
                channel.open(request) { receive(it) }
            } catch (e: LiveUnavailableException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                throw LiveUnavailableException(LiveUnavailable.Unreachable)
            }
            seq = info.nextSeq
            open = true
            // Stopped while it opened: what was said before the stop is not sent.
            if (!opening) return info
            for (audio in early) {
                channel.send(LiveUplink.Audio(seq, audio))
                seq += 1
            }
            return info
        } finally {
            opening = false
            early.clear()
        }
    }

    override fun send(audio: ByteArray) {
        if (audio.isEmpty()) return
        if (!open) {
            if (opening) {
                early.addLast(audio)
                if (early.size > EARLY_MAX) early.removeFirst()
            }
            return
        }
        channel.send(LiveUplink.Audio(seq, audio))
        seq += 1
    }

    override fun interruptOutput() {
        if (!open) return
        channel.send(LiveUplink.Interrupt)
    }

    override fun stop() {
        if (opening) {
            opening = false
            early.clear()
        }
        if (!open) return
        open = false
        channel.send(LiveUplink.Close)
    }

    private fun receive(message: LiveDownlink) {
        when (message) {
            is LiveDownlink.Audio -> onEvent?.invoke(LiveEvent.OutputAudio(message.pcm))
            LiveDownlink.SpeechStarted -> onEvent?.invoke(LiveEvent.InputSpeechStarted)
            LiveDownlink.Interrupted -> onEvent?.invoke(LiveEvent.OutputInterrupted)
            is LiveDownlink.Heard -> onEvent?.invoke(LiveEvent.Heard(message.text))
            is LiveDownlink.Voice -> onVoice?.invoke(message.id)
            is LiveDownlink.Ended -> {
                open = false
                onEvent?.invoke(LiveEvent.Ended(LiveUnavailable.ended(message.reason)))
            }
        }
    }

    companion object {
        /** 150 frames of 20 ms. */
        const val EARLY_MAX = 150
    }
}
