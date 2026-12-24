package com.specwithcode.android.ui.components

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.MenuBook
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.filled.ShowChart
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.AutoFixHigh
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Code
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Eco
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.Email
import androidx.compose.material.icons.filled.EmojiEvents
import androidx.compose.material.icons.filled.Face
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
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.RocketLaunch
import androidx.compose.material.icons.filled.RoomService
import androidx.compose.material.icons.filled.Science
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.ShoppingCart
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.filled.SportsEsports
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.filled.Store
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.ThumbUp
import androidx.compose.material.icons.filled.TrackChanges
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.ViewKanban
import androidx.compose.material.icons.filled.Widgets
import androidx.compose.material.icons.filled.Work
import androidx.compose.ui.graphics.vector.ImageVector
import com.specwithcode.android.ui.theme.WeaveTint
import java.text.Normalizer

/**
 * How a project looks when it has no chosen icon, the same on every screen: the iPhone's
 * `ProjectAvatar.tintName(for:)` and `identityMonogram`, which follow the desktop's
 * `deriveProjectIdentity`.
 */
object ProjectIdentity {
    /** The generated tint name for a project without an icon: same algorithm and palette order as the desktop. */
    fun tintName(title: String): String {
        val seed = Normalizer.normalize(title, Normalizer.Form.NFKC).trim().lowercase().ifEmpty { "project" }
        val palette = WeaveTint.entries
        var index = 0
        seed.codePoints().forEach { scalar -> index = (index * 31 + scalar) % palette.size }
        return palette[index].name.lowercase()
    }

    /**
     * The generated initials for a project without an icon: the first letter, then a digit from the
     * first word, else the last word's first letter, else the first word's last letter. Leading
     * numbers are skipped when a word with letters follows them.
     */
    fun identityMonogram(title: String): String {
        val normalized = Normalizer.normalize(title, Normalizer.Form.NFKC).trim()
        var words = mutableListOf<List<Int>>()
        var current = mutableListOf<Int>()
        normalized.codePoints().forEach { cp ->
            if (Character.isLetter(cp) || isNumber(cp)) {
                current += cp
            } else if (current.isNotEmpty()) {
                words += current
                current = mutableListOf()
            }
        }
        if (current.isNotEmpty()) words += current
        val lettered = words.indexOfFirst { word -> word.any(Character::isLetter) }
        if (lettered > 0) words = words.drop(lettered).toMutableList()
        val firstWord = words.firstOrNull() ?: return "PR"
        val first = firstWord.first()
        val second = firstWord.drop(1).firstOrNull(::isNumber)
            ?: (if (words.size > 1) words.last().first() else firstWord.last())
        return String(intArrayOf(first, second), 0, 2).uppercase().take(2)
    }

    /** Up to two letters from a chosen monogram: the first letters of two words, else its first two. */
    fun monogram(text: String): String {
        if (text.isEmpty()) return "?"
        val words = text.split(' ', '-', '_').filter { it.isNotEmpty() }
        val letters = if (words.size >= 2) words.take(2).joinToString("") { it.take(1) } else text.take(2)
        return letters.uppercase()
    }

    /** Brain and padlock emoji are retired; a project that saved one is drawn with a stand-in. */
    fun displayEmoji(emoji: String): String = retiredEmoji[emoji] ?: retiredEmoji[emoji.replace("\uFE0F", "")] ?: emoji

    private val retiredEmoji = mapOf(
        "\uD83E\uDDE0" to "\uD83D\uDCA1",
        "\uD83D\uDD12" to "\uD83D\uDEE1\uFE0F",
        "\uD83D\uDD13" to "\uD83D\uDEE1\uFE0F",
        "\uD83D\uDD10" to "\uD83D\uDD11",
        "\uD83D\uDD0F" to "\uD83D\uDD8B\uFE0F",
    )

    private fun isNumber(cp: Int): Boolean = when (Character.getType(cp).toByte()) {
        Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
        else -> false
    }

    /**
     * The glyph for a Lucide icon name a project stores, from the icons this app carries; a folder
     * when there is no close match, as on the iPhone.
     */
    fun lucideIcon(name: String): ImageVector = glyph(name) ?: Icons.Filled.Folder

    /** The nearest Material symbol for a Lucide name, or null when the app has none (port of `WeaveLucide`). */
    fun glyph(name: String): ImageVector? = name.trim().lowercase().let { extended[it] ?: lucide[it] }

    /** The icon picker's glyphs and other names with a close Material match. */
    private val extended: Map<String, ImageVector> = mapOf(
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

    /** Further names drawn with the nearest core icon. */
    private val lucide: Map<String, ImageVector> by lazy {
        buildMap {
            fun map(icon: ImageVector, vararg names: String) = names.forEach { put(it, icon) }
            map(Icons.Filled.Home, "house", "home")
            map(Icons.Filled.Settings, "settings", "cog", "sliders-horizontal", "server-cog", "cloud-cog")
            map(Icons.Filled.Star, "star", "sparkles", "award", "medal", "trophy")
            map(Icons.Filled.Favorite, "heart")
            map(Icons.Filled.Search, "search", "scan-eye", "microscope", "telescope", "eye")
            map(Icons.Filled.Person, "user", "users", "contact", "baby")
            map(Icons.Filled.ThumbUp, "handshake")
            map(Icons.Filled.Email, "mail", "inbox")
            map(Icons.Filled.Phone, "phone", "smartphone")
            map(Icons.Filled.Place, "map-pin", "map", "compass")
            map(Icons.Filled.ShoppingCart, "shopping-cart", "shopping-bag", "store")
            map(Icons.Filled.Build, "wrench", "hammer")
            map(Icons.Filled.Lock, "lock", "shield", "shield-check", "key-round", "fingerprint")
            map(Icons.Filled.Notifications, "bell", "concierge-bell", "megaphone")
            map(Icons.Filled.DateRange, "calendar", "clock", "timer")
            map(Icons.Filled.Face, "smile")
            map(Icons.AutoMirrored.Filled.Send, "send")
            map(Icons.AutoMirrored.Filled.List, "list-checks", "list-todo", "clipboard-list", "kanban")
            map(Icons.Filled.Edit, "pencil", "pen-tool", "notebook-pen", "feather", "brush")
            map(Icons.Filled.PlayArrow, "film", "clapperboard")
            map(Icons.Filled.Folder, "folder", "folder-code", "folder-open", "folder-git-2")
        }
    }
}
