package com.specwithcode.sync

import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.ReplyVoiceEdit
import com.specwithcode.wire.ReplyVoiceSettings
import kotlinx.coroutines.CancellationException

/** What the reply voice editor shows. */
data class ReplyVoiceEditorState(
    /** What the computer saved; null until read. */
    val saved: ReplyVoiceSettings? = null,
    /** Voices from the computer's ElevenLabs account, listed once a key is saved. */
    val choices: List<LiveVoice> = emptyList(),
    val busy: Boolean = false,
    val error: String? = null,
) {
    /** One choice of the "ElevenLabs voice" picker: the account voice id ("" is the default) and its label. */
    data class VoiceOption(val id: String, val label: String, val description: String? = null)

    /** "Default", then "Current voice" when the saved one is not on the account's list, then the account's voices. */
    val voiceOptions: List<VoiceOption>
        get() {
            val current = saved ?: return emptyList()
            val listed = choices.mapNotNull { voice -> ReplyVoiceEdit.accountVoiceId(voice.id)?.let { VoiceOption(it, voice.name, voice.description) } }
            return buildList {
                add(VoiceOption("", "Default"))
                if (current.elevenLabsVoiceId.isNotEmpty() && listed.none { it.id == current.elevenLabsVoiceId }) {
                    add(VoiceOption(current.elevenLabsVoiceId, "Current voice"))
                }
                addAll(listed)
            }
        }

    /** The label of the saved voice in [voiceOptions]. */
    val voiceLabel: String get() = voiceOptions.firstOrNull { it.id == saved?.elevenLabsVoiceId }?.label ?: "Default"
}

/**
 * "ElevenLabs voice for replies" on one computer (1886): reads `ServerSettings.voice`, then
 * saves each edit alone, so a provider or voice change never resends a key. Port of the iOS
 * `ReplyVoiceEditor` without its views. The key typed in the field lives in the view only.
 */
class ReplyVoiceEditor(
    /** The computer's name, which heads the editor and its failures. */
    val machineName: String,
    private val load: suspend () -> ReplyVoiceSettings,
    private val save: suspend (ReplyVoiceEdit) -> ReplyVoiceSettings,
    /** The computer's live voices (`voice.status`), or empty when it did not say. */
    private val voices: suspend () -> List<LiveVoice>,
) {
    var state = ReplyVoiceEditorState()
        private set(value) {
            field = value
            onChange(value)
        }

    var onChange: (ReplyVoiceEditorState) -> Unit = {}

    /** Reads the saved voice settings, then the account's voices when a key is saved. */
    suspend fun load() {
        state = state.copy(busy = true, error = null)
        try {
            val saved = load.invoke()
            state = state.copy(saved = saved)
            refreshChoices()
            state = state.copy(busy = false)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            state = state.copy(busy = false, error = ReplyVoiceText.readFailed(machineName))
        }
    }

    /** Saves one edit; ignored while another call runs. */
    suspend fun submit(edit: ReplyVoiceEdit) {
        if (state.busy) return
        state = state.copy(busy = true, error = null)
        try {
            val saved = save(edit)
            state = state.copy(saved = saved)
            if (edit is ReplyVoiceEdit.Key) refreshChoices()
            state = state.copy(busy = false)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            state = state.copy(busy = false, error = ReplyVoiceText.updateFailed(machineName))
        }
    }

    private suspend fun refreshChoices() {
        state = state.copy(choices = emptyList())
        if (state.saved?.hasKey != true) return
        val listed = try {
            voices()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
        state = state.copy(choices = listed.filter { ReplyVoiceEdit.accountVoiceId(it.id) != null })
    }

    companion object {
        const val PROVIDER_LOCAL = "local"
        const val PROVIDER_ELEVENLABS = "elevenlabs"

        /** The "Reply voice" choices: the computer's own system voice, or ElevenLabs. */
        val providers = listOf(PROVIDER_LOCAL to "Built-in", PROVIDER_ELEVENLABS to "ElevenLabs")

        const val SAVED = "Saved"
        const val REPLACEMENT_KEY = "Replacement key"
        const val API_KEY = "API key"
        const val REPLACE_KEY = "Replace key"
        const val ADD_KEY = "Add key"
        const val REMOVE_KEY = "Remove key"
        const val RELOAD = "Reload settings"
    }
}
