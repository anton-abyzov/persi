package com.specwithcode.android

import com.specwithcode.android.ui.components.ProjectIdentity
import com.specwithcode.android.ui.project.ProjectIconChoices
import com.specwithcode.sync.ProjectIcon
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** The icon picker keeps what it should. Initials and colours are checked in ProjectIdentityTest. */
class ProjectIconTest {
    @Test fun everyOfferedGlyphDraws() {
        ProjectIconChoices.glyphs(personal = true).forEach { assertNotNull(ProjectIdentity.glyph(it), it) }
        assertEquals("concierge-bell", ProjectIconChoices.glyphs(personal = true).first())
        assertFalse("concierge-bell" in ProjectIconChoices.glyphs(personal = false))
    }

    @Test fun theColoursAreOffForAnEmojiAndForPersisMark() {
        assertTrue(ProjectIconChoices.colorsOff(ProjectIcon.Emoji("\uD83D\uDE80"), personal = false))
        // The bell and sparkles keep Persi's brand colours, as the iPhone's picker greys out its colours.
        assertTrue(ProjectIconChoices.colorsOff(ProjectIcon.Symbol("concierge-bell", "violet"), personal = true))
        assertTrue(ProjectIconChoices.colorsOff(ProjectIcon.Symbol("sparkles", "amber"), personal = true))
        assertFalse(ProjectIconChoices.colorsOff(ProjectIcon.Symbol("sparkles", "amber"), personal = false))
        assertFalse(ProjectIconChoices.colorsOff(ProjectIcon.Symbol("code", "rose"), personal = true))
    }

    @Test fun recolouringKeepsTheShape() {
        assertEquals(ProjectIcon.Symbol("code", "teal"), ProjectIconChoices.recolor(ProjectIcon.Symbol("code", "rose"), "teal"))
        assertEquals(ProjectIcon.Monogram("AB", "teal"), ProjectIconChoices.recolor(ProjectIcon.Monogram("AB", null), "teal"))
        assertEquals(ProjectIcon.Monogram("", "teal"), ProjectIconChoices.recolor(ProjectIcon.None, "teal"))
        assertEquals(ProjectIcon.Emoji("🚀"), ProjectIconChoices.recolor(ProjectIcon.Emoji("🚀"), "teal"))
        assertEquals("rose", ProjectIconChoices.initialColor(ProjectIcon.Symbol("code", "rose"), "Nebula"))
        assertEquals("red", ProjectIconChoices.initialColor(ProjectIcon.Emoji("🚀"), "Nebula"))
    }

    @Test fun selectionMatchesByShapeAndInitialsUseTheName() {
        assertTrue(ProjectIconChoices.sameShape(ProjectIcon.Symbol("code", "rose"), ProjectIcon.Symbol("code", "teal")))
        assertFalse(ProjectIconChoices.sameShape(ProjectIcon.Symbol("code", null), ProjectIcon.Symbol("cpu", null)))
        assertTrue(ProjectIconChoices.sameShape(ProjectIcon.Monogram("", null), ProjectIcon.None))
        assertTrue(ProjectIconChoices.sameShape(ProjectIcon.Monogram("", null), ProjectIcon.Monogram("AB", "teal")))
        assertFalse(ProjectIconChoices.sameShape(ProjectIcon.Emoji("🚀"), ProjectIcon.Emoji("🔥")))
        assertEquals(ProjectIcon.Monogram("SO", "teal"), ProjectIconChoices.preview(ProjectIcon.Monogram("", "teal"), "Silver Orchard"))
        assertEquals(ProjectIcon.Monogram("XY", "teal"), ProjectIconChoices.preview(ProjectIcon.Monogram("XY", "teal"), "Silver Orchard"))
    }

    @Test fun thePickersChoiceSurvivesRotation() {
        val icons = listOf(
            ProjectIcon.Symbol("rocket", "teal"), ProjectIcon.Symbol("code", null), ProjectIcon.Monogram("AB", "rose"),
            ProjectIcon.Monogram("", null), ProjectIcon.Emoji("🚀"), ProjectIcon.None,
        )
        for (icon in icons) assertEquals(icon, ProjectIconChoices.decode(ProjectIconChoices.encode(icon)))
    }
}
