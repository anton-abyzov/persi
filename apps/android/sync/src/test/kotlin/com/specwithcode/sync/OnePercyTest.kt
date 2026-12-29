package com.specwithcode.sync

import com.specwithcode.wire.CoordinatorBinding
import com.specwithcode.wire.CoordinatorBindingState
import com.specwithcode.wire.LogicalProject
import com.specwithcode.wire.LogicalProjectMember
import com.specwithcode.wire.ProjectShell
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.ThreadStatus
import com.specwithcode.wire.WorkspaceKind
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * One Persi for linked machines, as the iPhone's OnePercyTests: two linked seats, on Studio
 * and Laptop, and an assistant on Desktop that never joined.
 */
class OnePercyTest {
    companion object {
        const val LINK = "percy-link"
        val studio = ProjectRef("env-a-studio", "percy")
        val laptop = ProjectRef("env-b-laptop", "percy")
        val desktop = ProjectRef("env-c-desktop", "assistant")

        /** A machine's assistant. [members] names the link's seats; fewer than two is no link. */
        fun assistant(ref: ProjectRef, members: List<ProjectRef> = emptyList(), routineOwner: Boolean? = null, title: String = "Persi"): ProjectShell {
            val base = TestData.project(id = ref.projectId, title = "Assistant", root = "/assistant")
            var settings = base.workspaceSettings!!.copy(kind = WorkspaceKind.Personal)
            if (members.isNotEmpty()) {
                settings = settings.copy(
                    logicalProject = LogicalProject(LINK, title, "c", members.map { LogicalProjectMember(it.environmentId, it.projectId, "project-coordinator:${it.projectId}") }),
                    coordinatorBinding = CoordinatorBinding(epoch = 1, state = CoordinatorBindingState.Active, routineOwner = routineOwner),
                )
            }
            return base.copy(workspaceSettings = settings)
        }

        fun machine(ref: ProjectRef, label: String, project: ProjectShell?, threads: List<ThreadShell> = emptyList(), online: Boolean = true, settling: Boolean = false) =
            ShellSummaries.Machine(environmentId = ref.environmentId, label = label, online = online, settling = settling, snapshot = project?.let { ShellSnapshot(threads = threads, projects = listOf(it)) })

        fun chat(id: String, ref: ProjectRef, time: String): ThreadShell = TestData.thread(id = id, projectId = ref.projectId, updatedAt = "2026-11-24T$time:00.000Z")

        /** Studio and Laptop linked, Desktop on its own; [runner] runs the routines. */
        fun fleet(runner: ProjectRef? = null, offline: Set<String> = emptySet(), settling: Set<String> = emptySet()): List<ShellSummaries.Machine> {
            val seats = listOf(studio, laptop)
            fun flag(ref: ProjectRef): Boolean? = runner?.let { it == ref }
            fun up(ref: ProjectRef) = ref.environmentId !in offline && ref.environmentId !in settling
            return listOf(
                machine(studio, "Studio", assistant(studio, seats, flag(studio)), listOf(chat("s-old", studio, "08:00"), chat("s-new", studio, "12:00")), up(studio), studio.environmentId in settling),
                machine(laptop, "Laptop", assistant(laptop, seats, flag(laptop)), listOf(chat("l-mid", laptop, "10:00")), up(laptop), laptop.environmentId in settling),
                machine(desktop, "Desktop", assistant(desktop), listOf(chat("d-own", desktop, "11:00")), up(desktop)),
            )
        }
    }

    private fun List<ShellSummaries.Machine>.editProject(index: Int, change: (ProjectShell) -> ProjectShell): List<ShellSummaries.Machine> =
        mapIndexed { i, machine ->
            if (i != index) machine else machine.copy(snapshot = machine.snapshot!!.copy(projects = listOf(change(machine.snapshot!!.projects[0]))))
        }

    private fun ProjectShell.settings(change: (com.specwithcode.wire.ProjectWorkspaceSettings) -> com.specwithcode.wire.ProjectWorkspaceSettings) =
        copy(workspaceSettings = change(workspaceSettings!!))

    @Test fun linkedSeatsAreOneRowNamedByTheLink() {
        val machines = fleet(runner = studio).editProject(0) { p -> p.settings { it.copy(logicalProject = it.logicalProject!!.copy(title = "Our Persi")) } }
        val output = ShellSummaries.build(machines)
        assertEquals(2, output.aideSeats.size)
        val row = output.aideSeats.first()
        assertEquals(row, output.aide)
        assertTrue(row.isLinkedAide)
        assertEquals(LINK, row.logicalProjectId)
        assertEquals(listOf(studio, laptop), row.members.map { it.ref })
        assertTrue(row.contains(laptop))
        assertEquals("Our Persi", row.aideRowTitle)
        assertNull(row.aideRowSubtitle)
        assertTrue(row.aideOfflineLines.isEmpty())
    }

