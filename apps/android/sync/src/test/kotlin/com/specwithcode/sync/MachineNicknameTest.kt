package com.specwithcode.sync

import com.specwithcode.wire.MachineColor
import com.specwithcode.wire.MachineNicknameEntry
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class MachineNicknameTest {
    @Test fun theNewestStampWinsAcrossMachines() {
        val merged = MachineNickname.merge(
            listOf(
                mapOf("env-1" to MachineNicknameEntry("Old", "2026-11-01T00:00:00.000Z")),
                mapOf("env-1" to MachineNicknameEntry("New", "2026-11-02T00:00:00.000Z"), "env-2" to MachineNicknameEntry("Minis", "2026-11-01T00:00:00.000Z")),
            ),
        )
        assertEquals(mapOf("env-1" to "New", "env-2" to "Minis"), merged)
    }

    @Test fun equalStampsKeepTheGreaterNameSoEveryDeviceAgrees() {
        val stamp = "2026-11-01T00:00:00.000Z"
        val one = MachineNickname.merge(listOf(mapOf("e" to MachineNicknameEntry("Alpha", stamp)), mapOf("e" to MachineNicknameEntry("Beta", stamp))))
        val other = MachineNickname.merge(listOf(mapOf("e" to MachineNicknameEntry("Beta", stamp)), mapOf("e" to MachineNicknameEntry("Alpha", stamp))))
        assertEquals("Beta", one["e"])
        assertEquals(one, other)
    }

    @Test fun anUnreadableStampLosesToAnyRealOne() {
        val merged = MachineNickname.merge(
            listOf(mapOf("e" to MachineNicknameEntry("Real", "2020-01-01T00:00:00.000Z")), mapOf("e" to MachineNicknameEntry("Junk", "not a date"))),
        )
        assertEquals("Real", merged["e"])
    }

    @Test fun resolveUsesTheNicknameThenTheShortNameThenTheId() {
        assertEquals("Studio", MachineNickname.resolve("e", "Sam's MacBook M4MAX", mapOf("e" to "  Studio ")))
        assertEquals("MacBook M4MAX", MachineNickname.resolve("e", "Sam's MacBook M4MAX"))
        // An empty nickname is a reset to the default name.
        assertEquals("MacBook M4MAX", MachineNickname.resolve("e", "Sam's MacBook M4MAX", mapOf("e" to "")))
        assertEquals("e", MachineNickname.resolve("e", " "))
        // A macOS host name with a no-break space reads as on iPhone.
        assertEquals("MacBook", MachineNickname.shortName("Sam's\u00A0MacBook"))
        assertEquals("A B", MachineNickname.normalize("A\u202FB"))
        assertNull(MachineNickname.known("e", ""))
    }

    @Test fun normalizeCollapsesSpacesAndKeepsSixteenUnitsWithoutSplittingACharacter() {
        assertEquals("Build box", MachineNickname.normalize("  Build \n  box "))
        assertEquals("abcdefghijklmnop", MachineNickname.normalize("abcdefghijklmnopqrstuvwxyz"))
        // Fifteen letters and an emoji (two UTF-16 units) is seventeen: the emoji is dropped whole.
        assertEquals("abcdefghijklmno", MachineNickname.normalize("abcdefghijklmno🚀"))
    }

    @Test fun colorsMatchTheDesktopsAssignment() {
        fun entry(color: MachineColor? = null) = MachineNicknameEntry("x", "2026-10-20T10:00:00.000Z", color)
        // What the shared `assignMachineColors` gives for the same ids and entries.
        val colors = MachineNickname.colors(listOf("env-1", "env-2", "env-3", "env-4", "zed"), mapOf("env-2" to entry(MachineColor.Teal), "named" to entry()))
        assertEquals(
            mapOf(
                "env-2" to MachineColor.Teal, "named" to MachineColor.Orange, "env-1" to MachineColor.Slate,
                "env-3" to MachineColor.Violet, "env-4" to MachineColor.Green, "zed" to MachineColor.Blue,
            ),
            colors,
        )
    }

    @Test fun mergeNeverDropsAChosenColor() {
        val chosen = mapOf("a" to MachineNicknameEntry("Old", "2026-10-20T10:00:00.000Z", MachineColor.Rose))
        val renamed = mapOf("a" to MachineNicknameEntry("New", "2026-10-20T11:00:00.000Z"))
        for (maps in listOf(listOf(chosen, renamed), listOf(renamed, chosen))) {
            val merged = MachineNickname.mergeEntries(maps)["a"]
            assertEquals("New", merged?.name)
            assertEquals(MachineColor.Rose, merged?.color)
        }
    }

    @Test fun theNewestChosenColorWinsInAnyOrder() {
        fun entry(at: String, color: MachineColor?) = mapOf("a" to MachineNicknameEntry("Office", "2026-10-20T$at:00:00.000Z", color))
        val rose = entry("10", MachineColor.Rose)
        val teal = entry("11", MachineColor.Teal)
        val plain = entry("12", null)
        val orders = listOf(
            listOf(rose, teal, plain), listOf(rose, plain, teal), listOf(teal, rose, plain),
            listOf(teal, plain, rose), listOf(plain, rose, teal), listOf(plain, teal, rose),
        )
        for (maps in orders) {
            val merged = MachineNickname.mergeEntries(maps)["a"]
            assertEquals(MachineColor.Teal, merged?.color)
            assertEquals("2026-10-20T12:00:00.000Z", merged?.updatedAt)
        }
    }

    /** Two sockets merged on their own, kept on the phone, then merged together. */
    @Test fun mergingByMachineFirstGivesTheSameAnswer() {
        fun entry(at: String, color: MachineColor?) = MachineNicknameEntry("Office $at", "2026-10-20T$at:00:00.000Z", color)
        val all = listOf(entry("10", MachineColor.Rose), entry("11", MachineColor.Teal), entry("12", null), entry("11", MachineColor.Amber), entry("09", null)).map { mapOf("a" to it) }
        val expected = MachineNickname.mergeEntries(all)
        assertEquals("Office 12", expected["a"]?.name)
        assertEquals(MachineColor.Teal, expected["a"]?.color)
        val serializer = MapSerializer(String.serializer(), MachineNicknameEntry.serializer())
        for (mask in 0 until (1 shl all.size)) {
            val parts = listOf(true, false).map { side -> MachineNickname.mergeEntries(all.indices.filter { ((mask shr it) and 1 == 1) == side }.map { all[it] }) }
            for (order in listOf(parts, parts.reversed())) {
                val kept = order.map { WireJson.decodeFromString(serializer, WireJson.encodeToString(serializer, it)) }
                assertEquals(expected, MachineNickname.mergeEntries(kept))
            }
        }
    }

    @Test fun aColorlessRenameKeepsTheColorThePhoneHeld() {
        val known = mapOf("a" to MachineNicknameEntry("Old", "2026-10-20T10:00:00.000Z", MachineColor.Rose))
        val live = mapOf("a" to MachineNicknameEntry("New", "2026-10-20T11:00:00.000Z"), "b" to MachineNicknameEntry("Bee", "2026-10-20T11:00:00.000Z"))
        val kept = MachineNickname.keepingColors(known, live)
        assertEquals("New", kept["a"]?.name)
        assertEquals(MachineColor.Rose, kept["a"]?.color)
        assertEquals(setOf("a", "b"), kept.keys)
    }

    @Test fun edgeSpacesAreTrimmedAsTheWebTrimsThem() {
        assertEquals("1234567890123456", MachineNickname.normalize("\u00A01234567890123456"))
        assertEquals("1234567890123456", MachineNickname.normalize("\uFEFF1234567890123456"))
        assertEquals("Mac", MachineNickname.shortName("\u202FSam's Mac\u2007"))
        assertEquals("Mac", MachineNickname.shortName("\uFEFFSam's Mac"))
    }
}
