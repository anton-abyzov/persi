package com.specwithcode.sync

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AideSettingTest {
    private fun m(id: String, aide: Boolean?, cached: Boolean? = null, enabled: Boolean = true, listed: Boolean = true) =
        AideSetting.Machine(id, enabled = enabled, aideEnabled = aide, cachedAideEnabled = cached, listed = listed)

    @Test fun anyMachineWithAideOnShowsIt() {
        assertTrue(AideSetting.visible(listOf(m("a", false), m("b", true)), previous = false))
        assertFalse(AideSetting.visible(listOf(m("a", false)), previous = true))
        assertFalse(AideSetting.visible(emptyList(), previous = true))
        // A switched-off pairing has no say, even with Persi saved as on.
        assertFalse(AideSetting.visible(listOf(m("a", false), m("b", null, cached = true, enabled = false)), previous = true))
    }

    @Test fun coldStartUsesTheSavedSettingThenKeepsThePreviousAnswer() {
        // Saved on the phone, no live settings yet: Persi shows at once.
        assertTrue(AideSetting.visible(listOf(m("a", null, cached = true)), previous = false))
        // A live answer replaces the saved one.
        assertFalse(AideSetting.visible(listOf(m("a", false, cached = true)), previous = true))
        // Nothing known about a switched-on machine: the previous answer stands either way.
        val unknown = listOf(m("a", false), m("b", null))
        assertTrue(AideSetting.visible(unknown, previous = true))
        assertFalse(AideSetting.visible(unknown, previous = false))
        // A machine never reached, with nothing saved, has no say yet.
        assertFalse(AideSetting.visible(listOf(m("a", false), m("b", null, listed = false)), previous = true))
        // A switched-off pairing never answers, so it does not hold the answer.
        assertFalse(AideSetting.visible(listOf(m("a", false), m("b", null, enabled = false)), previous = true))
    }
}
