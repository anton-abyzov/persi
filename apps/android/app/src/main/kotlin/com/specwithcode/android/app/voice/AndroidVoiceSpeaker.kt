package com.specwithcode.android.app.voice

import android.content.Context
import android.media.AudioAttributes
import android.os.Handler
import android.os.LocaleList
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.specwithcode.sync.SpokenLanguage
import com.specwithcode.sync.VoiceSpeaker
import java.util.Locale

/**
 * The phone's own voice, Android's TextToSpeech. A reply is read in its own language among the
 * phone's languages, English and Russian ([SpokenLanguage]), as the iPhone's. Text asked for
 * before the engine is ready is read once it is; an engine that cannot start finishes at once,
 * so a turn never hangs on it. Main thread only.
 */
class AndroidVoiceSpeaker(context: Context) : VoiceSpeaker {
    override var onFinish: (() -> Unit)? = null
    override var onStop: (() -> Unit)? = null

    private val main = Handler(Looper.getMainLooper())
    private var ready = false
    private var failed = false
    private var pending: String? = null
    private var utterance = 0

    /** The utterance being read, so a late callback of a stopped one is ignored. */
    private var current: String? = null

    private val engine: TextToSpeech = TextToSpeech(context.applicationContext) { status ->
        main.post {
            if (status == TextToSpeech.SUCCESS) {
                ready = true
                pending?.let { speak(it) }
            } else {
                failed = true
                if (pending != null) {
                    pending = null
                    onFinish?.invoke()
                }
            }
            pending = null
        }
    }

    init {
        engine.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
        )
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}

            override fun onDone(utteranceId: String?) {
                main.post { ended(utteranceId, finished = true) }
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                main.post { ended(utteranceId, finished = true) }
            }

            // An error ends the reading as if it finished, so the turn goes on.
            override fun onError(utteranceId: String?, errorCode: Int) {
                main.post { ended(utteranceId, finished = true) }
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                main.post { ended(utteranceId, finished = false) }
            }
        })
    }

    override fun speak(text: String) {
        if (failed) {
            onFinish?.invoke()
            return
        }
        if (!ready) {
            pending = text
            return
        }
        engine.language = language(text)
        utterance += 1
        val id = "persi-$utterance"
        current = id
        if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) {
            current = null
            onFinish?.invoke()
        }
    }

    /** The reply's language among the phone's languages, English and Russian; the phone's own when the voice lacks it. */
    private fun language(text: String): Locale {
        val phone = Locale.getDefault()
        val tags = LocaleList.getDefault().let { list -> (0 until list.size()).map { list[it].toLanguageTag() } }
        val code = SpokenLanguage.of(text, tags)
        if (code == phone.language) return phone
        val wanted = Locale.forLanguageTag(code)
        return if (engine.isLanguageAvailable(wanted) >= TextToSpeech.LANG_AVAILABLE) wanted else phone
    }

    override fun stop() {
        pending = null
        if (current == null) return
        engine.stop()
    }

    private fun ended(id: String?, finished: Boolean) {
        if (id == null || id != current) return
        current = null
        if (finished) onFinish?.invoke() else onStop?.invoke()
    }

    /** Lets the engine go; the speaker cannot be used after. */
    fun shutdown() {
        current = null
        engine.stop()
        engine.shutdown()
    }
}