    @Test fun theLinkedRowSumsItsSeatsCounts() {
        val machines = fleet(runner = studio).mapIndexed { i, m ->
            if (i > 1) m else m.copy(snapshot = m.snapshot!!.copy(threads = m.snapshot!!.threads.mapIndexed { j, t ->
                if (j == 0) t.copy(latestRunId = "run-$i", activeRunId = "run-$i", status = ThreadStatus.Running) else t
            }))
        }
        val output = ShellSummaries.build(machines)
        assertEquals(2, output.aide?.workingCount)
        assertEquals(studio, output.aide?.ref)
        assertEquals(0, output.aideSeats.last().workingCount)
    }

    @Test fun anAssistantThatDidNotJoinKeepsItsRowAndSaysSo() {
        val output = ShellSummaries.build(fleet(runner = studio))
        val own = output.aideSeats.last()
        assertEquals(desktop, own.ref)
        assertFalse(own.isLinkedAide)
        assertTrue(own.aideNotJoined)
        assertEquals("not joined", own.aideRowSubtitle)
        assertEquals(listOf("d-own"), output.threadsByProject[desktop]?.map { it.ref.threadId })
        assertEquals(false, output.threadsByProject[studio]?.any { it.ref.threadId == "d-own" })
    }

    @Test fun thePhoneTalksToTheRoutineRunnerWhileItIsOnline() {
        val output = ShellSummaries.build(fleet(runner = laptop))
        assertEquals(laptop, output.aide?.ref)
        assertEquals(listOf(laptop, studio), output.aide?.members?.map { it.ref })
        assertEquals(true, output.aide?.members?.first()?.isCoordinator)
        assertEquals(true, output.aide?.machineOnline)
    }

    @Test fun aDepartedSeatCannotClaimTheLinkedConversation() {
        val machines = fleet().editProject(2) { assistant(desktop, listOf(studio, laptop, desktop), routineOwner = true) }
        val output = ShellSummaries.build(machines)
        val linked = assertNotNull(output.aide)
        assertEquals(studio, linked.ref)
        assertEquals(listOf(studio, laptop), linked.members.map { it.ref })
        assertEquals(listOf(studio, desktop), output.aideSeats.map { it.ref })
        assertEquals("not joined", output.aideSeats.last().aideRowSubtitle)
        assertEquals(listOf("d-own"), output.threadsByProject[desktop]?.map { it.ref.threadId })
        assertEquals(false, output.threadsByProject[studio]?.any { it.ref.environmentId == desktop.environmentId })
    }

    @Test fun aReadOnlyRunnerYieldsToAnOnlineWritableSeat() {
        var machines = fleet(runner = studio)
        machines = machines.mapIndexed { i, m -> if (i == 0) m.copy(canOperate = false) else m }
        assertEquals(laptop, ShellSummaries.build(machines).aide?.ref)
        machines = machines.mapIndexed { i, m -> if (i == 1) m.copy(canOperate = false) else m }
        assertEquals(studio, ShellSummaries.build(machines).aide?.ref)
    }

    @Test fun aCachedOfflineSeatHasOnlyOnePlaceInTheDrawer() {
        val machines = fleet(runner = studio, offline = setOf(studio.environmentId, laptop.environmentId, desktop.environmentId))
            .editProject(1) { p -> p.settings { it.copy(logicalProject = null) } }
        val rows = ShellSummaries.build(machines).aideSeats
        assertEquals(1, rows.count { it.ref == laptop && it.aideNotJoined })
        assertEquals(listOf(studio), rows.first().members.map { it.ref })
    }

    @Test fun withTheRunnerOfflineThePhoneTalksToTheFirstOnlineSeat() {
        val output = ShellSummaries.build(fleet(runner = studio, offline = setOf(studio.environmentId)))
        assertEquals(laptop, output.aide?.ref)
        assertEquals(true, output.aide?.machineOnline)
        // A runner still on its first attempt keeps the seat.
        assertEquals(studio, ShellSummaries.build(fleet(runner = studio, settling = setOf(studio.environmentId))).aide?.ref)
    }

    @Test fun withNoRunnerThePhoneTalksToTheFirstOnlineSeatByEnvironmentId() {
        assertEquals(studio, ShellSummaries.build(fleet()).aide?.ref)
        assertEquals(laptop, ShellSummaries.build(fleet(offline = setOf(studio.environmentId))).aide?.ref)
        assertEquals(studio, ShellSummaries.build(fleet().reversed()).aide?.ref)
        // Two seats that both claim the routines: the lower environment id.
        val both = fleet(runner = laptop).editProject(0) { p -> p.settings { it.copy(coordinatorBinding = it.coordinatorBinding!!.copy(routineOwner = true)) } }
        assertEquals(studio, ShellSummaries.build(both).aide?.ref)
    }

