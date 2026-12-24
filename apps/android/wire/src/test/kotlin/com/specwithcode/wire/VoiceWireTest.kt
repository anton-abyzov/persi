package com.specwithcode.wire

import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.serializer
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The voice messages against the fixtures the server exports from
 * `packages/contracts/src/voice.fixtures/`, copied here as `voice.<name>.json` byte for byte.
 */
class VoiceWireTest {
    private val names = listOf(
        "ask.request", "ask.result", "downlink.audio", "downlink.ended", "downlink.ended.spend-limit",
        "downlink.ended.locked-phone-off", "downlink.heard", "downlink.speech-started", "live-end.request", "live-end.result",
        "live-end.result.locked-phone-off",
        "live-send.request", "live-send.result", "live-start.error.monthly-cap", "live-start.error.no-live-key",
        "live-start.request", "live-start.result", "live-stream.request", "reply.request", "reply.result",
        "status.result", "uplink.audio", "uplink.close", "uplink.interrupt",
        "live-start.request.voice", "live-start.result.voice", "status.result.voices", "downlink.voice",
        "status.result.transcribe", "transcribe.request", "transcribe.result", "transcribe.error.unavailable",
    )

    private inline fun <reified T> decode(name: String): T = Fixture.decode(serializer<T>(), "voice.$name.json")

    /** JSON numbers compare by value, as the server writes `10` where Kotlin writes `10.0`. */
    private fun normalized(value: JsonElement): JsonElement = when (value) {
        is JsonObject -> JsonObject(value.mapValues { normalized(it.value) })
        is JsonArray -> JsonArray(value.map(::normalized))
        is JsonNull -> value
        is JsonPrimitive -> if (value.isString) value else value.doubleOrNull?.let { JsonPrimitive(it) } ?: value
    }

    /** Encodes the decoded fixture and compares it with the fixture as JSON values. */
    private fun <T> roundTrips(serializer: KSerializer<T>, name: String): Boolean {
        val value = Fixture.decode(serializer, "voice.$name.json")
        return normalized(WireJson.encodeToJsonElement(serializer, value)) == normalized(Fixture.json("voice.$name.json"))
    }

    @Test fun everyServerFixtureIsHere() {
        names.forEach { Fixture.text("voice.$it.json") }
        assertEquals(32, names.size)
    }

    @Test fun uplinkDecodesAndEncodesUnchanged() {
        val audio = assertIs<LiveUplink.Audio>(decode<LiveUplink>("uplink.audio"))
        assertEquals(0, audio.seq)
        assertEquals(960, audio.pcm.size, "One 20 ms frame: 480 samples")
        assertEquals(LiveUplink.Interrupt, decode<LiveUplink>("uplink.interrupt"))
        assertEquals(LiveUplink.Close, decode<LiveUplink>("uplink.close"))
        listOf("uplink.audio", "uplink.interrupt", "uplink.close").forEach {
            assertTrue(roundTrips(LiveUplink.serializer(), it), "$it encodes differently")
        }
    }

    @Test fun downlinkDecodesAndEncodesUnchanged() {
        assertEquals(4_800, assertIs<LiveDownlink.Audio>(decode<LiveDownlink>("downlink.audio")).pcm.size, "One 100 ms piece")
        assertEquals(LiveDownlink.SpeechStarted, decode<LiveDownlink>("downlink.speech-started"))
        assertEquals(LiveDownlink.Heard("Is the release green?"), decode<LiveDownlink>("downlink.heard"))
        assertEquals(LiveDownlink.Ended(null), decode<LiveDownlink>("downlink.ended"))
        assertEquals(LiveDownlink.Ended("spendLimit"), decode<LiveDownlink>("downlink.ended.spend-limit"))
        assertEquals(LiveDownlink.Voice("gpt:marin"), decode<LiveDownlink>("downlink.voice"))
        listOf("downlink.audio", "downlink.speech-started", "downlink.heard", "downlink.voice", "downlink.ended", "downlink.ended.spend-limit").forEach {
            assertTrue(roundTrips(LiveDownlink.serializer(), it), "$it encodes differently")
        }
    }

    @Test fun liveCallsDecode() {
        assertEquals(LiveSessionRequest("turn-7f3a2c10", "en_US", VoiceSurface.Carplay), decode<LiveSessionRequest>("live-start.request"))
        assertTrue(roundTrips(LiveSessionRequest.serializer(), "live-start.request"))
        val info = decode<LiveSessionInfo>("live-start.result")
        assertEquals("live_session_example", info.sessionId)
        assertEquals(1200, info.secondsLeft)
        assertEquals(0, info.nextSeq)
        assertEquals(10.0, info.monthlyCapUsd)
        assertEquals("live_session_example", decode<LiveSessionRef>("live-stream.request").sessionId)
        assertEquals("live_session_example", decode<LiveSessionRef>("live-end.request").sessionId)
        val send = decode<LiveSendInput>("live-send.request")
        assertEquals(3, send.messages.size)
        assertEquals(LiveUplink.Interrupt, send.messages.last())
        assertTrue(roundTrips(LiveSendInput.serializer(), "live-send.request"))
        assertEquals(2, decode<LiveSendResult>("live-send.result").nextSeq)
        val end = decode<LiveEndResult>("live-end.result")
        assertTrue(end.endedBy == "session-limit" && end.spentUsd == 0.05)
        // A start answer without nextSeq is a new session.
        assertEquals(0, decodeJSON<LiveSessionInfo>("""{"sessionId":"s","secondsLeft":5}""").nextSeq)
    }

