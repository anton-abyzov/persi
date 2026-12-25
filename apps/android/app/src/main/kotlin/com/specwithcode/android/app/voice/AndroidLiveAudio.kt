package com.specwithcode.android.app.voice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.specwithcode.sync.LiveAudioDevice
import com.specwithcode.sync.LiveRoute
import com.specwithcode.sync.PcmFramer
import com.specwithcode.sync.QuietFilteringMicrophone
import com.specwithcode.sync.QuietFrames
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * The phone's microphone and speaker for a GPT-Live turn, on Android's call path so the phone's
 * echo cancellation takes Persi's answer out of the microphone before barge-in listens (1690
 * AC-03). The Android side of the iOS `EngineLiveAudio`:
 * - capture with [AudioRecord] from `VOICE_COMMUNICATION` at 24 kHz mono 16-bit, with the
 *   [AcousticEchoCanceler] and [NoiseSuppressor] on where the phone has them; a phone that only
 *   records at 48 kHz is halved to 24 kHz;
 * - frames of 20 ms gated for quiet on the capture thread ([QuietFrames]), handed to the main
 *   thread in one batch per read;
 * - playback with [AudioTrack] in stream mode for voice communication, written on its own thread,
 *   flushed at once for barge-in;
 * - the call mode, audio focus with others ducked, and the route the iPhone's voice chat picks
 *   ([LiveRoute.pick]), chosen again when a device comes or goes.
 *
 * [onStopped] says, on the main thread, why the audio stopped by itself; nothing is heard or
 * played after it. Main thread only, apart from the two audio threads it owns.
 */
