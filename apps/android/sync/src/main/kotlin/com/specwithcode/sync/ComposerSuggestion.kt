package com.specwithcode.sync

/**
 * The prompt suggestion a chat offers. It lives with the chat session, so reopening the composer
 * cannot offer the previous run's suggestion between sending a message and seeing its echo.
 * Port of the iOS `ComposerSuggestion`. Not thread-safe: the engine lane owns it.
 */
internal class ComposerSuggestion {
    private var runId: String? = null
    private var text: String? = null
    private val pending = mutableSetOf<String>()
    private var accepted = false

    /** What the composer shows: nothing once a send took it, or while one is on its way. */
    val visible: String? get() = if (accepted || pending.isNotEmpty()) null else text

    /** The latest run and its suggestion. A new run starts over. */
    fun update(runId: String?, text: String?) {
        if (this.runId != runId) {
            this.runId = runId
            pending.clear()
            accepted = false
        }
        this.text = text
    }

    /** A send started; the suggestion hides until it ends. */
    fun begin(id: String) {
        if (runId == null || accepted) return
        pending += id
    }

    /** A send ended. A failed one shows the suggestion again; a delivered one retires it for this run. */
    fun finish(id: String, accepted: Boolean) {
        if (!pending.remove(id)) return
        if (accepted) this.accepted = true
    }
}
