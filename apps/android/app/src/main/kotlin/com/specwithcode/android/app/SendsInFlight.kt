package com.specwithcode.android.app

import com.specwithcode.sync.ChatTarget
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/**
 * Sends on their way out of each chat's composer, and for a moment after, as the iPhone router's
 * `sendsInFlight`. Kept by the app, not the screen, so a send made from a Persi chat that is then
 * covered (a thread opened over it) still holds its seat until its reply can start.
 */
class SendsInFlight {
    private val counts = MutableStateFlow<Map<ChatTarget, Int>>(emptyMap())

    val state: StateFlow<Map<ChatTarget, Int>> = counts

    fun begin(target: ChatTarget) = counts.update { it + (target to (it[target] ?: 0) + 1) }

    fun end(target: ChatTarget) = counts.update { map ->
        val next = (map[target] ?: 0) - 1
        if (next > 0) map + (target to next) else map - target
    }
}