class AndroidLiveAudio(
    private val context: Context,
    private val onStopped: (String) -> Unit,
) : LiveAudioDevice, QuietFilteringMicrophone {
    private val main = Handler(Looper.getMainLooper())
    private val audio = context.getSystemService(AudioManager::class.java)

    private var record: AudioRecord? = null
    private var echo: AcousticEchoCanceler? = null
    private var noise: NoiseSuppressor? = null
    private var reader: Thread? = null

    /** Bumped on every start and stop: a batch from an older capture is dropped on the main thread. */
    private val captureGeneration = AtomicInteger()

    @Volatile private var track: AudioTrack? = null
    private var writer: Thread? = null
    private val pieces = LinkedBlockingQueue<ByteArray>()
    private val queuedBytes = AtomicLong()

    /** Frames handed to the track since the last flush, and where its play head stood then. */
    private val writtenFrames = AtomicLong()
    @Volatile private var baseHead = 0L
    private val playGeneration = AtomicInteger()

    private var focus: AudioFocusRequest? = null
    private var routed = false
    private var savedMode = AudioManager.MODE_NORMAL
    private var devices: AudioDeviceCallback? = null

    /** The phone took Persi's answer out of the microphone; false where it has no echo canceler. */
    var echoCancelled: Boolean = false
        private set

    // Microphone

    @SuppressLint("MissingPermission")
    override fun start(onSamples: (ShortArray) -> Unit) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("The microphone is not allowed for Persi.")
        }
        stopCapture()
        // A microphone still closing off the main thread went first: the turn awaited
        // [awaitReleased] before this, so two never record at once and this thread never waits.
        enterCall()
        val (opened, rate) = openRecord() ?: run {
            leaveCall()
            throw IllegalStateException("The microphone did not open.")
        }
        record = opened
        val echoOffered = AcousticEchoCanceler.isAvailable()
        echo = if (echoOffered) runCatching { AcousticEchoCanceler.create(opened.audioSessionId)?.apply { enabled = true } }.getOrNull() else null
        noise = if (NoiseSuppressor.isAvailable()) runCatching { NoiseSuppressor.create(opened.audioSessionId)?.apply { enabled = true } }.getOrNull() else null
        echoCancelled = runCatching { echo?.enabled == true }.getOrDefault(false)
        // An echo canceler the phone offers but will not turn on: the turn falls back to built-in
        // voice, as the iPhone's does when voice processing fails, so Persi never hears himself.
        if (!LiveEcho.mayRun(offered = echoOffered, enabled = echoCancelled)) {
            Log.w(TAG, "echo cancellation did not start")
            stopCapture()
            leaveCall()
            throw IllegalStateException("Echo cancellation did not start.")
        }
        try {
            opened.startRecording()
        } catch (e: IllegalStateException) {
            stopCapture()
            leaveCall()
            throw e
        }
        if (opened.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            stopCapture()
            leaveCall()
            throw IllegalStateException("The microphone did not start.")
        }
        val generation = captureGeneration.incrementAndGet()
        reader = Thread({ readLoop(opened, rate, generation, onSamples) }, "persi-live-mic").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
        startPlayback()
        // Without echo cancellation Persi's own answer can reach the microphone and read as the
        // person speaking over it: the log says which mode ran, never what was said.
        Log.i(TAG, "microphone open: $rate Hz, echo cancellation ${if (echoCancelled) "on" else "off"}")
    }

    @SuppressLint("MissingPermission")
    private fun openRecord(): Pair<AudioRecord, Int>? {
        for (rate in listOf(PcmFramer.SAMPLE_RATE, 48_000)) {
            val min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (min <= 0) continue
            val size = maxOf(min, rate / 50 * 2 * 8)
            val candidate = try {
                AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
            } catch (_: Exception) {
                continue
            }
            if (candidate.state == AudioRecord.STATE_INITIALIZED) return candidate to rate
            candidate.release()
        }
        return null
    }

    private fun readLoop(source: AudioRecord, rate: Int, generation: Int, onSamples: (ShortArray) -> Unit) {
        val framer = PcmFramer()
        val gate = QuietFrames()
        val buffer = ShortArray(rate / 50)
        while (captureGeneration.get() == generation) {
            val read = source.read(buffer, 0, buffer.size)
            if (read < 0) {
                if (captureGeneration.get() == generation) {
                    val what = if (read == AudioRecord.ERROR_DEAD_OBJECT) LiveRoute.AUDIO_RESTARTED else LiveRoute.ROUTE_CHANGED
                    main.post { if (captureGeneration.get() == generation) onStopped(what) }
                }
                return
            }
            if (read == 0) continue
            val samples = if (rate == PcmFramer.SAMPLE_RATE) buffer.copyOf(read) else LiveResample.halve(buffer, read)
            var out: ShortArray? = null
            for (frame in framer.push(samples)) {
                gate.forward(frame) { next -> out = out?.plus(next) ?: next }
            }
            val batch = out ?: continue
            main.post { if (captureGeneration.get() == generation) onSamples(batch) }
        }
    }

    /**
     * Capture ends at once: the generation moves on, so nothing the reader still reads is
     * delivered. Stopping the recorder, waiting for the reader and releasing take up to a few
     * hundred milliseconds, so they run off the main thread.
     */
    private fun stopCapture() {
        captureGeneration.incrementAndGet()
        val source = record
        val thread = reader
        val canceler = echo
        val suppressor = noise
        record = null
        reader = null
        echo = null
        noise = null
        if (source == null && thread == null) return
        AudioRelease.later {
            runCatching { source?.stop() }
            thread?.join(JOIN_MS)
            runCatching { canceler?.release() }
            runCatching { suppressor?.release() }
            runCatching { source?.release() }
        }
    }

    override suspend fun awaitReleased() {
        // A voice memo stopped by this Talk tap lets go of its recorder first, too.
        if (!AudioRelease.settled(RELEASE_WAIT_MS) || !MemoStop.released(RELEASE_WAIT_MS)) {
            throw IllegalStateException("The microphone is still closing.")
        }
    }

    /** Ends the turn's audio: the microphone, the answer, the call mode and the focus. Safe to call twice. */
    override fun stop() {
        stopCapture()
        stopPlayback()
        leaveCall()
    }

    // Playback

    override val isPlaying: Boolean
        get() {
            val playing = track ?: return false
            if (queuedBytes.get() > 0) return true
            val head = (playing.playbackHeadPosition.toLong() and 0xFFFF_FFFFL) - baseHead
            return writtenFrames.get() - head > 0
        }

    override fun play(pcm: ByteArray) {
        if (pcm.size < 2 || track == null) return
        queuedBytes.addAndGet(pcm.size.toLong())
        pieces.put(pcm)
    }

    /** Drops every queued piece of the answer now (barge-in). */
    override fun flush() {
        val playing = track ?: return
        playGeneration.incrementAndGet()
        pieces.clear()
        queuedBytes.set(0)
        runCatching {
            playing.pause()
            playing.flush()
            writtenFrames.set(0)
            baseHead = playing.playbackHeadPosition.toLong() and 0xFFFF_FFFFL
            playing.play()
        }
    }

    private fun startPlayback() {
        if (track != null) return
        val min = AudioTrack.getMinBufferSize(PcmFramer.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val created = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(PcmFramer.SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build(),
            )
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(maxOf(min, PcmFramer.SAMPLE_RATE / 5 * 2))
            .apply { record?.audioSessionId?.let { setSessionId(it) } }
            .build()
        if (created.state != AudioTrack.STATE_INITIALIZED) {
            created.release()
            return
        }
        created.play()
        track = created
        writtenFrames.set(0)
        baseHead = 0
        playGeneration.incrementAndGet()
        writer = Thread({ writeLoop(created) }, "persi-live-speaker").apply { start() }
    }

    private fun writeLoop(target: AudioTrack) {
        while (track === target) {
            val piece = try {
                pieces.poll(100, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                return
            } ?: continue
            val generation = playGeneration.get()
            // In 10 ms parts, so a flush (barge-in) stops the rest of this piece at once instead
            // of letting it land in the freshly flushed track.
            val wrote = LivePieceWriter.write(
                piece,
                LivePieceWriter.CHUNK_BYTES,
                current = { generation == playGeneration.get() && track === target },
                counted = { bytes -> writtenFrames.addAndGet(bytes / 2L) },
            ) { offset, length -> target.write(piece, offset, length) }
            // A flush already dropped this piece from the count.
            if (generation == playGeneration.get()) queuedBytes.updateAndGet { maxOf(0L, it - piece.size) }
            if (wrote == AudioTrack.ERROR_DEAD_OBJECT) {
                main.post { if (track === target) onStopped(LiveRoute.AUDIO_RESTARTED) }
                return
            }
        }
    }

    /**
     * The answer goes silent at once (the track pauses, which also frees a write in progress);
     * waiting for the writer and releasing the track run off the main thread.
     */
    private fun stopPlayback() {
        val playing = track ?: return
        track = null
        playGeneration.incrementAndGet()
        pieces.clear()
        queuedBytes.set(0)
        val thread = writer
        writer = null
        thread?.interrupt()
        runCatching { playing.pause() }
        AudioRelease.later {
            thread?.join(JOIN_MS)
            runCatching { playing.flush() }
            runCatching { playing.release() }
        }
    }

    // Call mode, focus and route

    private fun enterCall() {
        val manager = audio ?: return
        if (routed) return
        routed = true
        savedMode = manager.mode
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            .setWillPauseWhenDucked(false)
            // A call or another app taking the audio ends the turn and says so, as an interruption
            // stops the iPhone's audio session.
            .setOnAudioFocusChangeListener({ change ->
                if (routed && LiveEcho.focusEndsTurn(change)) onStopped(LiveRoute.AUDIO_TAKEN)
            }, main)
            .build()
        if (manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) focus = request
        runCatching { manager.mode = AudioManager.MODE_IN_COMMUNICATION }
        route()
        val callback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) = routeChanged()
            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) = routeChanged()
        }
        devices = callback
        manager.registerAudioDeviceCallback(callback, main)
    }

    /**
     * A device came or went: the route is chosen again. A microphone that stopped with it ends
     * the turn with the iPhone's words, so the screen never says "Listening" with nothing heard.
     */
    private fun routeChanged() {
        if (!routed) return
        route()
        val source = record ?: return
        if (source.recordingState != AudioRecord.RECORDSTATE_RECORDING) onStopped(LiveRoute.ROUTE_CHANGED)
    }

    @Suppress("DEPRECATION")
    private fun route() {
        val manager = audio ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val available = manager.availableCommunicationDevices
            val chosen = LiveRoute.pick(available.mapNotNull { routeOf(it.type) }) ?: return
            val device = available.firstOrNull { routeOf(it.type) == chosen } ?: return
            if (manager.communicationDevice?.id != device.id) runCatching { manager.setCommunicationDevice(device) }
        } else {
            val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).mapNotNull { routeOf(it.type) }
            when (LiveRoute.pick(outputs)) {
                LiveRoute.BluetoothHeadset, LiveRoute.HearingAid -> {
                    manager.isSpeakerphoneOn = false
                    runCatching { manager.startBluetoothSco() }
                    manager.isBluetoothScoOn = true
                }
                LiveRoute.WiredHeadset, LiveRoute.UsbHeadset, LiveRoute.Earpiece -> {
                    if (manager.isBluetoothScoOn) runCatching { manager.stopBluetoothSco() }
                    manager.isBluetoothScoOn = false
                    manager.isSpeakerphoneOn = false
                }
                LiveRoute.Speaker, null -> {
                    if (manager.isBluetoothScoOn) runCatching { manager.stopBluetoothSco() }
                    manager.isBluetoothScoOn = false
                    manager.isSpeakerphoneOn = true
                }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun leaveCall() {
        val manager = audio ?: return
        if (!routed) return
        routed = false
        devices?.let { manager.unregisterAudioDeviceCallback(it) }
        devices = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { manager.clearCommunicationDevice() }
        } else {
            if (manager.isBluetoothScoOn) runCatching { manager.stopBluetoothSco() }
            manager.isBluetoothScoOn = false
            manager.isSpeakerphoneOn = false
        }
        runCatching { manager.mode = savedMode }
        focus?.let { manager.abandonAudioFocusRequest(it) }
        focus = null
    }

    private fun routeOf(type: Int): LiveRoute? = when (type) {
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER -> LiveRoute.BluetoothHeadset
        AudioDeviceInfo.TYPE_HEARING_AID -> LiveRoute.HearingAid
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> LiveRoute.WiredHeadset
        AudioDeviceInfo.TYPE_USB_HEADSET -> LiveRoute.UsbHeadset
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> LiveRoute.Speaker
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> LiveRoute.Earpiece
        else -> null
    }

    private companion object {
        const val TAG = "PersiLive"

        /** How long the release waits for the reader or the writer to finish. */
        const val JOIN_MS = 200L

        /** How long a new microphone waits, suspended, for one still closing. */
        const val RELEASE_WAIT_MS = 2_000L
    }
}

