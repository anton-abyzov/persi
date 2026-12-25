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
    /**
     * One call. [proceed] is asked on the caller's thread once a socket is in hand, immediately
     * before the request goes on the wire; false sends nothing and throws [Withdrawn].
     */
    suspend fun call(method: String, payload: JsonElement, proceed: () -> Boolean = { true }): JsonElement
    fun stream(method: String, payload: JsonElement): Flow<JsonElement>

    /** A call its [call] `proceed` check withdrew before it reached the wire. */
    class Withdrawn : Exception("withdrawn before it was sent")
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

    /**
     * Set by the hang-up, the channel's one terminal state for media: from then on no audio or
     * interrupt reaches the wire, whatever was waiting, scheduled or retrying. Only the close goes.
     */
    private var closing = false

    /** The media batch in flight, cancelled at the hang-up unless its request is on the wire now. */
    private var media: Job? = null
    private var mediaOnWire = false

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
            // A hang-up: audio still waiting here is dropped, a batch still waiting for a socket
            // or a retry is cancelled, and every media call checks [closing] right before the
            // wire, so nothing said is sent after Stop. The close goes up alone, on its own call.
            closing = true
            queue.clear()
            flush?.cancel()
            flush = null
            if (!mediaOnWire) {
                media?.cancel()
                media = null
                sending = false
            }
            scope.launch { sendClose(id) }
            return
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
                rpc.call(VoiceMethod.LIVE_SEND, encode(LiveSendInput(id, listOf(LiveUplink.Interrupt)))) { mayMedia(id) }
            } catch (_: VoiceRpc.Withdrawn) {
                return@launch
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

    /** True while media for [id] may still go on the wire: the session is this one and nobody hung up. */
    private fun mayMedia(id: String): Boolean = sessionId == id && !ended && !closing

    private fun pump() {
        if (sending || closing || sessionId == null || queue.isEmpty()) return
        val urgent = queue.any { it !is LiveUplink.Audio }
        if (!urgent && queue.size < timing.batch) {
            if (flush == null) {
                flush = scope.launch {
                    sleep(timing.flushAfterMs)
                    flush = null
                    if (!closing) sendNow()
                }
            }
            return
        }
        sendNow()
    }

    private fun sendNow() {
        val id = sessionId ?: return
        if (sending || ended || closing || queue.isEmpty()) return
        flush?.cancel()
        flush = null
        val batch = queue.take(VoiceMethod.SEND_MAX)
        repeat(batch.size) { queue.removeAt(0) }
        sending = true
        media = scope.launch { sendBatch(batch, id) }
    }

    /**
     * One media `voice.liveSend`, sent again after a transient failure (the machine drops seqs it
     * already has) until the grace window runs out. Each attempt checks the hang-up right before
     * the wire, so a batch that waited for a socket through Stop is never sent.
     */
    private suspend fun sendBatch(batch: List<LiveUplink>, id: String) {
        val started = now()
        while (true) {
            if (!mayMedia(id)) return done()
            try {
                val answer = try {
                    rpc.call(VoiceMethod.LIVE_SEND, encode(LiveSendInput(id, batch))) { mayMedia(id).also { mediaOnWire = it } }
                } finally {
                    mediaOnWire = false
                }
                val result = WireJson.decodeFromJsonElement(LiveSendResult.serializer(), answer)
                done()
                if (!mayMedia(id)) return
                queue.removeAll { it is LiveUplink.Audio && it.seq < result.nextSeq }
                return pump()
            } catch (_: VoiceRpc.Withdrawn) {
                return done()
            } catch (e: CancellationException) {
                // A released login cannot recover: never spend the grace window retrying it, and
                // end any turn still capturing audio.
                if (!currentCoroutineContext().isActive) throw e
                done()
                if (sessionId != id || closing) return
                return endAfterCancellation()
            } catch (e: ServerError) {
                done()
                if (!mayMedia(id)) return
                return deliver(LiveDownlink.Ended(cause(e).rawValue))
            } catch (_: TransportException.NeedsRepair) {
                done()
                if (!mayMedia(id)) return
                return deliver(LiveDownlink.Ended(LiveUnavailable.NeedsUnlock.rawValue))
            } catch (_: Exception) {
                // Hung up meanwhile: media is not tried again.
                if (!mayMedia(id)) return done()
                if (now() - started >= timing.graceMs) {
                    done()
                    return deliver(LiveDownlink.Ended(LiveUnavailable.Unreachable.rawValue))
                }
                sleep(timing.retryDelayMs)
            }
        }
    }

    /** The media batch let go of the line. */
    private fun done() {
        sending = false
        media = null
    }

    /** The hang-up's `close`, alone, retried within the grace window; the channel ends after it. */
    private suspend fun sendClose(id: String) {
        val started = now()
        while (true) {
            try {
                rpc.call(VoiceMethod.LIVE_SEND, encode(LiveSendInput(id, listOf(LiveUplink.Close)))) { sessionId == id && !ended }
                return finish()
            } catch (_: VoiceRpc.Withdrawn) {
                return
            } catch (e: CancellationException) {
                if (!currentCoroutineContext().isActive) throw e
                if (sessionId != id) return
                return finish()
            } catch (_: ServerError) {
                if (sessionId == id) finish()
                return
            } catch (_: TransportException.NeedsRepair) {
                if (sessionId == id) finish()
                return
            } catch (_: Exception) {
                if (sessionId != id || ended) return
                if (now() - started >= timing.graceMs) return finish()
                sleep(timing.retryDelayMs)
                if (sessionId != id || ended) return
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
        if (!mediaOnWire) media?.cancel()
        media = null
        sending = false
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
