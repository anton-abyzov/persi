package com.specwithcode.android.ui.chat

/** Why a chat's composer is asked to take focus, as the iPhone's `ComposerFocusReason`. */
enum class ComposerFocusReason {
    /** The "New chat" button. */
    NewChat,

    /** The "Thread in …" line of a thread, going back to its coordinator. */
    ThreadLine,
}

/**
 * Read first, type on intent, as the iPhone's `ComposerFocusPolicy`: the software keyboard comes
 * up after a gesture that means "I want to type", never from navigation, launch, return or a
 * fold. "New chat" raises it only over a conversation known to be empty on a screen that is not
 * wide. With a hardware keyboard, focus costs no screen space and is given freely. A request is
 * good for a few seconds, so one made for a chat that only comes on screen later never raises
 * the keyboard.
 */
object ComposerFocusPolicy {
    /**
     * A return after longer than this, with nothing typed, goes back to reading. Shorter trips
     * keep the keyboard: a dictation keyboard switches to its own app for a moment to start the
     * microphone.
     */
    const val AWAY_LIMIT_MILLIS: Long = 60_000

    /** How long a request stays good while its chat is not on screen yet. */
    const val REQUEST_LIFE_MILLIS: Long = 3_000

    /** How long a request waits to learn whether the conversation has history. */
    const val HISTORY_WAIT_MILLIS: Long = 2_000

    /** How long a request waits for the drawer to close on a phone, so the keyboard does not race it. */
    const val DRAWER_WAIT_MILLIS: Long = 350

    /** Whether a request is granted. [isEmpty] is null while the conversation has not loaded. */
    fun grants(reason: ComposerFocusReason, isEmpty: Boolean?, wide: Boolean, hardwareKeyboard: Boolean): Boolean {
        if (hardwareKeyboard) return true
        return when (reason) {
            ComposerFocusReason.NewChat -> isEmpty == true && !wide
            ComposerFocusReason.ThreadLine -> false
        }
    }

    /** Whether "New chat" focuses the composer. [isEmpty] is null while the conversation has not loaded. */
    fun grantsNewChat(isEmpty: Boolean?, wide: Boolean, hardwareKeyboard: Boolean): Boolean =
        grants(ComposerFocusReason.NewChat, isEmpty, wide, hardwareKeyboard)

    fun isFresh(madeAtMillis: Long, nowMillis: Long): Boolean = nowMillis - madeAtMillis <= REQUEST_LIFE_MILLIS

    /**
     * A chat coming on screen takes focus only with a hardware keyboard. Of two panes, the one the
     * person opened: the column's coordinator only while no thread is open beside it.
     */
    fun focusesOnOpen(hardwareKeyboard: Boolean, inColumn: Boolean, threadBeside: Boolean): Boolean =
        hardwareKeyboard && !(inColumn && threadBeside)

    /** Going to another screen puts every software keyboard away. */
    fun resignsOnNavigation(hardwareKeyboard: Boolean): Boolean = !hardwareKeyboard

    /** Back from the background: a long absence with nothing typed returns to reading. */
    fun resignsOnReturn(awayMillis: Long, hasDraft: Boolean, hardwareKeyboard: Boolean, limitMillis: Long = AWAY_LIMIT_MILLIS): Boolean =
        !hardwareKeyboard && !hasDraft && awayMillis > limitMillis

    /** A suggestion fills the draft; the next tap is Send, so the software keyboard comes up only if asked for. */
    fun focusesOnSuggestion(hardwareKeyboard: Boolean): Boolean = hardwareKeyboard

    /**
     * Whether a hardware keyboard is attached and open, from the configuration's keyboard fields,
     * and focusing the field raises no software keyboard. On the iPhone an attached keyboard always
     * keeps the software one away; on Android "Show on-screen keyboard"
     * ([SHOW_IME_WITH_HARD_KEYBOARD], [showsSoftwareKeyboard]) keeps it up beside a physical one,
     * and then focus costs screen space again.
     */
    fun hardwareKeyboard(keyboard: Int, hardKeyboardHidden: Int, showsSoftwareKeyboard: Boolean = false): Boolean =
        keyboard == android.content.res.Configuration.KEYBOARD_QWERTY &&
            hardKeyboardHidden == android.content.res.Configuration.HARDKEYBOARDHIDDEN_NO &&
            !showsSoftwareKeyboard

    /** The secure setting behind Settings > System > Keyboard > Physical keyboard > Show on-screen keyboard. */
    const val SHOW_IME_WITH_HARD_KEYBOARD = "show_ime_with_hard_keyboard"

    /** A test's fixed answer for whether a hardware keyboard is attached: `yes`, `no`, else none. */
    fun fixedHardwareKeyboard(raw: String?): Boolean? = when (raw?.lowercase()) {
        "yes", "true" -> true
        "no", "false" -> false
        else -> null
    }

    /** Unplugging the keyboard would raise the software one over a chat that was only being read. */
    fun resignsOnDisconnect(hasDraft: Boolean): Boolean = !hasDraft
}
