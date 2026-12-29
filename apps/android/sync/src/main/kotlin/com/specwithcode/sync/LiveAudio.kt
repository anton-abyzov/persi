package com.specwithcode.sync

import kotlin.math.log10
import kotlin.math.sqrt

// The audio rules of a GPT-Live turn on the phone (1690 D-08, 1886): framing, the level that
// counts as speaking over Persi, and the quiet gate before the uplink. Pure, so they run on the
// JVM. Ports of the iOS `PCMFramer`, `BargeInDetector`, `BargeInFlush` and `QuietFrames`.

/**
 * Cuts microphone audio into fixed frames of 24 kHz mono 16-bit PCM for the relay. Port of the
 * iOS `PCMFramer`.
 */
class PcmFramer {
    private var pending = ShortArray(SAMPLES_PER_FRAME * 4)
    private var count = 0

    /** Adds samples already at 24 kHz; returns every whole frame now ready. */
    fun push(samples: ShortArray): List<ShortArray> {
        if (count + samples.size > pending.size) pending = pending.copyOf(maxOf(pending.size * 2, count + samples.size))
        samples.copyInto(pending, count)
        count += samples.size
        if (count < SAMPLES_PER_FRAME) return emptyList()
        val frames = ArrayList<ShortArray>(count / SAMPLES_PER_FRAME)
        var start = 0
        while (count - start >= SAMPLES_PER_FRAME) {
            frames += pending.copyOfRange(start, start + SAMPLES_PER_FRAME)
            start += SAMPLES_PER_FRAME
        }
        pending.copyInto(pending, 0, start, count)
        count -= start
        return frames
    }

    /** Drops a partial frame, for the end of a turn. */
    fun reset() {
        count = 0
    }

    companion object {
        const val SAMPLE_RATE = 24_000

        /** 20 ms: small enough for a quick barge-in, large enough to keep the stream light. */
        const val FRAME_MS = 20L
        const val SAMPLES_PER_FRAME = SAMPLE_RATE / 50

        /** Float samples in -1...1 to 16-bit, clipped. */
        fun int16(floats: FloatArray): ShortArray = ShortArray(floats.size) { (floats[it].coerceIn(-1f, 1f) * Short.MAX_VALUE).toInt().toShort() }

        /** Little-endian bytes, as the service expects. */
        fun bytes(samples: ShortArray): ByteArray {
            val out = ByteArray(samples.size * 2)
            for (i in samples.indices) {
                val value = samples[i].toInt()
                out[2 * i] = value.toByte()
                out[2 * i + 1] = (value shr 8).toByte()
            }
            return out
        }

        /** Samples from little-endian bytes; a trailing half sample is ignored. */
        fun samples(bytes: ByteArray): ShortArray = ShortArray(bytes.size / 2) {
            ((bytes[2 * it].toInt() and 0xFF) or (bytes[2 * it + 1].toInt() shl 8)).toShort()
        }
    }
}

/**
 * Hears the driver start speaking while Persi's answer plays, from the microphone's level after
 * the phone's echo cancellation. Frames in, a decision out. Port of the iOS `BargeInDetector`.
 */
class BargeInDetector(
    /** Level, in dBFS, above which a frame counts as speech. */
    val threshold: Float = -38f,
    /** This much speech inside [windowMs] counts as speaking over the answer. */
    val onsetMs: Long = 120,
    /** Speech dips between syllables: loud frames are counted over this long (1886 AC-05). */
    val windowMs: Long = 200,
) {
    private class Entry(val loud: Boolean, val durationMs: Long)

    private val recent = ArrayDeque<Entry>()
    private var fired = false

    /**
     * One frame of 16-bit PCM. True once, when [onsetMs] of speech fell inside [windowMs]; again
     * only after a quiet window or [reset].
     */
    fun feed(samples: ShortArray, durationMs: Long): Boolean {
        recent.addLast(Entry(level(samples) >= threshold, durationMs))
        var span = recent.sumOf { it.durationMs }
        while (recent.size > 1 && span - recent.first().durationMs >= windowMs) span -= recent.removeFirst().durationMs
        val loud = recent.sumOf { if (it.loud) it.durationMs else 0L }
        if (loud == 0L) fired = false
        if (fired || loud < onsetMs) return false
        fired = true
        return true
    }

    fun reset() {
        recent.clear()
        fired = false
    }

    companion object {
        /** RMS level in dBFS; silence is -160. */
        fun level(samples: ShortArray): Float {
            if (samples.isEmpty()) return -160f
            var sum = 0.0
            for (sample in samples) {
                val value = sample.toDouble() / Short.MAX_VALUE
                sum += value * value
            }
            val rms = sqrt(sum / samples.size)
            return if (rms > 0) (20 * log10(rms)).toFloat() else -160f
        }
    }
}

/** Where a live answer plays on the phone. Barge-in must be able to silence it. */
interface LiveAudioOutput {
    val isPlaying: Boolean

    /** Drops every queued piece of the answer and stops now. */
    fun flush()
}

