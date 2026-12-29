package com.specwithcode.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** A sent suggestion never comes back for the same run; a failed send brings it back. */
class ComposerSuggestionTest {
    @Test
    fun sentSuggestionStaysHiddenUntilTheNextRunEvenAfterRefresh() {
        val state = ComposerSuggestion()
        state.update("before", "Continue")
        state.begin("first")
        state.update("before", "Continue")
        assertNull(state.visible)
        state.begin("second")
        state.finish("first", accepted = false)
        assertNull(state.visible)
        state.finish("second", accepted = true)
        state.update("before", "Continue")
        assertNull(state.visible)
        state.update("after", "Continue")
        assertEquals("Continue", state.visible)
    }

    @Test
    fun failedSendRestoresEvenALateSuggestionAndCannotAffectAnotherRun() {
        val state = ComposerSuggestion()
        state.update("old", null)
        state.begin("first")
        state.update("old", "Review")
        assertNull(state.visible)
        state.finish("first", accepted = false)
        assertEquals("Review", state.visible)
        state.begin("second")
        state.update("new", "Retry")
        state.finish("second", accepted = true)
        assertEquals("Retry", state.visible)
    }
}
