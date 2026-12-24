package com.specwithcode.sync

import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.ReplyVoiceSettings
import com.specwithcode.wire.VoiceStatus

/** Sample voice data: what a computer with GPT-Live, an ElevenLabs key and Scribe reports. */
object FixtureVoice {
    val voices = listOf(
        LiveVoice("gpt:marin", "Marin", LiveVoice.Provider.GptLive, "Warm and natural. The default."),
        LiveVoice("gpt:cedar", "Cedar", LiveVoice.Provider.GptLive, "Calm and low."),
        LiveVoice("elevenlabs:sample-sarah", "Sarah", LiveVoice.Provider.ElevenLabs, "From your ElevenLabs account."),
    )

    val status = VoiceStatus(
        liveKeySaved = true,
        liveAvailable = true,
        monthlySpentUsd = 1.25,
        monthlyCapUsd = 10.0,
        sessionLimitMinutes = 20.0,
        lockedPhoneVoice = false,
        voices = voices,
        transcribeAvailable = true,
    )

    val replyVoice = ReplyVoiceSettings(provider = "elevenlabs", elevenLabsVoiceId = "sample-sarah", hasKey = true)

    val memoAnalysis = RecordingAnalysis(
        answer = "The memo asks for the release notes to mention the new voice settings.",
        request = "Add the new voice settings to the release notes.",
    )
}