/**
 * While an answer plays, watches the microphone; when the driver speaks over it, drops the queued
 * answer and tells the service to stop. [now] is a monotonic clock in milliseconds. Port of the
 * iOS `BargeInFlush`.
 */
class BargeInFlush(
    private val output: LiveAudioOutput,
    private val transport: LiveVoiceTransport,
    private val detector: BargeInDetector = BargeInDetector(),
    private val now: () -> Long,
) {
    /** When the speech that triggered the last flush began. */
    var lastOnset: Long? = null
        private set

    /** When the last flush happened. */
    var lastFlush: Long? = null
        private set

    private var speechStart: Long? = null

    /** A microphone frame arrived. True when it stopped the answer. */
    fun microphone(samples: ShortArray, durationMs: Long): Boolean {
        if (!output.isPlaying) {
            detector.reset()
            speechStart = null
            return false
        }
        val loud = BargeInDetector.level(samples) >= detector.threshold
        if (loud && speechStart == null) speechStart = now()
        if (!loud) speechStart = null
        if (detector.feed(samples, durationMs)) {
            output.flush()
            transport.interruptOutput()
            lastOnset = speechStart
            lastFlush = now()
            // Armed again at once: late audio that starts playing while the person still speaks
            // is flushed too (1886 AC-05).
            detector.reset()
            return true
        }
        return false
    }

    /** The service heard speech before the phone did: stop just the same. */
    fun serviceHeardSpeech() {
        if (!output.isPlaying) return
        stopNow()
    }

    /** The person tapped to stop the reply (1886 AC-03). */
    fun stopNow() {
        output.flush()
        transport.interruptOutput()
        lastFlush = now()
        detector.reset()
    }
}

/**
 * Matches the computer relay's -45 dBFS gate, 300 ms preroll and 1.5 s hangover. It begins open
 * for the microphone's start and is made new across every gap. Seqs are given downstream, only
 * for frames actually sent. Port of the iOS `QuietFrames`.
 */
class QuietFrames {
    private var remaining = HANGOVER_FRAMES
    private val recent = ArrayDeque<ShortArray>()

    fun forward(frame: ShortArray, send: (ShortArray) -> Unit) {
        if (BargeInDetector.level(frame) >= THRESHOLD) {
            for (held in recent) send(held)
            recent.clear()
            remaining = HANGOVER_FRAMES
        } else if (remaining > 0) {
            remaining -= 1
        } else {
            if (recent.size == PREROLL_FRAMES) recent.removeFirst()
            recent.addLast(frame)
            return
        }
        send(frame)
    }

    companion object {
        const val THRESHOLD = -45f

        /** 1.5 s of 20 ms frames. */
        const val HANGOVER_FRAMES = 75

        /** 300 ms of 20 ms frames. */
        const val PREROLL_FRAMES = 15
    }
}

/** The microphone for a live turn, already at 24 kHz mono 16-bit. */
interface LiveMicrophone {
    /** Opens it; [onSamples] is called on the thread the turn runs on. Throws when it cannot open. */
    fun start(onSamples: (ShortArray) -> Unit)
    fun stop()

    /**
     * Suspends, never blocking the caller's thread, until a microphone still closing (the last
     * turn's) has let go. Throws when it does not let go in time.
     */
    suspend fun awaitReleased() {}
}

/** A microphone that already gates quiet frames ([QuietFrames]) before the turn sees them. */
interface QuietFilteringMicrophone : LiveMicrophone

/** Plays Persi's answer as it arrives. */
interface LivePlayback : LiveAudioOutput {
    /** Queues 24 kHz mono 16-bit PCM. */
    fun play(pcm: ByteArray)
    fun stop()
}

/** The phone's microphone and speaker for one live turn, sharing one echo-cancelled call path. */
interface LiveAudioDevice : LiveMicrophone, LivePlayback

/**
 * Where a live turn's sound goes, as the iPhone's voice chat session chooses it: a Bluetooth
 * headset or car first, then a wired or USB headset, then the loudspeaker rather than the
 * earpiece (`allowBluetoothHFP`, `defaultToSpeaker`). Pure, so the order is tested on the JVM.
 */
enum class LiveRoute {
    BluetoothHeadset,
    HearingAid,
    WiredHeadset,
    UsbHeadset,
    Speaker,
    Earpiece,
    ;

    companion object {
        private val ORDER = listOf(BluetoothHeadset, HearingAid, WiredHeadset, UsbHeadset, Speaker, Earpiece)

        /** The route to use among the ones available now; null with none. */
        fun pick(available: Collection<LiveRoute>): LiveRoute? = ORDER.firstOrNull { it in available }

        /** What a turn says when the phone's audio stopped under it (the iPhone's words). */
        const val ROUTE_CHANGED = "The audio route changed and live audio stopped."
        const val AUDIO_RESTARTED = "The system restarted audio and live audio stopped."
        const val AUDIO_TAKEN = "A call or another app took the audio and live audio stopped."
    }
}
