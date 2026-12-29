package com.specwithcode.android

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Folder
import com.specwithcode.android.ui.components.ProjectIdentity
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** A project without an icon must look the same on the phone as on the desktop and the iPhone (ProjectIdentityTests). */
class ProjectIdentityTest {
    @Test fun initialsMatchTheDesktop() {
        val cases = listOf(
            "Nebula" to "NA", "Silver Orchard" to "SO", "Quiet Lantern Workshop" to "QW",
            "m7forge" to "M7", "M7 Forge" to "M7", "X" to "XX", "---" to "PR",
            "1164 handoff move check" to "HC", "1164 handoff" to "HF", "2048" to "20",
        )
        for ((name, expected) in cases) assertEquals(expected, ProjectIdentity.identityMonogram(name), name)
        for (name in listOf("sketchmate-studio", "A very long project name", "文書")) {
            assertTrue(ProjectIdentity.identityMonogram(name).codePointCount(0, ProjectIdentity.identityMonogram(name).length) <= 2, name)
        }
    }

    @Test fun coloursMatchTheDesktop() {
        val cases = listOf(
            "Nebula" to "red", "Silver Orchard" to "sky", "specweave" to "fuchsia",
            "EasyChamp" to "violet", "sketchmate" to "amber", "文書" to "violet", "" to "fuchsia",
        )
        for ((name, expected) in cases) assertEquals(expected, ProjectIdentity.tintName(name), name)
        assertEquals(ProjectIdentity.tintName("Nebula"), ProjectIdentity.tintName("  NEBULA  "))
    }

    @Test fun chosenMonogramsRetiredEmojiAndGlyphs() {
        assertEquals("VS", ProjectIdentity.monogram("vskill"))
        assertEquals("SM", ProjectIdentity.monogram("sketch-mate"))
        assertEquals("\uD83D\uDCA1", ProjectIdentity.displayEmoji("\uD83E\uDDE0"))
        assertEquals("\uD83D\uDE80", ProjectIdentity.displayEmoji("\uD83D\uDE80"))
        // A Lucide name the app has no glyph for draws a folder, never initials.
        assertEquals(Icons.Filled.Folder, ProjectIdentity.lucideIcon("unknown-icon"))
        assertNotEquals(Icons.Filled.Folder, ProjectIdentity.lucideIcon("Wrench"))
    }
}
