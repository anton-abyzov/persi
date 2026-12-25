package com.specwithcode.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope

/** A recognizer that hears scripted phrases. */
class FakeListener : VoiceListener {
    val phrases = ArrayDeque<String>()
    var error: Exception? = null
    var cancelled = 0
    var seenHints: List<String> = emptyList()

    /** Runs while listening, as the capture does, before the words come back. */
    var during: (() -> Unit)? = null

    override suspend fun listen(locale: String, hints: List<String>): String {
        seenHints = hints
        error?.let { throw it }
        during?.invoke()
        return phrases.removeFirstOrNull() ?: ""
    }

    override fun cancel() {
        cancelled += 1
    }
}

/** A voice that records what it was asked to say; [finish] plays it to the end. */
class FakeSpeaker(private val finishAtOnce: Boolean = false) : VoiceSpeaker {
    override var onFinish: (() -> Unit)? = null
    override var onStop: (() -> Unit)? = null
    val spoken = mutableListOf<String>()
    var stops = 0

    override fun speak(text: String) {
        spoken += text
        if (finishAtOnce) onFinish?.invoke()
    }

    override fun stop() {
        stops += 1
    }

    fun finish() = onFinish?.invoke()
}

/** Persi's chat as a test scripts it. */
class FakeLink : PersiVoiceLink {
    override var onConversation: ((VoiceConversation) -> Unit)? = null
    var chat: VoiceConversation? = VoiceConversation(replyId = "old", reply = "Earlier answer.")
    val said = mutableListOf<Pair<String, String>>()
    var answer = VoiceReply(ok = true)
    var closed = 0

    /** When set, [say] waits for it, as words still going out over a slow network do. */
    var sending: CompletableDeferred<Unit>? = null

    override suspend fun open(): VoiceConversation? = chat

    override suspend fun say(words: String, utterance: String): VoiceReply {
        said += words to utterance
        sending?.await()
        return answer
    }

    override fun close() {
        closed += 1
    }

    fun push(update: VoiceConversation) = onConversation?.invoke(update)
}

class ControllerParts(
    val voice: PersiVoiceController,
    val link: FakeLink,
    val listener: FakeListener,
    val speaker: FakeSpeaker,
    val uses: List<VoiceAudioUse>,
)

fun CoroutineScope.makeController(
    link: FakeLink = FakeLink(),
    listener: FakeListener = FakeListener(),
    speaker: FakeSpeaker = FakeSpeaker(),
): ControllerParts {
    val uses = mutableListOf<VoiceAudioUse>()
    var n = 0
    val controller = PersiVoiceController(link, listener, speaker, this, audio = { uses += it }, makeId = { n += 1; "voice-$n" })
    return ControllerParts(controller, link, listener, speaker, uses)
}