    @Test fun liveVoicesTravelBothWays() {
        assertEquals(
            LiveSessionRequest("turn-7f3a2c11", "en_US", VoiceSurface.Watch, "elevenlabs:EXAVITQu4vr4xnSDxMaL"),
            decode<LiveSessionRequest>("live-start.request.voice"),
        )
        assertTrue(roundTrips(LiveSessionRequest.serializer(), "live-start.request.voice"))
        // No voice chosen: nothing extra is sent to an older computer.
        assertTrue(roundTrips(LiveSessionRequest.serializer(), "live-start.request"))
        assertEquals("elevenlabs:EXAVITQu4vr4xnSDxMaL", decode<LiveSessionInfo>("live-start.result.voice").voice)
        assertNull(decode<LiveSessionInfo>("live-start.result").voice)
        val status = decode<VoiceStatus>("status.result.voices")
        assertEquals(listOf("gpt:marin", "gpt:cedar", "elevenlabs:EXAVITQu4vr4xnSDxMaL"), status.voices?.map { it.id })
        assertEquals(LiveVoice.Provider.ElevenLabs, status.voices?.last()?.provider)
        assertEquals("Warm and natural. The default.", status.voices?.first()?.description)
        assertNull(decode<VoiceStatus>("status.result").voices)
    }

    @Test fun transcriptionRoundTrips() {
        val request = decode<VoiceTranscribeRequest>("transcribe.request")
        assertEquals(VoiceTranscribeRequest.MIN_BYTES, request.pcm.size)
        assertEquals("en_US", request.language)
        assertTrue(roundTrips(VoiceTranscribeRequest.serializer(), "transcribe.request"))
        assertEquals(VoiceTranscribeResult("Is the release green?", "en"), decode<VoiceTranscribeResult>("transcribe.result"))
        assertTrue(roundTrips(VoiceTranscribeResult.serializer(), "transcribe.result"))
        assertEquals(true, decode<VoiceStatus>("status.result.transcribe").transcribeAvailable)
        assertTrue(roundTrips(VoiceStatus.serializer(), "status.result.transcribe"))
        assertNull(decode<VoiceStatus>("status.result").transcribeAvailable)
        assertTrue(roundTrips(VoiceStatus.serializer(), "status.result"))
    }

    @Test fun anUnknownVoiceProviderStillDecodes() {
        assertEquals(LiveVoice.Provider.GptLive, decodeJSON<LiveVoice>("""{"id":"future:x","name":"X","provider":"someday"}""").provider)
    }

    @Test fun theLockedPhoneSwitchEndsWithNotSetUp() {
        assertEquals(LiveDownlink.Ended("notSetUp"), decode<LiveDownlink>("downlink.ended.locked-phone-off"))
        assertTrue(roundTrips(LiveDownlink.serializer(), "downlink.ended.locked-phone-off"))
        assertEquals(LiveUnavailable.NotSetUp, LiveUnavailable.ended("notSetUp"))
        assertEquals("locked-phone-off", decode<LiveEndResult>("live-end.result.locked-phone-off").endedBy)
    }

    /** Both spellings of each end reason name the same cause, and a normal end names none. */
    @Test fun endReasonsReadInEitherSpelling() {
        listOf("spendLimit", "spend-limit", "monthlyCap", "monthly-cap").forEach { assertEquals(LiveUnavailable.SpendLimit, LiveUnavailable.ended(it), it) }
        listOf("timeLimit", "time-limit", "sessionLimit", "session-limit").forEach { assertEquals(LiveUnavailable.SessionLimit, LiveUnavailable.ended(it), it) }
        listOf("lockedOff", "locked-off", "lockedPhoneOff", "locked-phone-off", "switchedOff", "switched-off").forEach {
            assertEquals(LiveUnavailable.LockedOff, LiveUnavailable.ended(it), it)
        }
        listOf(null, "phone", "idle", "closed", "normal").forEach { assertNull(LiveUnavailable.ended(it), it) }
        assertEquals(LiveUnavailable.PhoneSuspended, LiveUnavailable.ended("phoneSuspended"))
        assertEquals(LiveUnavailable.Unreachable, LiveUnavailable.ended("openai"))
        assertTrue(LiveUnavailable.SpendLimit.isLimit && LiveUnavailable.SessionLimit.isLimit && !LiveUnavailable.LockedOff.isLimit)
    }

