package com.specwithcode.sync

import com.specwithcode.sync.OnePercyTest.Companion.LINK
import com.specwithcode.sync.OnePercyTest.Companion.desktop
import com.specwithcode.sync.OnePercyTest.Companion.fleet
import com.specwithcode.sync.OnePercyTest.Companion.laptop
import com.specwithcode.sync.OnePercyTest.Companion.studio
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Which machine a linked Persi talks to: a choice made on the phone leads, automatic keeps its
 * seat when another machine answers later, and a stand-in hands back once the choice is
 * connected again. Studio has the lower environment id.
 */
class AideSeatChoiceTest {
    /** One publish: the rows, and the choice with the talk seat remembered, as the engine keeps it. */
    private class Publisher(var choice: AideLink.Choice = AideLink.Choice()) {
        fun publish(offline: Set<String> = emptySet(), settling: Set<String> = emptySet(), runner: ProjectRef? = null): ProjectRef? {
            val output = ShellSummaries.build(fleet(runner, offline, settling), aideChoice = choice)
            choice = choice.remembering(output.aideTalk)
            return output.aide?.ref
        }
    }

    @Test fun aMachineThatAnswersLaterNeverTakesPersi() {
        val one = Publisher()
        assertEquals(laptop, one.publish(offline = setOf(studio.environmentId)))
        assertEquals(laptop, one.choice.last[LINK])
        assertEquals(laptop, one.publish())
        val other = Publisher()
        assertEquals(studio, other.publish(offline = setOf(laptop.environmentId)))
        assertEquals(studio, other.publish())
    }

    @Test fun theFirstPickIsTheSameWhicheverMachineAnswersFirst() {
        for (first in listOf(studio, laptop)) {
            val p = Publisher()
            val second = if (first == studio) laptop else studio
            assertEquals(studio, p.publish(settling = setOf(studio.environmentId, laptop.environmentId)))
            assertEquals(studio, p.publish(settling = setOf(second.environmentId)))
            assertEquals(studio, p.publish())
            assertEquals(studio, p.choice.last[LINK])
        }
        // Nothing is remembered until the seat is online.
        val waiting = Publisher()
        waiting.publish(settling = setOf(studio.environmentId))
        assertTrue(waiting.choice.last.isEmpty())
    }

    @Test fun theLastSeatIsKeptOnTheNextLaunch() {
        val p = Publisher(AideLink.Choice(last = mapOf(LINK to laptop)))
        assertEquals(laptop, p.publish(settling = setOf(laptop.environmentId)))
        assertEquals(laptop, p.publish())
        assertEquals(laptop, p.publish(runner = studio))
    }

    @Test fun automaticMovesOnlyWhenItsMachineIsGone() {
        val p = Publisher(AideLink.Choice(last = mapOf(LINK to laptop)))
        assertEquals(studio, p.publish(offline = setOf(laptop.environmentId)))
        assertEquals(studio, p.choice.last[LINK])
        assertEquals(studio, p.publish())
    }

    @Test fun automaticLeavesASeatThatCannotTakeSends() {
        val machines = fleet().mapIndexed { i, m -> if (i == 1) m.copy(canOperate = false) else m }
        assertEquals(studio, ShellSummaries.build(machines, aideChoice = AideLink.Choice(last = mapOf(LINK to laptop))).aide?.ref)
    }

    @Test fun theChosenMachineLeadsWhileItIsReached() {
        val p = Publisher(AideLink.Choice(picks = mapOf(LINK to laptop), last = mapOf(LINK to studio)))
        assertEquals(laptop, p.publish(runner = studio))
        assertEquals(laptop, p.publish(settling = setOf(laptop.environmentId)))
        assertEquals(studio, p.publish(offline = setOf(laptop.environmentId)))
        assertEquals(laptop, p.choice.picks[LINK])
        assertEquals(laptop, p.publish())
    }

    @Test fun aChoiceThatIsNoLongerASeatIsIgnored() {
        assertEquals(studio, Publisher(AideLink.Choice(picks = mapOf(LINK to ProjectRef("env-gone", "percy")))).publish(runner = studio))
        assertEquals(studio, Publisher(AideLink.Choice(picks = mapOf("other-link" to laptop))).publish(runner = studio))
    }

    @Test fun theRowNamesTheChosenSeatAsTheOneThePhoneTalksTo() {
        val output = ShellSummaries.build(fleet(runner = studio), aideChoice = AideLink.Choice(picks = mapOf(LINK to laptop)))
        val row = assertNotNull(output.aide)
        assertEquals("Laptop", row.machineLabel)
        assertEquals(listOf(laptop, studio), row.members.map { it.ref })
        assertEquals(listOf(true, false), row.members.map { it.isCoordinator })
        assertEquals(output.threadsByProject[studio], output.threadsByProject[laptop])
    }

