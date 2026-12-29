package com.specwithcode.android.app.voice

import com.specwithcode.sync.VoiceListener
import com.specwithcode.sync.VoiceSpeaker
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Sample data's microphone: hears the same words every time, so Talk runs without one. Port of the iOS `ScriptedListener`. */
class ScriptedVoiceListener(private val words: String, private val delayMillis: Long = 300) : VoiceListener {
    private var cancelled: CompletableDeferred<Unit>? = null

    override suspend fun listen(locale: String, hints: List<String>): String {
        val stop = CompletableDeferred<Unit>()
        cancelled = stop
        // A cancel before the words come hears nothing.
        val heard = withTimeoutOrNull(delayMillis) { stop.await(); "" } ?: words
        if (cancelled === stop) cancelled = null
        return heard
    }

    override fun cancel() {
        cancelled?.complete(Unit)
        cancelled = null
    }
}

/** Sample data's voice: says nothing and finishes after a moment. Port of the iOS `QuietSpeaker`. */
class QuietVoiceSpeaker(private val scope: CoroutineScope, private val delayMillis: Long = 800) : VoiceSpeaker {
    override var onFinish: (() -> Unit)? = null
    override var onStop: (() -> Unit)? = null
    private var pending: Job? = null

    override fun speak(text: String) {
        pending?.cancel()
        pending = scope.launch {
            delay(delayMillis)
            pending = null
            onFinish?.invoke()
        }
    }

    override fun stop() {
        pending?.cancel()
        pending = null
        onStop?.invoke()
    }
}
