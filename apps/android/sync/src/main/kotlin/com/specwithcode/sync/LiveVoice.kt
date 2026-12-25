package com.specwithcode.sync

import com.specwithcode.transport.call
import com.specwithcode.wire.EmptyInput
import com.specwithcode.wire.ReplyVoiceEdit
import com.specwithcode.wire.ReplyVoiceSettings
import com.specwithcode.wire.RpcMethod
import com.specwithcode.wire.ServerError
import com.specwithcode.wire.ServerSettings
import com.specwithcode.wire.ServerSettingsPatch
import com.specwithcode.wire.UpdateServerSettingsInput
import com.specwithcode.wire.VoiceMethod
import com.specwithcode.wire.VoiceStatus
import com.specwithcode.wire.VoiceSynthesizeResult
import com.specwithcode.wire.VoiceTranscribeRequest
import com.specwithcode.wire.VoiceTranscribeResult
import com.specwithcode.wire.WireJson
import com.specwithcode.transport.TransportException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonElement
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject

// The voice calls on the live engine (1690, 1886): each one goes to the computer it names. The
// voice machine is chosen by `VoiceMachinePicker`; the reply voice stays on the seat that
// received the question (`EnginePersiLink.replyEnvironmentId`).

/**
 * `voice.status` on one computer. A refusal or an unreadable answer is [VoiceStatusAnswer.Failed]
 * (it reads as unavailable); a computer that cannot be reached is [VoiceStatusAnswer.None].
 */
internal suspend fun LiveEngine.readVoiceStatus(environmentId: String): VoiceStatusAnswer {
    val socket = try {
        sessions.awaitSocket(environmentId)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        return VoiceStatusAnswer.None
    }
    return try {
        val result = socket.call(VoiceMethod.STATUS, JsonObject(emptyMap()))
        VoiceStatusAnswer.Answered(WireJson.decodeFromJsonElement(VoiceStatus.serializer(), result))
    } catch (e: CancellationException) {
        throw e
    } catch (_: ServerError) {
        VoiceStatusAnswer.Failed
    } catch (_: SerializationException) {
        VoiceStatusAnswer.Failed
    } catch (_: IllegalArgumentException) {
        VoiceStatusAnswer.Failed
    } catch (_: Exception) {
        VoiceStatusAnswer.None
    }
}

/**
 * The computer's ElevenLabs reading of [text] as MP3: `server.getSettings`, then
 * `voice.synthesize` only when the computer reads replies in its own voice with a key saved.
 */
internal suspend fun LiveEngine.synthesizeOn(text: String, environmentId: String): ByteArray? =
    ComputerVoice.audio(
        text,
        unlocked = { true },
        settings = {
            sessions.withRetry(environmentId) { socket ->
                socket.call(RpcMethod.ServerGetSettings, EmptyInput(), EmptyInput.serializer(), ServerSettings.serializer())
            }
        },
        synthesize = { words ->
            val result = sessions.withRetry(environmentId) { socket ->
                socket.call(VoiceMethod.SYNTHESIZE, JsonObject(mapOf("text" to kotlinx.serialization.json.JsonPrimitive(words))))
            }
            try {
                WireJson.decodeFromJsonElement(VoiceSynthesizeResult.serializer(), result).audio
            } catch (_: SerializationException) {
                throw SyncError.UnreadableAnswer
            }
        },
    )

/** One utterance to the computer's Scribe (`voice.transcribe`): the words it heard. */
internal suspend fun LiveEngine.transcribeOn(request: VoiceTranscribeRequest, environmentId: String): String {
    val payload = WireJson.encodeToJsonElement(VoiceTranscribeRequest.serializer(), request)
    val result = sessions.withRetry(environmentId) { socket -> socket.call(VoiceMethod.TRANSCRIBE, payload) }
    return try {
        WireJson.decodeFromJsonElement(VoiceTranscribeResult.serializer(), result).text
    } catch (_: SerializationException) {
        throw SyncError.UnreadableAnswer
    }
}

/**
 * The voice calls on one machine's socket, for the live relay. A machine with no socket now
 * reads as unreachable, so the relay retries within its grace window; a refusal arrives as the
 * machine's [ServerError].
 */
internal class MachineVoiceRpc(private val engine: LiveEngine, private val environmentId: String) : VoiceRpc {
    private suspend fun socket(): com.specwithcode.transport.RpcSocket = try {
        engine.sessions.awaitSocket(environmentId)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        throw TransportException.Unreachable("Offline")
    }

    override suspend fun call(method: String, payload: JsonElement, proceed: () -> Boolean): JsonElement {
        val socket = socket()
        // Back on the caller's thread with a socket: the last moment to withdraw before the wire.
        // [RpcSocket.call] hands the request to the connection before it first suspends.
        if (!proceed()) throw VoiceRpc.Withdrawn()
        return socket.call(method, payload)
    }

    override fun stream(method: String, payload: JsonElement): Flow<JsonElement> = flow {
        socket().stream(method, payload).collect { values -> for (value in values) emit(value) }
    }
}

/** The machine's reply voice, from `server.getSettings`. */
internal suspend fun LiveEngine.readReplyVoice(machineId: String): ReplyVoiceSettings {
    val entry = withContext(engineDispatcher) { machines[machineId] } ?: throw SyncError.UnknownMachine
    val settings = try {
        sessions.withRetry(machineId) { socket ->
            socket.call(RpcMethod.ServerGetSettings, EmptyInput(), EmptyInput.serializer(), ServerSettings.serializer())
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
    return settings?.voice ?: throw SyncError.SendBlocked(ReplyVoiceText.readFailed(entry.label))
}

/**
 * One reply-voice edit, alone: `server.updateSettings {patch:{voice:{<field>}}}`. Changing the
 * provider or the voice never sends a key typed earlier.
 */
internal suspend fun LiveEngine.writeReplyVoice(edit: ReplyVoiceEdit, machineId: String): ReplyVoiceSettings {
    val entry = withContext(engineDispatcher) { machines[machineId] } ?: throw SyncError.UnknownMachine
    if (!withContext(engineDispatcher) { canOperate(entry) }) throw SyncError.SendBlocked(READ_ONLY_REASON)
    var generation = 0
    val updated = try {
        sessions.withRetry(machineId) { socket ->
            generation = settingsGenerationFor(entry, socket)
            socket.call(
                RpcMethod.ServerUpdateSettings,
                UpdateServerSettingsInput(ServerSettingsPatch(voice = edit)),
                UpdateServerSettingsInput.serializer(),
                ServerSettings.serializer(),
            )
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
    val voice = updated?.voice ?: throw SyncError.SendBlocked(ReplyVoiceText.updateFailed(entry.label))
    withContext(engineDispatcher) { settingsChanged(entry, updated, generation) }
    return voice
}

/** The reply voice editor's words. Port of the iOS `ReplyVoiceEditor` strings. */
object ReplyVoiceText {
    const val TITLE = "ElevenLabs voice for replies"
    const val REPLY_VOICE = "Reply voice"
    const val ELEVENLABS_VOICE = "ElevenLabs voice"
    const val KEY_SECTION = "ElevenLabs API key"

    fun readFailed(machine: String): String = "Could not read voice settings on ${machine.ifEmpty { "this computer" }}."

    fun updateFailed(machine: String): String =
        "Could not update voice settings on ${machine.ifEmpty { "this computer" }}. Reload to check what was saved."
}
