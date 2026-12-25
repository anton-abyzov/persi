package com.specwithcode.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

/**
 * The phone's own link to Persi over the model it already keeps, for a voice turn. Port of the
 * iOS `BridgePercyLink`: Talk speaks to the seat chosen on this phone ([AppState.aide], which the
 * seat routing keeps on the chosen machine), and the reply voice stays on the seat that received
 * the question ([replyEnvironmentId]) even if another seat comes online. It counts as one more
 * viewer of Persi's chat, so it never closes the chat for a screen.
 */
class EnginePersiLink(private val model: AppModel, private val scope: CoroutineScope) : PersiVoiceLink {
    override var onConversation: ((VoiceConversation) -> Unit)? = null

    private var target: ChatTarget? = null
    private var session: ChatSession? = null
    private var following: Job? = null
    private var revision = 0

    /** The id this phone gave the message this turn sent; the pictures read only its answer. */
    private var ownMessageId: String? = null

    /** The seat that received this turn: the computer that reads the reply aloud. */
    val replyEnvironmentId: String? get() = target?.environmentId

    /** Words a recognizer should know: the product's, then Persi's and the person's own titles. */
    fun hints(): List<String> {
        val state = model.value
        val own = listOfNotNull(state.aide?.title) + state.projects.filter { !it.archived }.map { it.title } +
            state.recentThreads.map { it.title }
        return HeardText.listeningHints(own)
    }

    override suspend fun open(): VoiceConversation? {
        val persi = model.value.aide?.takeIf { model.value.aideEnabled } ?: return null
        val chat = ChatTarget.Aide(persi.ref)
        target = chat
        ownMessageId = null
        val opened = model.session(chat)
        session = opened
        model.openSession(opened)
        following?.cancel()
        // Each new picture of the chat, after the one returned here.
        following = scope.launch {
            opened.state.drop(1).collect { onConversation?.invoke(picture(it)) }
        }
        return picture(opened.value)
    }

    override suspend fun say(words: String, utterance: String): VoiceReply {
        val chat = target ?: return VoiceReply.refused(TURN_ON_PERSI)
        val trimmed = words.trim()
        if (trimmed.isEmpty()) return VoiceReply.refused(NOTHING_TO_SEND)
        // The message's id comes from the utterance's, so the reply to it can be told from another
        // device's question on the same chat.
        ownMessageId = SessionHub.utteranceMessageId(utterance)
        return try {
            // The words alone where the machine knows they were said; asked for more, the whole
            // answer, without the note that keeps it short (1702 AC-07, 1886).
            model.engine.send(trimmed, utterance, SpokenSend.phone(trimmed), chat)
            VoiceReply(ok = true, conversation = session?.let { picture(it.value) })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            VoiceReply.refused(e.message ?: PersiVoiceController.SEND_FAILED_LINE)
        }
    }

    override fun close() {
        following?.cancel()
        following = null
        session?.let { model.closeSession(it) }
        session = null
        target = null
        ownMessageId = null
    }

    private fun picture(chat: ChatState): VoiceConversation {
        revision += 1
        return VoiceConversation.of(chat, revision, ownMessageId)
    }

    companion object {
        const val TURN_ON_PERSI = "Turn on Persi in Settings on your computer first."
        const val NOTHING_TO_SEND = "Nothing to send."
    }
}
