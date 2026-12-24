package com.specwithcode.android.app.voice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import com.specwithcode.sync.VoiceAudioUse

/**
 * Audio focus for a Talk turn, the Android side of the iPhone's voice audio session: other apps
 * duck while the turn listens, waits or speaks, and get the audio back when it is over.
 */
class VoiceAudioFocus(context: Context) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
        )
        .setWillPauseWhenDucked(false)
        .build()
    private var held = false

    fun apply(use: VoiceAudioUse) {
        if (VoiceAudioRules.holdsFocus(use)) {
            if (!held) held = audio?.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        } else if (held) {
            audio?.abandonAudioFocusRequest(request)
            held = false
        }
    }
}

/** Pure rules for the audio around a turn. */
object VoiceAudioRules {
    /** Focus is held from the first listen until the turn is idle again, waiting included. */
    fun holdsFocus(use: VoiceAudioUse): Boolean = use != VoiceAudioUse.Idle
}