    @Test fun refusalsDecodeWithTheirFallback() {
        val cap = decode<VoiceConverseError>("live-start.error.monthly-cap")
        assertTrue(cap.reason == "monthly-cap" && cap.fallback == "builtin")
        assertEquals(LiveUnavailable.SpendLimit, cap.unavailable)
        assertTrue(cap.message.contains("Persi"))
        val key = decode<VoiceConverseError>("live-start.error.no-live-key")
        assertEquals(LiveUnavailable.NotSetUp, key.unavailable)
        listOf("upstream", "busy", "not-found", "update-hold").forEach { assertEquals(LiveUnavailable.Unreachable, VoiceConverseError(it, "").unavailable) }
        assertEquals(LiveUnavailable.Unsupported, VoiceConverseError("brand-new", "").unavailable)

        // As it arrives inside a failed call.
        val server = ServerError.from(listOf(RpcCause.Fail(Fixture.json("voice.live-start.error.no-live-key.json"))))
        assertEquals(key, VoiceConverseError.from(server))
        val other = ServerError.from(listOf(RpcCause.Fail(Fixture.json("voice.transcribe.error.unavailable.json"))))
        assertNull(VoiceConverseError.from(other))
    }

    @Test fun statusDrivesTheSettings() {
        val status = decode<VoiceStatus>("status.result")
        assertTrue(status.gptLiveReady && status.lockedPhoneReady)
        assertEquals("ready", status.percy)
        assertEquals("$1.25 of $10.00 this month", status.spend?.label)
        assertNull(status.gptLiveProblem)
        assertEquals(LiveUnavailable.NotSetUp, VoiceStatus(liveKeySaved = false, liveAvailable = false, lockedPhoneVoice = false).gptLiveProblem)
        assertEquals(
            LiveUnavailable.SpendLimit,
            VoiceStatus(liveKeySaved = true, liveAvailable = false, monthlySpentUsd = 10.0, monthlyCapUsd = 10.0, lockedPhoneVoice = false).gptLiveProblem,
        )
        assertEquals(LiveUnavailable.Unsupported, VoiceStatus(liveKeySaved = true, liveAvailable = false, lockedPhoneVoice = false).gptLiveProblem)
        assertNull(VoiceStatus.Unavailable.spend, "No cap, no spend line")
        assertEquals("missing", VoiceStatus.Unavailable.percy)
    }

    @Test fun builtInCallsDecode() {
        assertEquals(VoiceAskInput("utt-7f3a2c10", "What needs me?", VoiceSurface.Carplay, "en-US"), decode<VoiceAskInput>("ask.request"))
        assertEquals("started", decode<VoiceAskResult>("ask.result").delivery)
        assertEquals(20_000, decode<VoiceReplyInput>("reply.request").waitMs)
        val reply = decode<VoiceReplyResult>("reply.result")
        assertTrue(reply.state == "done" && reply.spoken == "Yes. The release build passed." && !reply.more)
    }

    @Test fun theSwitchedOffRefusalIsRecognised() {
        val error = ServerError(ServerError.Kind.Authorization(null), "Locked-phone voice is turned off on this machine. Unlock your phone to talk to Persi.")
        assertTrue(VoiceLockedPhone.isSwitchedOff(error))
        assertFalse(VoiceLockedPhone.isSwitchedOff(ServerError(ServerError.Kind.Authorization("orchestration:operate"), "No.")))
    }

    @Test fun anUnknownMessageIsAnError() {
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveDownlink>("""{"video":{}}""") }
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveUplink>("""{"audio":{"seq":1,"pcm":"%%"}}""") }
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveUplink>("""{"close":{},"interrupt":{}}""") }
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveDownlink>("{}") }
    }

    @Test fun extraKeysAndUnitPayloadsDecodeAsOnIPhone() {
        assertEquals(LiveDownlink.Heard("hi"), decodeJSON<LiveDownlink>("""{"heard":{"text":"hi"},"seq":1}"""))
        assertEquals(LiveDownlink.SpeechStarted, decodeJSON<LiveDownlink>("""{"speechStarted":null}"""))
        assertEquals(LiveDownlink.Interrupted, decodeJSON<LiveDownlink>("""{"interrupted":true}"""))
        assertEquals(LiveUplink.Close, decodeJSON<LiveUplink>("""{"close":null,"sentAt":"now"}"""))
        // PCM must be padded base64, as on iPhone and the server.
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveDownlink>("""{"audio":{"pcm":"AA"}}""") }
        // A case with fields still needs them.
        assertFailsWith<IllegalArgumentException> { decodeJSON<LiveDownlink>("""{"heard":null}""") }
    }

    @Test fun turnIdsKeepTheServerShape() {
        assertTrue(LiveSessionRequest.isValidTurnId("turn-7f3a2c10"))
        assertFalse(LiveSessionRequest.isValidTurnId("short"))
        assertFalse(LiveSessionRequest.isValidTurnId("turn 7f3a2c10"))
        assertFalse(LiveSessionRequest.isValidTurnId("x".repeat(65)))
    }

    @Test fun methodTags() {
        assertEquals("voice.liveStream", VoiceMethod.LIVE_STREAM)
        assertTrue(VoiceMethod.isStream(VoiceMethod.LIVE_STREAM) && !VoiceMethod.isStream(VoiceMethod.LIVE_SEND))
        assertEquals(25, VoiceMethod.SEND_MAX)
        assertEquals(1_920_000, VoiceTranscribeRequest.MAX_BYTES)
    }
}
