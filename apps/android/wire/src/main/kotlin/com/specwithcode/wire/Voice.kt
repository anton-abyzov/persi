package com.specwithcode.wire

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.Base64
import java.util.Locale

// Voice for Persi on the phone. The computer owns the GPT-Live WebSocket and relays audio over
// the paired connection. Source of truth: `packages/contracts/src/voice.ts` and
// `voiceMethods.ts`. Both sides decode the same fixtures (`voice.*.json`, copied from
// `packages/contracts/src/voice.fixtures/`).
//
// Audio is 24 kHz mono 16-bit little-endian PCM, base64 (standard, padded). Uplink frames are
// 20 ms; downlink pieces vary, up to 100 ms.

/** The voice calls on the machine socket. Ids keep `percy`; people read Persi. */
object VoiceMethod {
    const val SYNTHESIZE = "voice.synthesize"

    /** One finished built-in utterance to ElevenLabs Scribe on the computer. */
    const val TRANSCRIBE = "voice.transcribe"
    const val ASK = "voice.ask"
    const val REPLY = "voice.reply"
    const val LIVE_START = "voice.liveStart"

    /** A stream of [LiveDownlink]; every other voice call is unary. */
    const val LIVE_STREAM = "voice.liveStream"
    const val LIVE_SEND = "voice.liveSend"
    const val LIVE_END = "voice.liveEnd"
    const val STATUS = "voice.status"

    /** At most this many uplink messages per `voice.liveSend`. */
    const val SEND_MAX = 25

    /** True for the one voice call that answers with a stream of chunks. */
    fun isStream(tag: String): Boolean = tag == LIVE_STREAM
}

/** Bytes as standard padded base64. Anything else fails the decode. */
object Base64BytesSerializer : KSerializer<ByteArray> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("Base64Bytes", PrimitiveKind.STRING)

    override fun deserialize(decoder: Decoder): ByteArray = decodeBase64(decoder.decodeString())

    override fun serialize(encoder: Encoder, value: ByteArray) = encoder.encodeString(Base64.getEncoder().encodeToString(value))

    fun decodeBase64(text: String): ByteArray = try {
        // Padded only, as Foundation and the server read it; the JVM decoder alone accepts "AA".
        if (text.length % 4 != 0) throw IllegalArgumentException("unpadded base64")
        Base64.getDecoder().decode(text)
    } catch (e: IllegalArgumentException) {
        throw WireDecodingException("pcm is not base64", e)
    }
}

/** MP3 bytes decoded directly from the server's base64 reply. */
@Serializable
class VoiceSynthesizeResult(@Serializable(with = Base64BytesSerializer::class) val audio: ByteArray)

/**
 * `voice.transcribe`: one utterance, 16 kHz mono 16-bit little-endian PCM, from 100 ms to 60 s,
 * as standard padded base64.
 */
@Serializable
class VoiceTranscribeRequest(
    @Serializable(with = Base64BytesSerializer::class) val pcm: ByteArray,
    /** The recognizer's locale; the computer sends only its language. */
    val language: String? = null,
) {
    override fun equals(other: Any?): Boolean = other is VoiceTranscribeRequest && other.pcm.contentEquals(pcm) && other.language == language
    override fun hashCode(): Int = pcm.contentHashCode() * 31 + language.hashCode()

    companion object {
        const val MIN_BYTES = 3_200
        const val MAX_BYTES = 60 * 16_000 * 2
    }
}

/** What Scribe heard, and the language it heard it in. */
@Serializable
data class VoiceTranscribeResult(val text: String, val language: String? = null)

/** Why GPT-Live cannot run a turn now. Each one falls back to built-in voice. */
enum class LiveUnavailable(val rawValue: String) {
    NotSetUp("notSetUp"),
    PhoneUnreachable("phoneUnreachable"),
    PhoneIncompatible("phoneIncompatible"),
    Unreachable("unreachable"),
    SpendLimit("spendLimit"),
    SessionLimit("sessionLimit"),
    Unsupported("unsupported"),

    /** The owner turned locked-phone voice off on the computer. */
    LockedOff("lockedOff"),

    /** The phone is locked and has no voice login to use. */
    NeedsUnlock("needsUnlock"),

    /** The phone is locked and Talk while locked is off on it. */
    LockedDisabled("lockedDisabled"),

    /** The system ended the phone's background time during a live session; a new one may start at once. */
    PhoneSuspended("phoneSuspended"),
    ;

    /** A limit the computer stopped the session at; the phone says so itself. */
    val isLimit: Boolean get() = this == SpendLimit || this == SessionLimit