    @Test fun withEverySeatOfflineTheRowStaysAndNothingIsSetUp() {
        val output = ShellSummaries.build(fleet(runner = laptop, offline = setOf(studio.environmentId, laptop.environmentId)))
        val row = assertNotNull(output.aide)
        assertTrue(row.isLinkedAide)
        assertEquals(laptop, row.ref)
        assertFalse(row.machineOnline)
        assertEquals(listOf("Laptop is offline: its chats appear when it is back", "Studio is offline: its chats appear when it is back"), row.aideOfflineLines)
        assertEquals(emptyList(), output.threadsByProject[laptop])
    }

    @Test fun theLinkedPercyListsEverySeatsChatsNewestFirstWithItsMachine() {
        val output = ShellSummaries.build(fleet(runner = studio))
        val chats = assertNotNull(output.threadsByProject[studio])
        assertEquals(listOf("s-new", "l-mid", "s-old"), chats.map { it.ref.threadId })
        assertEquals(listOf("Studio", "Laptop", "Studio"), chats.map { it.placement.owner })
        assertEquals(listOf(studio.environmentId, laptop.environmentId, studio.environmentId), chats.map { it.ref.environmentId })
        assertEquals(listOf(studio, laptop, studio), chats.map { it.projectRef })
        assertEquals(chats, output.threadsByProject[laptop])
        assertEquals(listOf("d-own", "l-mid", "s-new", "s-old"), output.recentThreads.map { it.ref.threadId }.sorted())
    }

    @Test fun anOfflineSeatShowsOneQuietLineInsteadOfItsChats() {
        val output = ShellSummaries.build(fleet(runner = studio, offline = setOf(laptop.environmentId)))
        val row = assertNotNull(output.aide)
        assertEquals(studio, row.ref)
        assertEquals(listOf(studio, laptop), row.members.map { it.ref })
        assertEquals(listOf("Laptop is offline: its chats appear when it is back"), row.aideOfflineLines)
        assertEquals(listOf("s-new", "s-old"), output.threadsByProject[studio]?.map { it.ref.threadId })
        assertEquals(listOf("s-new", "s-old"), output.threadsByProject[laptop]?.map { it.ref.threadId })

        // Still on its first attempt: its saved chats stay, and nothing says offline.
        val settling = ShellSummaries.build(fleet(runner = studio, settling = setOf(laptop.environmentId)))
        assertEquals(emptyList(), settling.aide?.aideOfflineLines)
        assertEquals(listOf("s-new", "l-mid", "s-old"), settling.threadsByProject[studio]?.map { it.ref.threadId })
    }

    @Test fun aLinkedSeatWhoseMachineNeverSentItsProjectsIsNamedAsAway() {
        val machines = fleet(runner = studio).toMutableList()
        machines[1] = machine(laptop, "Laptop", null, online = false)
        val row = assertNotNull(ShellSummaries.build(machines).aide)
        assertEquals(listOf(studio, laptop), row.members.map { it.ref })
        assertEquals(listOf("Laptop is offline: its chats appear when it is back"), row.aideOfflineLines)

        // A machine the phone does not know is not called offline.
        val row2 = assertNotNull(ShellSummaries.build(listOf(machines[0], machines[2])).aide)
        assertTrue(row2.isLinkedAide)
        assertEquals(listOf(studio), row2.members.map { it.ref })
        assertEquals(emptyList(), row2.aideOfflineLines)
        assertNull(row2.aideRowSubtitle)

        // Online with its projects still on their way: neither a seat nor away.
        machines[1] = machine(laptop, "Laptop", null, online = true)
        assertEquals(listOf(studio), ShellSummaries.build(machines).aide?.members?.map { it.ref })
    }

    @Test fun aSeatSavedBeforeItJoinedBelongsToTheLinkWhileItsMachineIsAway() {
        var machines = fleet(runner = studio, offline = setOf(laptop.environmentId)).editProject(1) { p -> p.settings { it.copy(logicalProject = null) } }
        val output = ShellSummaries.build(machines)
        assertEquals(listOf(studio, desktop), output.aideSeats.map { it.ref })
        assertEquals(listOf(studio, laptop), output.aide?.members?.map { it.ref })
        // Back online and still not linked, it speaks for itself.
        machines = machines.mapIndexed { i, m -> if (i == 1) m.copy(online = true) else m }
        assertEquals(listOf(studio, desktop, laptop), ShellSummaries.build(machines).aideSeats.map { it.ref })
    }

