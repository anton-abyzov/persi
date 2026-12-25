package com.specwithcode.android.ui.chat

/**
 * Read first, type on intent, as the iPhone's `ComposerFocusPolicy`: "New chat" raises the
 * software keyboard only over a conversation known to be empty on a screen that is not wide. With
 * a hardware keyboard, focus costs no screen space and is given freely. A request is good for a
 * few seconds, so one made for a chat that only comes on screen later never raises the keyboard.
 */
object ComposerFocusPolicy {
    /** How long a request stays good while its chat is not on screen yet. */
    const val REQUEST_LIFE_MILLIS: Long = 3_000

    /** How long a request waits to learn whether the conversation has history. */
    const val HISTORY_WAIT_MILLIS: Long = 2_000

    /** How long a request waits for the drawer to close on a phone, so the keyboard does not race it. */
    const val DRAWER_WAIT_MILLIS: Long = 350

    /** Whether "New chat" focuses the composer. [isEmpty] is null while the conversation has not loaded. */
    fun grantsNewChat(isEmpty: Boolean?, wide: Boolean, hardwareKeyboard: Boolean): Boolean =
        hardwareKeyboard || (isEmpty == true && !wide)

    fun isFresh(madeAtMillis: Long, nowMillis: Long): Boolean = nowMillis - madeAtMillis <= REQUEST_LIFE_MILLIS
}
