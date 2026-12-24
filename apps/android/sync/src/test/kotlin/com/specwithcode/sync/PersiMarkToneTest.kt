package com.specwithcode.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** Persi shows its mark where the iPhone does (port of `PersiMarkTests`). */
class PersiMarkToneTest {
    private fun summary(icon: ProjectIcon, kind: ProjectKind) =
        ProjectSummary(ref = ProjectRef("env", "p"), title = "Persi", icon = icon, kind = kind, machineLabel = "Studio", machineOnline = true)

    @Test fun theAssistantsBellAndSparklesDrawAsTheMark() {
        assertEquals(PersiMarkTone.Lavender, summary(ProjectIcon.Symbol("concierge-bell", "violet"), ProjectKind.Personal).persiMarkTone)
        assertEquals(PersiMarkTone.Gold, summary(ProjectIcon.Symbol("sparkles", "amber"), ProjectKind.Personal).persiMarkTone)
        assertEquals(PersiMarkTone.Lavender, ProjectIcon.Symbol("Concierge-Bell", null).persiMarkTone(personal = true))
    }

    @Test fun anotherChosenIconKeepsItsGlyph() {
        assertNull(summary(ProjectIcon.Symbol("compass", "teal"), ProjectKind.Personal).persiMarkTone)
        assertNull(summary(ProjectIcon.Emoji("\uD83D\uDE80"), ProjectKind.Personal).persiMarkTone)
        assertNull(summary(ProjectIcon.None, ProjectKind.Personal).persiMarkTone)
    }

    @Test fun aProjectNeverShowsTheMark() {
        assertNull(summary(ProjectIcon.Symbol("sparkles", "amber"), ProjectKind.Code).persiMarkTone)
        assertNull(ProjectIcon.Symbol("concierge-bell", "violet").persiMarkTone(personal = false))
    }
}