    companion object {
        fun fromRaw(raw: String): LiveUnavailable? = entries.firstOrNull { it.rawValue == raw }

        /**
         * The `ended` reason as a cause; null is a normal end. Tolerates both the camel-case and
         * the dashed spellings of the limit reasons.
         */
        fun ended(reason: String?): LiveUnavailable? = when (reason) {
            null -> null
            "spendLimit", "spend-limit", "monthlyCap", "monthly-cap" -> SpendLimit
            "timeLimit", "time-limit", "sessionLimit", "session-limit" -> SessionLimit
            "lockedOff", "locked-off", "lockedPhoneOff", "locked-phone-off", "switchedOff", "switched-off" -> LockedOff
            "phone", "idle", "closed", "normal" -> null
            else -> fromRaw(reason) ?: Unreachable
        }
    }
}

@Serializable
enum class VoiceSurface {
    @SerialName("phone") Phone,
    @SerialName("carplay") Carplay,
    @SerialName("siri") Siri,
    @SerialName("watch") Watch,
}

/** `voice.liveStart`. The same [turnId] on a retry returns the session already open. */
@Serializable
data class LiveSessionRequest(
    /** 8 to 64 of `A-Za-z0-9_-`; see [isValidTurnId]. */
    val turnId: String,
    val locale: String? = null,
    val surface: VoiceSurface? = null,
    /** A [LiveVoice.id]; null, unknown or not usable now is the computer's default. */
    val voice: String? = null,
) {
    companion object {
        private val TURN_ID = Regex("^[A-Za-z0-9_-]{8,64}$")

        fun isValidTurnId(turnId: String): Boolean = TURN_ID.matches(turnId)
    }
}

/**
 * A voice a live session can speak in: `gpt:<name>` for GPT-Live's own voices,
 * `elevenlabs:<id>` for a voice in the owner's ElevenLabs account.
 */
@Serializable(with = LiveVoiceSerializer::class)
data class LiveVoice(
    val id: String,
    val name: String,
    val provider: Provider,
    val description: String? = null,
) {
    @Serializable
    enum class Provider {
        @SerialName("gptLive") GptLive,
        @SerialName("elevenLabs") ElevenLabs,
    }

    companion object {
        /** The computer's default when nothing is chosen. */
        const val DEFAULT_ID = "gpt:marin"
    }
}

object LiveVoiceSerializer : ObjectSerializer<LiveVoice>("LiveVoice") {
    // A provider this phone does not know yet reads as GPT-Live, never as a failure.
    override fun JsonReader.read() = LiveVoice(
        id = string("id"),
        name = string("name"),
        provider = lenient<LiveVoice.Provider>("provider") ?: LiveVoice.Provider.GptLive,
        description = optString("description"),
    )

    override fun JsonWriter.write(value: LiveVoice) {
        put("id", value.id)
        put("name", value.name)
        put("provider", value.provider)
        put("description", value.description)
    }
}

/** `voice.liveStart`'s answer. */
@Serializable
data class LiveSessionInfo(
    val sessionId: String,
    val secondsLeft: Int,
    /** The next uplink seq the computer expects: 0 for a new session. */
    val nextSeq: Int = 0,
    val endsAt: String? = null,
    val monthlySpentUsd: Double? = null,
    val monthlyCapUsd: Double? = null,
    /** The voice the session speaks in; null from an older computer. */
    val voice: String? = null,
)

/** Phone to computer, inside `voice.liveSend`. Single-key JSON: `{"audio":{...}}`, `{"interrupt":{}}`, `{"close":{}}`. */
@Serializable(with = LiveUplinkSerializer::class)
sealed interface LiveUplink {
    /**
     * One 20 ms microphone frame. Seqs count from 0 per session; the computer drops any below
     * the next it expects, so a resent batch is harmless.
     */
    class Audio(val seq: Int, val pcm: ByteArray) : LiveUplink {
        override fun equals(other: Any?): Boolean = other is Audio && other.seq == seq && other.pcm.contentEquals(pcm)
        override fun hashCode(): Int = seq * 31 + pcm.contentHashCode()
        override fun toString(): String = "Audio(seq=$seq, bytes=${pcm.size})"
    }

    /** The driver spoke over the answer. */
    data object Interrupt : LiveUplink
    data object Close : LiveUplink
}

/** Computer to phone, on `voice.liveStream`. [Ended] is always last. */
@Serializable(with = LiveDownlinkSerializer::class)
sealed interface LiveDownlink {
    class Audio(val pcm: ByteArray) : LiveDownlink {
        override fun equals(other: Any?): Boolean = other is Audio && other.pcm.contentEquals(pcm)
        override fun hashCode(): Int = pcm.contentHashCode()
        override fun toString(): String = "Audio(bytes=${pcm.size})"
    }

    data object SpeechStarted : LiveDownlink
    data class Heard(val text: String) : LiveDownlink

