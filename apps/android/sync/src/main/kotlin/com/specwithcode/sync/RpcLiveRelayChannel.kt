package com.specwithcode.sync

import com.specwithcode.transport.TransportException
import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSendInput
import com.specwithcode.wire.LiveSendResult
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRef
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveUplink
import com.specwithcode.wire.ServerError
import com.specwithcode.wire.VoiceConverseError
import com.specwithcode.wire.VoiceLockedPhone
import com.specwithcode.wire.VoiceMethod
import com.specwithcode.wire.WireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonElement

/**
 * The voice calls on one computer, as the live relay uses them. [call] throws [ServerError] for a
 * refusal and [TransportException] for a connection problem; [stream] fails the same ways while
 * it is collected. [LiveEngine.voiceRpc] is the machine's; tests script a fake.
 */
interface VoiceRpc {
    suspend fun call(method: String, payload: JsonElement): JsonElement
    fun stream(method: String, payload: JsonElement): Flow<JsonElement>
}

/**
 * [LiveRelayChannel] over the machine's voice calls (1690 contract 4.3): `voice.liveStart`, then
 * `voice.liveStream` at once, uplink batched into `voice.liveSend` with one call in flight, and
 * `close` to hang up. Port of the iOS `RpcLiveRelayChannel`. Call it from one thread; its work
 * runs in [scope] on that thread. [now] is a monotonic clock in milliseconds.
 */
