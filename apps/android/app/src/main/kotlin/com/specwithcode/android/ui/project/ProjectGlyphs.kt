package com.specwithcode.android.ui.project

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.MenuBook
import androidx.compose.material.icons.automirrored.filled.ShowChart
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.AutoFixHigh
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Code
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Eco
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.EmojiEvents
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FitnessCenter
import androidx.compose.material.icons.filled.Flight
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Inventory2
import androidx.compose.material.icons.filled.Lan
import androidx.compose.material.icons.filled.Laptop
import androidx.compose.material.icons.filled.Layers
import androidx.compose.material.icons.filled.LocalFireDepartment
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.RocketLaunch
import androidx.compose.material.icons.filled.RoomService
import androidx.compose.material.icons.filled.Science
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.filled.SportsEsports
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.filled.Store
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.TrackChanges
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.ViewKanban
import androidx.compose.material.icons.filled.Widgets
import androidx.compose.material.icons.filled.Work
import androidx.compose.ui.graphics.vector.ImageVector
import java.text.Normalizer

/**
 * Lucide icon names, as the desktop stores them, drawn with the nearest Material symbol. Port of
 * the iPhone's `WeaveLucide`; an unknown name draws the project's initials.
 */
object ProjectGlyphs {
    private val vectors: Map<String, ImageVector> = mapOf(
        "code" to Icons.Filled.Code,
        "terminal" to Icons.Filled.Terminal,
        "sparkles" to Icons.Filled.AutoAwesome,
        "cpu" to Icons.Filled.Memory,
        "globe" to Icons.Filled.Public,
        "server" to Icons.Filled.Dns,
        "network" to Icons.Filled.Lan,
        "wand-sparkles" to Icons.Filled.AutoFixHigh,
        "database" to Icons.Filled.Storage,
        "cloud" to Icons.Filled.Cloud,
        "smartphone" to Icons.Filled.Smartphone,
        "laptop" to Icons.Filled.Laptop,
        "layers" to Icons.Filled.Layers,
        "blocks" to Icons.Filled.Widgets,
        "package" to Icons.Filled.Inventory2,
        "workflow" to Icons.Filled.AccountTree,
        "flask-conical" to Icons.Filled.Science,
        "atom" to Icons.Filled.Hub,
        "wrench" to Icons.Filled.Build,
        "shield-check" to Icons.Filled.VerifiedUser,
        "zap" to Icons.Filled.Bolt,
        "flame" to Icons.Filled.LocalFireDepartment,
        "book-open" to Icons.AutoMirrored.Filled.MenuBook,
        "notebook-pen" to Icons.Filled.EditNote,
        "chart-line" to Icons.AutoMirrored.Filled.ShowChart,
        "kanban" to Icons.Filled.ViewKanban,
        "palette" to Icons.Filled.Palette,
        "film" to Icons.Filled.Movie,
        "music" to Icons.Filled.MusicNote,
        "gamepad-2" to Icons.Filled.SportsEsports,
        "briefcase" to Icons.Filled.Work,
        "store" to Icons.Filled.Store,
        "trophy" to Icons.Filled.EmojiEvents,
        "target" to Icons.Filled.TrackChanges,
        "heart" to Icons.Filled.Favorite,
        "house" to Icons.Filled.Home,
        "leaf" to Icons.Filled.Eco,
        "map" to Icons.Filled.Map,
        "plane" to Icons.Filled.Flight,
        "dumbbell" to Icons.Filled.FitnessCenter,
        "concierge-bell" to Icons.Filled.RoomService,
        "rocket" to Icons.Filled.RocketLaunch,
        "folder" to Icons.Filled.Folder,
        "bot" to Icons.Filled.SmartToy,
    )

    fun vector(name: String): ImageVector? = vectors[name.trim().lowercase()]

    /** The 18 project tints in the desktop's order, which [tintName] indexes. */
    private val palette = listOf(
        "gray", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan",
        "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
    )

    /** The generated colour for a project without one: the desktop's `deriveProjectIdentity`. */
    fun tintName(title: String): String {
        val seed = Normalizer.normalize(title, Normalizer.Form.NFKC).trim().lowercase().ifEmpty { "project" }
        var index = 0
        var offset = 0
        while (offset < seed.length) {
            val scalar = seed.codePointAt(offset)
            index = (index * 31 + scalar) % palette.size
            offset += Character.charCount(scalar)
        }
        return palette[index]
    }

    /**
     * The generated initials, matching the desktop: the first letter, then a digit from the first
     * word, else the last word's first letter, else the first word's last letter. Leading words
     * without a letter are skipped.
     */
    fun identityMonogram(title: String): String {
        val normalized = Normalizer.normalize(title, Normalizer.Form.NFKC).trim()
        val words = mutableListOf<List<Int>>()
        var current = mutableListOf<Int>()
        normalized.codePoints().forEach { cp ->
            if (Character.isLetterOrDigit(cp)) {
                current.add(cp)
            } else if (current.isNotEmpty()) {
                words.add(current)
                current = mutableListOf()
            }
        }
        if (current.isNotEmpty()) words.add(current)
        val firstLettered = words.indexOfFirst { word -> word.any(Character::isLetter) }
        if (firstLettered > 0) repeat(firstLettered) { words.removeAt(0) }
        val firstWord = words.firstOrNull() ?: return "PR"
        val first = firstWord.first()
        val second = firstWord.drop(1).firstOrNull(Character::isDigit)
            ?: (if (words.size > 1) words.last().first() else firstWord.last())
        return (String(Character.toChars(first)) + String(Character.toChars(second))).uppercase().take(2)
    }
}