    @Test fun theStoreKeepsBothAcrossLaunches() {
        val preferences = MemoryPhonePreferences()
        val store = AideSeatStore(preferences)
        assertEquals(AideLink.Choice(), store.choice)
        store.save(AideLink.Choice(picks = mapOf(LINK to laptop), last = mapOf(LINK to studio)))
        assertEquals(AideLink.Choice(picks = mapOf(LINK to laptop), last = mapOf(LINK to studio)), AideSeatStore(preferences).choice)
        store.save(AideLink.Choice(last = mapOf(LINK to studio)))
        assertTrue(AideSeatStore(preferences).choice.picks.isEmpty())
        // With no preferences it lasts as long as the store.
        val memory = AideSeatStore(null)
        memory.save(AideLink.Choice(picks = mapOf(LINK to laptop)))
        assertEquals(laptop, memory.choice.picks[LINK])
    }

    // Return to the chosen machine (Laptop is the choice; Studio runs the routines and stands in).

    /** The linked row. `awaiting` machines are not connected, past the grace, with their attempt still out. */
    private fun row(pick: ProjectRef? = null, offline: Set<String> = emptySet(), awaiting: Set<String> = emptySet()): ProjectSummary {
        val machines = fleet(runner = studio, offline = offline + awaiting).map { if (it.environmentId in awaiting) it.copy(awaiting = true) else it }
        val choice = AideLink.Choice(picks = if (pick == null) emptyMap() else mapOf(LINK to pick))
        return assertNotNull(ShellSummaries.build(machines, aideChoice = choice).aide)
    }

    @Test fun aMachineInsideItsGraceIsAlsoAwaitingAndAnOnlineOneIsNot() {
        assertTrue(ShellSummaries.Machine("e", "E", online = false, snapshot = null, settling = true).isAwaiting)
        assertFalse(ShellSummaries.Machine("e", "E", online = true, snapshot = null, settling = true, awaiting = true).isAwaiting)
        assertFalse(ShellSummaries.Machine("e", "E", online = false, snapshot = null).isAwaiting)
    }

    @Test fun theChoiceLeadsUntilItsAttemptHasEnded() {
        val waiting = row(pick = laptop, awaiting = setOf(laptop.environmentId))
        assertEquals(laptop, waiting.ref)
        val member = assertNotNull(waiting.members.firstOrNull { it.ref == laptop })
        assertTrue(member.showsMachineOffline && member.machineAwaiting)
        val failed = row(pick = laptop, offline = setOf(laptop.environmentId))
        assertEquals(studio, failed.ref)
        assertEquals(false, failed.members.firstOrNull { it.ref == laptop }?.machineAwaiting)
        // With no choice, a machine still being tried does not take the seat,
        // and the seat automatic used last keeps it while it is being tried.
        assertEquals(studio, row(awaiting = setOf(laptop.environmentId)).ref)
        val machines = fleet(runner = studio, offline = setOf(laptop.environmentId))
        val tried = machines.mapIndexed { i, m -> if (i == 1) m.copy(awaiting = true) else m }
        assertEquals(laptop, ShellSummaries.build(tried, aideChoice = AideLink.Choice(last = mapOf(LINK to laptop))).aide?.ref)
        assertEquals(studio, ShellSummaries.build(machines, aideChoice = AideLink.Choice(last = mapOf(LINK to laptop))).aide?.ref)
    }

    @Test fun anOpenChatKeepsItsSeatUntilItsMachinesAttemptHasEnded() {
        assertEquals(laptop, row(awaiting = setOf(laptop.environmentId)).aideSeat(laptop))
        assertEquals(studio, row(offline = setOf(laptop.environmentId)).aideSeat(laptop))
    }

    @Test fun theChatGoesBackOnlyToAConnectedChoice() {
        val back = row(pick = laptop)
        assertEquals(laptop, back.aideReturnSeat(studio, laptop))
        assertNull(back.aideReturnSeat(laptop, laptop))
        assertNull(back.aideReturnSeat(studio, null))
        assertNull(back.aideReturnSeat(desktop, laptop))
        assertNull(back.aideReturnSeat(null, laptop))
        assertNull(row(pick = laptop, offline = setOf(laptop.environmentId)).aideReturnSeat(studio, laptop))
        assertNull(row(pick = laptop, awaiting = setOf(laptop.environmentId)).aideReturnSeat(studio, laptop))
        val settling = assertNotNull(ShellSummaries.build(fleet(runner = studio, settling = setOf(laptop.environmentId)), aideChoice = AideLink.Choice(picks = mapOf(LINK to laptop))).aide)
        assertNull(settling.aideReturnSeat(studio, laptop))
    }

    @Test fun theChatSaysWhichMachineAnswersForTheChoice() {
        val away = row(pick = laptop, offline = setOf(laptop.environmentId))
        assertNotNull(away.aideStandInLine(studio, laptop))
        assertNull(away.aideStandInLine(studio, null))
        assertNull(away.aideStandInLine(laptop, laptop))
        val back = row(pick = laptop)
        assertNull(back.aideStandInLine(studio, laptop))
        assertNull(back.aideStandInLine(laptop, laptop))
    }
}