    @Test fun aLinkedSeatOnAMachineTheDesktopDoesNotListJoinsTheRow() {
        val home = ShellSummaries.Machine("env-0-home", "Home", true, ShellSnapshot(threads = emptyList(), projects = listOf(TestData.project(id = "web", title = "Web", root = "/web"))))
        val output = ShellSummaries.build(listOf(home) + fleet(runner = laptop), home = setOf("env-0-home"))
        assertEquals(laptop, output.aide?.ref)
        assertEquals(listOf(laptop), output.aideSeats.map { it.ref })
        assertEquals(listOf("s-new", "l-mid", "s-old"), output.threadsByProject[studio]?.map { it.ref.threadId })
        assertEquals(setOf("s-new", "l-mid", "s-old"), output.recentThreads.map { it.ref.threadId }.toSet())
        assertEquals(listOf("Web"), output.projects.map { it.title })
    }

    @Test fun anArchivedSeatLeavesTheRowToTheLiveOnes() {
        var machines = fleet(runner = studio).editProject(0) { p -> p.settings { it.copy(archived = true) } }
        val row = assertNotNull(ShellSummaries.build(machines).aide)
        assertEquals(laptop, row.ref)
        assertFalse(row.archived)
        assertEquals(listOf(laptop), row.members.map { it.ref })
        machines = machines.editProject(1) { p -> p.settings { it.copy(archived = true) } }
        val output = ShellSummaries.build(machines)
        assertEquals(desktop, output.aide?.ref)
        assertEquals(listOf(desktop), output.aideSeats.map { it.ref })
        assertEquals(false, output.aide?.aideNotJoined)
    }

    @Test fun withNoLinkedSeatsEveryMachineKeepsItsRowAsBefore() {
        fun plain(list: List<ShellSummaries.Machine>) = list.indices.fold(list) { acc, i ->
            acc.editProject(i) { p -> p.settings { it.copy(logicalProject = null, coordinatorBinding = null) } }
        }
        val before = ShellSummaries.build(plain(fleet()))
        assertEquals(studio, before.aide?.ref)
        assertEquals(listOf(studio, desktop, laptop), before.aideSeats.map { it.ref })
        assertEquals(listOf("Studio", "Desktop", "Laptop"), before.aideSeats.map { it.aideRowSubtitle })
        assertTrue(before.aideSeats.all { !it.isLinkedAide && !it.aideNotJoined && it.members.isEmpty() && it.logicalProjectId == null && it.aideOfflineLines.isEmpty() })
        assertEquals(listOf("s-new", "s-old"), before.threadsByProject[studio]?.map { it.ref.threadId })
        assertEquals(listOf("l-mid"), before.threadsByProject[laptop]?.map { it.ref.threadId })

        // A logical project that lists one member, or none, is not a link either.
        val alone = plain(fleet())
            .editProject(0) { assistant(studio, listOf(studio), routineOwner = true) }
            .editProject(1) { p -> p.settings { it.copy(logicalProject = LogicalProject(LINK, "Persi", "c")) } }
        val single = ShellSummaries.build(alone)
        assertEquals(before.aideSeats.map { it.ref }, single.aideSeats.map { it.ref })
        assertTrue(single.aideSeats.all { !it.isLinkedAide && !it.aideNotJoined && it.members.isEmpty() })
        assertEquals(listOf("l-mid"), single.threadsByProject[laptop]?.map { it.ref.threadId })

        // An offline machine's assistant keeps its saved chats, as before.
        val away = ShellSummaries.build(plain(fleet(offline = setOf(laptop.environmentId))))
        assertEquals(listOf("l-mid"), away.threadsByProject[laptop]?.map { it.ref.threadId })
    }

    @Test fun anOpenChatStaysOnItsSeatWhileThatMachineIsReachable() {
        val row = assertNotNull(ShellSummaries.build(fleet(runner = studio)).aide)
        assertEquals(studio, row.aideSeat(null))
        assertEquals(laptop, row.aideSeat(laptop))
        assertEquals(studio, row.aideSeat(desktop))
        // Its machine went offline: the chat moves to the seat the phone talks to.
        val away = assertNotNull(ShellSummaries.build(fleet(runner = laptop, offline = setOf(laptop.environmentId))).aide)
        assertEquals(studio, away.ref)
        assertEquals(studio, away.aideSeat(laptop))
        val own = ShellSummaries.build(fleet()).aideSeats.last()
        assertEquals(desktop, own.aideSeat(studio))
    }

    @Test fun percyTurnedOffHidesTheLinkedRowToo() {
        val hidden = ShellSummaries.build(fleet(runner = studio), includeAide = false)
        assertNull(hidden.aide)
        assertTrue(hidden.aideSeats.isEmpty())
        assertTrue(hidden.recentThreads.isEmpty())
    }
}