/**
 * Lets the phone's audio objects go off the main thread (review round 2, R9): one worker, so
 * releases run in the order they were asked for, and [await] lets a new microphone wait until
 * the last one closed.
 */
object AudioRelease {
    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor { work ->
        Thread(work, "persi-audio-release").apply { isDaemon = true }
    }

    /** Runs [work] on the release worker; a throw there is dropped, as the object is gone anyway. */
    fun later(work: () -> Unit) {
        worker.execute { runCatching(work) }
    }

    /** Waits up to [ms] for the releases asked for so far. Blocks: never call it on the main thread. */
    fun await(ms: Long) {
        runCatching { worker.submit {}.get(ms, TimeUnit.MILLISECONDS) }
    }

    /** Suspends, without blocking, up to [ms] for the releases asked for so far; false if they took longer. */
    suspend fun settled(ms: Long): Boolean {
        val done = kotlinx.coroutines.CompletableDeferred<Unit>()
        worker.execute { done.complete(Unit) }
        return kotlinx.coroutines.withTimeoutOrNull(ms) { done.await() } != null
    }
}

/** Resampling for a phone that records only at 48 kHz. Pure, so it is unit tested. */
object LiveResample {
    /** 48 kHz to 24 kHz: the mean of each pair, which also keeps aliasing down. A trailing odd sample is dropped. */
    fun halve(samples: ShortArray, count: Int = samples.size): ShortArray = ShortArray(count / 2) {
        ((samples[2 * it].toInt() + samples[2 * it + 1].toInt()) / 2).toShort()
    }
}