class RpcLiveRelayChannel(
    private val rpc: VoiceRpc,
    private val scope: CoroutineScope,
    private val timing: Timing = Timing(),
    private val now: () -> Long,
    private val sleep: suspend (Long) -> Unit = { delay(it) },
) : LiveRelayChannel {
    data class Timing(
        /** Frames per `voice.liveSend` when the line keeps up (100 ms). */
        val batch: Int = 5,
        /** A short batch goes up after this long anyway. */
        val flushAfterMs: Long = 100,
        /** The machine keeps a session this long for a lost phone. */
        val graceMs: Long = 20_000,
        val retryDelayMs: Long = 250,
        /** Audio held while the line is down; older frames are dropped first. */
        val maxQueued: Int = 250,
    )

    /** Ends the follow loop once the stream said the session ended. */
    private class StreamEnded : Exception()

    private var sessionId: String? = null
    private var onMessage: ((LiveDownlink) -> Unit)? = null
    private val queue = ArrayList<LiveUplink>()
    private var sending = false
    private var flush: Job? = null
    private var listen: Job? = null
    private var ended = false
    private var closing = false

    override suspend fun open(request: LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): LiveSessionInfo {
        val info = try {
            startRetrying(request)
        } catch (e: ServerError) {
            throw LiveUnavailableException(cause(e))
        } catch (_: TransportException.NeedsRepair) {
            // A login the machine refused, or none saved.
            throw LiveUnavailableException(LiveUnavailable.NeedsUnlock)
        }
        sessionId = info.sessionId
        this.onMessage = onMessage
        ended = false
        closing = false
        listen = scope.launch { follow(info.sessionId) }
        return info
    }

    override fun send(message: LiveUplink) {
        val id = sessionId ?: return
        if (ended || closing) return
        if (message == LiveUplink.Close) {
            // A hang-up: audio still waiting here is dropped, and a batch in flight is not tried
            // again, so nothing said is sent after Stop. The close goes up alone.
            closing = true
            queue.clear()
            flush?.cancel()
            flush = null
            queue.add(message)
            return pump()
        }
        if (message == LiveUplink.Interrupt) {
            // Ahead of queued audio, and never behind a send in flight (1886 AC-04).
            if (sending) return sendInterrupt(id)
            queue.add(0, message)
        } else {
            queue.add(message)
        }
        trim()
        pump()
    }

    /**
     * An interrupt on its own call while audio is in flight. One that fails is tried again only
     * while it is still about the same reply: a late one would stop the answer that came after.
     */
    private fun sendInterrupt(id: String) {
        val asked = now()
        scope.launch {
            try {
                rpc.call(VoiceMethod.LIVE_SEND, encode(LiveSendInput(id, listOf(LiveUplink.Interrupt))))
            } catch (e: CancellationException) {
                if (!isActive) throw e
                if (sessionId != id || ended || closing) return@launch
                endAfterCancellation()
            } catch (e: ServerError) {
                if (sessionId != id || ended || closing) return@launch
                deliver(LiveDownlink.Ended(cause(e).rawValue))
            } catch (_: TransportException.NeedsRepair) {
                if (sessionId != id || ended || closing) return@launch
                deliver(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue))
            } catch (_: Exception) {
                if (sessionId != id || ended || closing) return@launch
                if (now() - asked >= INTERRUPT_RETRY_WINDOW_MS) return@launch
                queue.add(0, LiveUplink.Interrupt)
                pump()
            }
        }
    }

    override fun cancel() = finish()

    // Start

    /** A retry with the same `turnId` returns the session already open. */
    private suspend fun startRetrying(request: LiveSessionRequest): LiveSessionInfo {
        val deadline = now() + timing.graceMs
        while (true) {
            // A start its caller gave up is not sent again: a late one reaching the machine would
            // end the session a newer start opened (1742).
            currentCoroutineContext().ensureActive()
            try {
                val result = rpc.call(VoiceMethod.LIVE_START, WireJson.encodeToJsonElement(LiveSessionRequest.serializer(), request))
                return WireJson.decodeFromJsonElement(LiveSessionInfo.serializer(), result)
            } catch (e: TransportException) {
                if (now() >= deadline || !isTransient(e)) throw e
                sleep(timing.retryDelayMs)
            }
        }
    }

    // Downlink

    /** Follows the stream and subscribes again within the grace window after a drop. */
    private suspend fun follow(id: String) {
        var droppedAt: Long? = null
        while (currentCoroutineContext().isActive && !ended) {
            try {
                rpc.stream(VoiceMethod.LIVE_STREAM, WireJson.encodeToJsonElement(LiveSessionRef.serializer(), LiveSessionRef(id))).collect { value ->
                    droppedAt = null
                    val message = runCatching { WireJson.decodeFromJsonElement(LiveDownlink.serializer(), value) }.getOrNull() ?: return@collect
                    deliver(message)
                    if (message is LiveDownlink.Ended) throw StreamEnded()
                }
            } catch (_: StreamEnded) {
                return
            } catch (e: CancellationException) {
                // A revoked login can cancel the stream without cancelling this loop. In silence
                // there may never be an upload to end capture.
                if (!currentCoroutineContext().isActive || ended || sessionId != id) return
                return endAfterCancellation()
            } catch (e: ServerError) {
                // `not-found` and refusals are final: the session is gone for this phone.
                return deliver(LiveDownlink.Ended(cause(e).rawValue))
            } catch (_: TransportException.NeedsRepair) {
                // The machine refused the login on reconnect: a removed phone.
                return deliver(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue))
            } catch (_: Exception) {
                // A drop: subscribed again below, within the grace window.
            }
            if (!currentCoroutineContext().isActive || ended) return
            val start = droppedAt ?: now()
            droppedAt = start
            if (now() - start >= timing.graceMs) return deliver(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue))
            try {
                sleep(timing.retryDelayMs)
            } catch (_: CancellationException) {
                return
            }
        }
    }

    private fun deliver(message: LiveDownlink) {
        if (ended) return
        if (message is LiveDownlink.Ended) {
            val handler = onMessage
            finish()
            handler?.invoke(message)
            return
        }
        onMessage?.invoke(message)
    }

    // Uplink

    private fun pump() {
        if (sending || sessionId == null || queue.isEmpty()) return
        val urgent = queue.any { it !is LiveUplink.Audio }
        if (!urgent && queue.size < timing.batch) {
            if (flush == null) {
                flush = scope.launch {
                    sleep(timing.flushAfterMs)
                    flush = null
                    sendNow()
                }
            }
            return
        }
        sendNow()
    }

    private fun sendNow() {
        val id = sessionId ?: return
        if (sending || ended || queue.isEmpty()) return
        flush?.cancel()
        flush = null
        val batch = queue.take(VoiceMethod.SEND_MAX)
        repeat(batch.size) { queue.removeAt(0) }
        sending = true
        // In the channel's scope: a hang-up's `close` still goes up after the turn lets go.
        scope.launch { sendBatch(batch, id) }
    }

    /**
     * One `voice.liveSend`, sent again after a transient failure (the machine drops seqs it
     * already has) until the grace window runs out.
     */
    private suspend fun sendBatch(batch: List<LiveUplink>, id: String) {
        val started = now()
        while (true) {
            try {
                val result = WireJson.decodeFromJsonElement(LiveSendResult.serializer(), rpc.call(VoiceMethod.LIVE_SEND, encode(LiveSendInput(id, batch))))
                sending = false
                if (sessionId != id) return
                if (LiveUplink.Close in batch) return finish()
                queue.removeAll { it is LiveUplink.Audio && it.seq < result.nextSeq }
                return pump()
            } catch (e: CancellationException) {
                // A released login cannot recover: never spend the grace window retrying it, and
                // end any turn still capturing audio.
                sending = false
                if (!currentCoroutineContext().isActive) throw e
                if (sessionId != id) return
                return endAfterCancellation()
            } catch (e: ServerError) {
                sending = false
                if (sessionId != id) return
                if (LiveUplink.Close in batch) return finish()
                return deliver(LiveDownlink.Ended(cause(e).rawValue))
            } catch (_: TransportException.NeedsRepair) {
                sending = false
                if (sessionId != id) return
                return deliver(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue))
            } catch (_: Exception) {
                if (sessionId != id || ended) {
                    sending = false
                    return
                }
                // Hung up meanwhile: media is not tried again; the close waiting behind it goes.
                if (closing && LiveUplink.Close !in batch) {
                    sending = false
                    return pump()
                }
                if (now() - started >= timing.graceMs) {
                    sending = false
                    return deliver(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue))
                }
                try {
                    sleep(timing.retryDelayMs)
                } catch (e: CancellationException) {
                    sending = false
                    throw e
                }
                if (sessionId != id || ended) {
                    sending = false
                    return
                }
                if (closing && LiveUplink.Close !in batch) {
                    sending = false
                    return pump()
                }
            }
        }
    }

    /** Keeps the newest audio while the line is down; control messages stay. */
    private fun trim() {
        var excess = queue.size - timing.maxQueued
        if (excess <= 0) return
        val each = queue.iterator()
        while (excess > 0 && each.hasNext()) {
            if (each.next() is LiveUplink.Audio) {
                each.remove()
                excess -= 1
            }
        }
    }

    private fun endAfterCancellation() {
        if (closing) return finish()
        deliver(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue))
    }

    private fun finish() {
        ended = true
        sessionId = null
        onMessage = null
        queue.clear()
        flush?.cancel()
        flush = null
        listen?.cancel()
        listen = null
    }

    private fun encode(input: LiveSendInput): JsonElement = WireJson.encodeToJsonElement(LiveSendInput.serializer(), input)

    companion object {
        const val INTERRUPT_RETRY_WINDOW_MS = 1_000L

        /** Sleeps in tests that should not wait: a yield for anything under an hour. */
        val yieldUnderAnHour: suspend (Long) -> Unit = { ms -> if (ms >= 3_600_000) delay(ms) else yield() }

        /**
         * Why a refused call ends the turn. The owner's locked-phone switch reads as
         * [LiveUnavailable.LockedOff]; any other refusal of the login (a removed phone) as
         * [LiveUnavailable.NeedsUnlock].
         */
        fun cause(error: ServerError): LiveUnavailable {
            if (VoiceLockedPhone.isSwitchedOff(error)) return LiveUnavailable.LockedOff
            VoiceConverseError.from(error)?.let { return it.unavailable }
            if (error.kind is ServerError.Kind.Authorization) return LiveUnavailable.NeedsUnlock
            return LiveUnavailable.Unreachable
        }

        fun isTransient(error: TransportException): Boolean =
            error is TransportException.Closed || error is TransportException.TimedOut || error is TransportException.Unreachable
    }
}