    /** The computer dropped the reply it was sending: audio after this is a new reply. Older computers never send it. */
    data object Interrupted : LiveDownlink

    /**
     * The audio after this is in this voice (`gpt:<name>` or `elevenlabs:<id>`), sent when it
     * changes. Older computers never send it.
     */
    data class Voice(val id: String) : LiveDownlink

    /** A null [reason] is a normal end; otherwise a [LiveUnavailable] raw value. */
    data class Ended(val reason: String? = null) : LiveDownlink
}

/** Every key a voice message can carry; any other key is metadata from a newer computer and is ignored. */
private val CASE_KEYS = setOf("audio", "interrupt", "close", "speechStarted", "heard", "interrupted", "voice", "ended")

/**
 * The one known key of a voice message and its value, or a decode error for none or several.
 * Unknown keys are ignored, as on iPhone, and a case without fields may carry any value.
 */
private fun JsonObject.onlyCase(): Pair<String, JsonElement> {
    val known = keys.filter { it in CASE_KEYS }
    if (known.size != 1) throw WireDecodingException("expected one voice message key, got ${keys.toList()}")
    val key = known.single()
    return key to getValue(key)
}

/** The fields of a case that has some. */
private fun JsonElement.fields(key: String): JsonObject = this as? JsonObject ?: throw WireDecodingException("Expected an object for $key")

private fun JsonReader.pcm(): ByteArray = Base64BytesSerializer.decodeBase64(string("pcm"))

private fun base64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

private val EMPTY = JsonObject(emptyMap())

object LiveUplinkSerializer : ElementSerializer<LiveUplink>("LiveUplink") {
    override fun read(element: JsonElement, json: Json): LiveUplink {
        val obj = element as? JsonObject ?: throw WireDecodingException("Expected an object for LiveUplink")
        val (key, body) = obj.onlyCase()
        return when (key) {
            "audio" -> JsonReader(body.fields(key), json).run { LiveUplink.Audio(int("seq"), pcm()) }
            "interrupt" -> LiveUplink.Interrupt
            "close" -> LiveUplink.Close
            else -> throw WireDecodingException("not an uplink message: $key")
        }
    }

    override fun write(value: LiveUplink, json: Json): JsonElement = when (value) {
        is LiveUplink.Audio -> JsonObject(
            mapOf("audio" to JsonWriter(json).apply { put("seq", value.seq); put("pcm", base64(value.pcm)) }.build()),
        )
        LiveUplink.Interrupt -> JsonObject(mapOf("interrupt" to EMPTY))
        LiveUplink.Close -> JsonObject(mapOf("close" to EMPTY))
    }
}

object LiveDownlinkSerializer : ElementSerializer<LiveDownlink>("LiveDownlink") {
    override fun read(element: JsonElement, json: Json): LiveDownlink {
        val obj = element as? JsonObject ?: throw WireDecodingException("Expected an object for LiveDownlink")
        val (key, body) = obj.onlyCase()
        val reader by lazy { JsonReader(body.fields(key), json) }
        return when (key) {
            "audio" -> LiveDownlink.Audio(reader.pcm())
            "speechStarted" -> LiveDownlink.SpeechStarted
            "interrupted" -> LiveDownlink.Interrupted
            "heard" -> LiveDownlink.Heard(reader.string("text"))
            "voice" -> LiveDownlink.Voice(reader.string("id"))
            "ended" -> LiveDownlink.Ended(reader.optString("reason"))
            else -> throw WireDecodingException("not a downlink message: $key")
        }
    }

    override fun write(value: LiveDownlink, json: Json): JsonElement {
        fun one(key: String, build: JsonWriter.() -> Unit = {}) = JsonObject(mapOf(key to JsonWriter(json).apply(build).build()))
        return when (value) {
            is LiveDownlink.Audio -> one("audio") { put("pcm", base64(value.pcm)) }
            LiveDownlink.SpeechStarted -> one("speechStarted")
            LiveDownlink.Interrupted -> one("interrupted")
            is LiveDownlink.Heard -> one("heard") { put("text", value.text) }
            is LiveDownlink.Voice -> one("voice") { put("id", value.id) }
            is LiveDownlink.Ended -> one("ended") { put("reason", value.reason) }
        }
    }
}

/** `voice.liveStream` and `voice.liveEnd` payload. */
@Serializable
data class LiveSessionRef(val sessionId: String)

/** `voice.liveSend` payload: at most [VoiceMethod.SEND_MAX] messages. */
@Serializable
data class LiveSendInput(val sessionId: String, val messages: List<LiveUplink>)

@Serializable
data class LiveSendResult(val nextSeq: Int)

@Serializable
data class LiveEndResult(
    val spentUsd: Double,
    /** phone, idle, session-limit, monthly-cap, openai, locked-phone-off or error. */
    val endedBy: String,
)

