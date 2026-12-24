package com.specwithcode.android

import com.specwithcode.android.ui.project.ProjectGlyphs
import com.specwithcode.android.ui.project.ProjectIconChoices
import com.specwithcode.sync.ProjectIcon
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** A project looks the same on the phone as on the desktop, and the icon picker keeps what it should. */
class ProjectIconTest {
    @Test fun initialsMatchTheDesktop() {
        val cases = mapOf(
            "Nebula" to "NA", "Silver Orchard" to "SO", "Quiet Lantern Workshop" to "QW",
            "m7forge" to "M7", "M7 Forge" to "M7", "X" to "XX", "---" to "PR",
            "1164 handoff move check" to "HC", "1164 handoff" to "HF", "2048" to "20",
        )
        cases.forEach { (name, expected) -> assertEquals(expected, ProjectGlyphs.identityMonogram(name), name) }
        listOf("sketchmate-studio", "A very long project name", "文書").forEach { assertTrue(ProjectGlyphs.identityMonogram(it).length <= 2, it) }
    }

    @Test fun coloursMatchTheDesktop() {
        val cases = mapOf(
            "Nebula" to "red", "Silver Orchard" to "sky", "specweave" to "fuchsia",
            "EasyChamp" to "violet", "sketchmate" to "amber", "文書" to "violet", "" to "fuchsia",
        )
        cases.forEach { (name, expected) -> assertEquals(expected, ProjectGlyphs.tintName(name), name) }
        assertEquals(ProjectGlyphs.tintName("Nebula"), ProjectGlyphs.tintName("  NEBULA  "))
    }

    @Test fun everyOfferedGlyphDraws() {
        ProjectIconChoices.glyphs(personal = true).forEach { assertNotNull(ProjectGlyphs.vector(it), it) }
        assertEquals("concierge-bell", ProjectIconChoices.glyphs(personal = true).first())
        assertFalse("concierge-bell" in ProjectIconChoices.glyphs(personal = false))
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
}