/** Pure rules for a live turn's audio, unit tested. */
object LiveEcho {
    /**
     * Whether the turn may run: an echo canceler the phone offers must be on. Where the phone
     * offers none, the `VOICE_COMMUNICATION` capture is the phone's own echo-cancelled call path.
     */
    fun mayRun(offered: Boolean, enabled: Boolean): Boolean = !offered || enabled

    /** Losing the audio for good or for a while (a call, another call app) ends the turn; ducking does not. */
    fun focusEndsTurn(focusChange: Int): Boolean =
        focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
}

/** Writes one piece of the reply in small parts, so a flush stops what is left of it. */
object LivePieceWriter {
    /** 10 ms of 24 kHz mono 16-bit audio. */
    const val CHUNK_BYTES = 480

    /**
     * Writes [piece] in [chunk]-byte parts while [current] holds, telling [counted] the bytes
     * written while it still held. Returns the bytes written, or the track's negative error.
     */
    fun write(piece: ByteArray, chunk: Int, current: () -> Boolean, counted: (Int) -> Unit, write: (offset: Int, length: Int) -> Int): Int {
        var offset = 0
        while (offset < piece.size && current()) {
            val wrote = write(offset, minOf(chunk, piece.size - offset))
            if (wrote < 0) return wrote
            if (wrote == 0) break
            if (current()) counted(wrote)
            offset += wrote
        }
        return offset
    }
}