/** Spend on GPT-Live this month, as the computer counts it. */
data class VoiceSpend(val usedCents: Int, val limitCents: Int) {
    /** "$1.25 of $10.00 this month". */
    val label: String get() = "${dollars(usedCents)} of ${dollars(limitCents)} this month"

    companion object {
        fun of(usedUsd: Double, limitUsd: Double): VoiceSpend =
            VoiceSpend(Math.round(usedUsd * 100).toInt(), Math.round(limitUsd * 100).toInt())

        private fun dollars(cents: Int): String = String.format(Locale.US, "$%d.%02d", cents / 100, cents % 100)
    }
}

/** `voice.status`: what the computer can do for the phone's voice now. The phone's settings follow it. */
@Serializable
data class VoiceStatus(
    val liveKeySaved: Boolean,
    val liveAvailable: Boolean,
    /** Why live is not available, in words, when it is not. */
    val unavailable: String? = null,
    val monthlySpentUsd: Double = 0.0,
    val monthlyCapUsd: Double = 0.0,
    val sessionLimitMinutes: Double = 0.0,
    /** The computer mints voice-only logins for a locked phone (owner's switch, default off). */
    val lockedPhoneVoice: Boolean,
    /** ready, off, missing or not-started. */
    val percy: String = "ready",
    /** Voices a live session can use, GPT-Live's first; null from an older computer. */
    val voices: List<LiveVoice>? = null,
    /** The computer can run `voice.transcribe`; null from an older one. */
    val transcribeAvailable: Boolean? = null,
) {
    val gptLiveReady: Boolean get() = liveAvailable
    val lockedPhoneReady: Boolean get() = lockedPhoneVoice

    /** Null when no cap is set. */
    val spend: VoiceSpend? get() = if (monthlyCapUsd > 0) VoiceSpend.of(monthlySpentUsd, monthlyCapUsd) else null

    /** Why GPT-Live would fall back, for the spoken notice. */
    val gptLiveProblem: LiveUnavailable?
        get() = when {
            liveAvailable -> null
            !liveKeySaved -> LiveUnavailable.NotSetUp
            monthlyCapUsd > 0 && monthlySpentUsd >= monthlyCapUsd -> LiveUnavailable.SpendLimit
            else -> LiveUnavailable.Unsupported
        }

    companion object {
        /** A computer without the voice calls. */
        val Unavailable = VoiceStatus(liveKeySaved = false, liveAvailable = false, lockedPhoneVoice = false, percy = "missing")
    }
}

/** A refusal from the voice calls. `fallback == "builtin"` means carry on with `voice.ask` and `voice.reply`. */
@Serializable
data class VoiceConverseError(
    val reason: String,
    val message: String,
    val fallback: String? = null,
) {
    /** The reason as the phone's fallback cause. */
    val unavailable: LiveUnavailable
        get() = when (reason) {
            "no-live-key" -> LiveUnavailable.NotSetUp
            "monthly-cap" -> LiveUnavailable.SpendLimit
            "upstream", "busy", "not-found", "update-hold" -> LiveUnavailable.Unreachable
            else -> LiveUnavailable.Unsupported
        }

    companion object {
        const val TAG = "VoiceConverseError"

        /** The refusal inside a failed call, if it is one. */
        fun from(error: ServerError): VoiceConverseError? {
            if (error.kind != ServerError.Kind.Other(TAG)) return null
            val reason = error.raw["reason"].stringValue ?: return null
            return VoiceConverseError(reason, error.raw["message"].stringValue ?: error.message, error.raw["fallback"].stringValue)
        }
    }
}

/** The text a locked-phone voice login gets while the owner's switch is off. */
object VoiceLockedPhone {
    const val SWITCHED_OFF = "Locked-phone voice is turned off on this machine."

    /**
     * True when a voice-only login was refused because the switch is off: stop retrying it
     * until the phone is unlocked, then use the full session.
     */
    fun isSwitchedOff(error: ServerError): Boolean =
        error.kind is ServerError.Kind.Authorization && error.message.startsWith(SWITCHED_OFF)
}

// MARK: - Built-in engine over the socket

@Serializable
data class VoiceAskInput(
    val utteranceId: String,
    val text: String,
    val surface: VoiceSurface,
    val language: String? = null,
)

@Serializable
data class VoiceAskResult(
    val requestId: String,
    /** started or queued. */
    val delivery: String,
)

@Serializable
data class VoiceReplyInput(
    val requestId: String,
    /** At most 25,000. */
    val waitMs: Int,
)

@Serializable
data class VoiceReplyResult(
    /** working, done, needs-you or failed. */
    val state: String,
    val spoken: String? = null,
    val more: Boolean = false,
)
