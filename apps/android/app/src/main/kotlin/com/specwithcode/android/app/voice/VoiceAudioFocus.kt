package com.specwithcode.android.app.voice

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import com.specwithcode.sync.VoiceAudioUse

/**
 * Audio focus for a Talk turn, the Android side of the iPhone's voice audio session: other apps
 * duck while the turn listens, waits or speaks, and get the audio back when it is over. A call
 * or another app that takes the audio ends the turn ([onLost]), as an interruption stops the
 * iPhone's audio session.
 */
class VoiceAudioFocus(context: Context, private val onLost: () -> Unit = {}) {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
        )
        .setWillPauseWhenDucked(false)
        .setOnAudioFocusChangeListener({ change ->
            if (!held) return@setOnAudioFocusChangeListener
            lost(change)
            // The phone may switch to its ringtone or call mode just after taking the focus.
            if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) main.postDelayed({ lost(change) }, VoiceAudioRules.CALL_MODE_WAIT_MS)
        }, main)
        .build()
    private var held = false

    private fun lost(change: Int) {
        if (!held || !VoiceAudioRules.endsTurn(change, audio?.mode ?: AudioManager.MODE_NORMAL)) return
        audio?.abandonAudioFocusRequest(request)
        held = false
        onLost()
    }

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

    /**
     * Another app took the audio for good, or a call took it for a while ([audioMode] is the
     * phone's ringtone or call mode): the turn ends. A short loss outside a call does not, since
     * the speech recognizer itself may take the focus while it listens, and neither does ducking.
     */
    fun endsTurn(focusChange: Int, audioMode: Int): Boolean = when (focusChange) {
        AudioManager.AUDIOFOCUS_LOSS -> true
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ->
            // Not the communication mode: Persi's own GPT-Live turn sets it.
            audioMode == AudioManager.MODE_RINGTONE || audioMode == AudioManager.MODE_IN_CALL || audioMode == AudioManager.MODE_CALL_SCREENING
        else -> false
    }

    /** How long after a short loss the call mode is looked at again. */
    const val CALL_MODE_WAIT_MS = 600L
}
