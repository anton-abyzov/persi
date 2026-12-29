package com.specwithcode.sync

import com.specwithcode.wire.MachineColor
import com.specwithcode.wire.MachineNicknameEntry
import com.specwithcode.wire.WireDates

/**
 * The short name a machine goes by on thread rows, the coordinator switcher and notices ("M4",
 * "Minis"). Mirrors the web's `resolveMachineNickname`: the user's nickname for the machine's
 * environment id when one is set, else its short name. Never shorten a resolved name again.
 */
object MachineNickname {
    /** Longest nickname the user can set, in UTF-16 units. */
    const val MAXIMUM_LENGTH = 16

    /**
     * Unicode whitespace, as the web and iPhone read it: a macOS host name often holds a no-break
     * space. Spelled out because `\s` differs between the JVM and Android's ICU, and ICU refuses
     * the `(?U)` flag.
     */
    private const val SPACES = "\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"
    private val possessive = Regex("^[^$SPACES'’]+['’]s[$SPACES]+")
    private val whitespace = Regex("[$SPACES]+")
    private val edges = Regex("^[$SPACES]+|[$SPACES]+$")

    /** Trims as the web's `String.trim()` does: Kotlin's [trim] keeps U+FEFF. */
    private fun String.trimSpaces(): String = replace(edges, "")

    /**
     * Every machine's nickname, from the settings of all the machines the phone knows. Mirrors
     * the shared `mergeMachineNicknames`: the newest stamp wins, and equal stamps keep the
     * greater name so every device agrees.
     */
    fun merge(maps: List<Map<String, MachineNicknameEntry>>): Map<String, String> = mergeEntries(maps).mapValues { it.value.name }

    /**
     * [merge] with each machine's whole entry. Name and colour each keep their newest stated
     * value by the stamp it was chosen at, so an entry that states no colour (a rename made on an
     * older build) takes the newest one another states, and merging again in any order or
     * grouping gives the same answer.
     */
    fun mergeEntries(maps: List<Map<String, MachineNicknameEntry>>): Map<String, MachineNicknameEntry> {
        val merged = LinkedHashMap<String, MachineNicknameEntry>()
        for (map in maps) {
            for ((environmentId, entry) in map) merged[environmentId] = newer(merged[environmentId], entry)
        }
        return merged
    }

    /** [entries] by name as they are, each with the newer of its own colour and the one [known] holds for its machine. */
    fun keepingColors(known: Map<String, MachineNicknameEntry>, entries: Map<String, MachineNicknameEntry>): Map<String, MachineNicknameEntry> =
        entries.mapValues { (id, entry) -> known[id]?.let { withNewestColor(entry, entry, it) } ?: entry }

    internal fun newer(current: MachineNicknameEntry?, incoming: MachineNicknameEntry): MachineNicknameEntry {
        current ?: return incoming
        return withNewestColor(if (nameWins(incoming, current)) incoming else current, current, incoming)
    }

    private fun withNewestColor(named: MachineNicknameEntry, a: MachineNicknameEntry, b: MachineNicknameEntry): MachineNicknameEntry {
        val chosen = if (a.color == null || (b.color != null && colorWins(b, a))) b else a
        val chosenAt = chosen.colorUpdatedAt ?: chosen.updatedAt
        return named.copy(
            color = chosen.color,
            colorUpdatedAt = if (chosen.color == null || chosenAt == named.updatedAt) null else chosenAt,
        )
    }

    private fun nameWins(incoming: MachineNicknameEntry, current: MachineNicknameEntry): Boolean {
        val difference = stamp(incoming.updatedAt) - stamp(current.updatedAt)
        if (difference != 0L) return difference > 0
        // Kotlin compares strings by UTF-16 code unit, as JavaScript does.
        return current.name < incoming.name
    }

    private fun colorWins(incoming: MachineNicknameEntry, current: MachineNicknameEntry): Boolean {
        val difference = stamp(incoming.colorUpdatedAt ?: incoming.updatedAt) - stamp(current.colorUpdatedAt ?: current.updatedAt)
        if (difference != 0L) return difference > 0
        return (incoming.color?.rawValue ?: "") > (current.color?.rawValue ?: "")
    }

    /**
     * Every known machine's colour: the one picked for it, else a default from its id, stepping
     * past colours already taken. Machines with an entry settle first, from the synced entries
     * alone. Mirrors the shared `assignMachineColors`, so phone and desktop show one machine in
     * one colour.
     */
    fun colors(environmentIds: Iterable<String>, entries: Map<String, MachineNicknameEntry>): Map<String, MachineColor> {
        val named = entries.keys.sorted()
        val others = (environmentIds.toSet() - entries.keys).sorted()
        val colors = LinkedHashMap<String, MachineColor>()
        for ((id, entry) in entries) entry.color?.let { colors[id] = it }
        val taken = colors.values.toMutableSet()
        val all = MachineColor.entries
        for (id in named + others) {
            if (colors[id] != null) continue
            val start = (hash(id).toLong() and 0xffffffffL).rem(all.size).toInt()
            val color = all.indices.map { all[(start + it) % all.size] }.firstOrNull { it !in taken } ?: all[start]
            colors[id] = color
            taken += color
        }
        return colors
    }

    /** FNV-1a over UTF-16 units, as the web hashes a machine id. */
    private fun hash(id: String): Int {
        var value = 0x811c9dc5.toInt()
        for (unit in id) value = (value xor unit.code) * 0x01000193
        return value
    }

    /** Milliseconds, as `Date.parse`; an unreadable stamp loses to any real one. */
    private fun stamp(updatedAt: String): Long = WireDates.parse(updatedAt)?.toEpochMilli() ?: 0L

    /** The machine's nickname, else its label without the owner, else its id. */
    fun resolve(environmentId: String, label: String, nicknames: Map<String, String> = emptyMap()): String =
        known(environmentId, label, nicknames) ?: environmentId

    /** The nickname or the label without the owner; null when neither names it. */
    fun known(environmentId: String, label: String, nicknames: Map<String, String> = emptyMap()): String? {
        val nickname = normalize(nicknames[environmentId].orEmpty())
        if (nickname.isNotEmpty()) return nickname
        return shortName(label).ifEmpty { null }
    }

    /**
     * Mirrors the shared `normalizeMachineNickname`: trims, collapses inner whitespace and keeps
     * the first 16 UTF-16 units, never splitting a character.
     */
    fun normalize(name: String): String {
        val collapsed = name.trimSpaces().replace(whitespace, " ")
        val kept = StringBuilder()
        var index = 0
        while (index < collapsed.length) {
            val codePoint = collapsed.codePointAt(index)
            val units = Character.charCount(codePoint)
            if (kept.length + units > MAXIMUM_LENGTH) break
            kept.appendCodePoint(codePoint)
            index += units
        }
        return kept.toString().trimSpaces()
    }

    /**
     * Drops a possessive owner prefix: "Sam's MacBook M4MAX" reads "MacBook M4MAX". Every
     * machine is the user's own, so the owner adds nothing.
     */
    fun shortName(label: String): String {
        val trimmed = label.trimSpaces()
        val match = possessive.find(trimmed) ?: return trimmed
        val rest = trimmed.substring(match.range.last + 1)
        return rest.ifEmpty { trimmed }
    }
}
