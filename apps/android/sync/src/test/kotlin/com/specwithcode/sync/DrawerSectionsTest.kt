package com.specwithcode.sync

import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The drawer's dated recents and folds, as the iPhone's RecentChatGroupsTests and DrawerView pin them. */
class DrawerSectionsTest {
    private val zone = ZoneId.of("America/New_York")

    @Test fun calendarBoundariesAndDst() {
        // Just after midnight on the day clocks went back.
        val now = ZonedDateTime.of(2026, 11, 2, 0, 5, 0, 0, zone)
        for ((days, label) in listOf(-1 to "Today", 0 to "Today", 1 to "Yesterday", 2 to "Previous 7 days", 7 to "Previous 7 days", 8 to "Previous 30 days", 30 to "Previous 30 days", 31 to "Older")) {
            val date = now.minusDays(days.toLong()).toInstant()
            assertEquals(label, RecentChatGroups.bucket(date, now.toInstant(), zone), "$days days")
        }
    }

    private fun thread(id: String, at: Instant, environmentId: String = "m") =
        ThreadSummary(ref = ThreadRef(environmentId, id), title = id, state = CanonicalState.Stopped, updatedAt = at, machineLabel = "M", machineOnline = true)

    private fun project(id: String, title: String = id, automated: Boolean = false, archived: Boolean = false) =
        ProjectSummary(ref = ProjectRef("m", id), title = title, machineLabel = "Studio", machineOnline = true, isAutomated = automated, archived = archived)

    @Test fun recentsFoldAfterEightAndKeepTheirDays() {
        val now = Instant.parse("2026-12-07T15:00:00Z")
        val threads = (0 until 10).map { thread("t$it", now.minusSeconds(it * 86_400L)) }
        val state = AppState(recentThreads = threads, isLoading = false)
        val folded = DrawerSections.of(state, now = now, zone = zone)
        assertEquals(8, folded.recents.sumOf { it.threads.size })
        assertEquals(listOf("Today", "Yesterday", "Previous 7 days"), folded.recents.map { it.label })
        assertEquals(DrawerSections.Fold("Show all 10 chats", false), folded.recentsFold)
        val open = DrawerSections.of(state, DrawerFolds(allRecents = true), now = now, zone = zone)
        assertEquals(10, open.recents.sumOf { it.threads.size })
        assertEquals("Show fewer chats", open.recentsFold?.title)
    }

    @Test fun projectsFoldAndASelectedFoldedProjectOpensItsSection() {
        val projects = (1..7).map { project("p$it") } + project("auto", automated = true) + project("old", archived = true) + project("old2", "p1", archived = true)
        val state = AppState(projects = projects, isLoading = false, machines = listOf(MachineSummary("m", "Studio", MachineStatus.Connected)))
        val drawer = DrawerSections.of(state)
        assertEquals(6, drawer.projects.size)
        assertEquals(DrawerSections.Fold("Show all 7", false), drawer.projectsFold)
        assertEquals(DrawerSections.Fold("Automated (1)", false), drawer.automatedFold)
        assertTrue(drawer.automated.isEmpty())
        assertEquals(DrawerSections.Fold("Archived (2)", false), drawer.archivedFold)
        // A shared name says which machine; one machine adds nothing else.
        assertEquals("Studio", drawer.projects.first { it.project.title == "p1" }.subtitle)
        assertNull(drawer.projects.first { it.project.title == "p2" }.subtitle)
        val selected = DrawerSections.of(state, selected = { it == ChatTarget.Project(ProjectRef("m", "auto")) })
        assertEquals(DrawerSections.Fold("Hide automated", true), selected.automatedFold)
        assertEquals(listOf("auto"), selected.automated.map { it.project.ref.projectId })
    }

    @Test fun aMachineChipKeepsItsProjectsAndChatsAndSaysWhenThereAreNone() {
        val now = Instant.parse("2026-12-07T15:00:00Z")
        val studio = MachineSummary("m", "Studio", MachineStatus.Connected)
        val laptop = MachineSummary("l", "Laptop", MachineStatus.Connected)
        val desktop = MachineSummary("d", "Desktop", MachineStatus.Offline)
        // "shared" is on Studio with a copy on Laptop: a Laptop chip keeps it.
        val shared = project("shared").copy(members = listOf(ProjectMember(ProjectRef("m", "shared"), "Studio", machineOnline = true), ProjectMember(ProjectRef("l", "shared"), "Laptop", machineOnline = true)))
        val state = AppState(
            projects = listOf(project("solo"), shared, project("auto", automated = true)),
            recentThreads = listOf(thread("on-studio", now), thread("on-laptop", now, environmentId = "l")),
            machines = listOf(studio, laptop, desktop),
            isLoading = false,
        )
        val all = DrawerSections.of(state, now = now, zone = zone)
        assertEquals(listOf("solo", "shared"), all.projects.map { it.project.ref.projectId })
        assertEquals(3, all.machines.size)
        assertNull(all.noProjectsOn)

        val onLaptop = DrawerSections.of(state, now = now, zone = zone, machine = "l")
        assertEquals(listOf("shared"), onLaptop.projects.map { it.project.ref.projectId })
        assertNull(onLaptop.automatedFold, "Studio's automated project is not on Laptop")
        assertEquals(listOf("on-laptop"), onLaptop.recents.flatMap { it.threads }.map { it.ref.threadId })
        assertTrue(onLaptop.machines.isEmpty(), "The machines section belongs to the whole list")

        val onDesktop = DrawerSections.of(state, now = now, zone = zone, machine = "d")
        assertEquals("No projects on Desktop", onDesktop.noProjectsOn)
        assertTrue(onDesktop.projects.isEmpty())
    }

    @Test fun theMachineChipsShowWithTwoMachinesAndAGoneMachineCountsAsAll() {
        val one = AppState(machines = listOf(MachineSummary("m", "Studio", MachineStatus.Connected)))
        val two = AppState(machines = one.machines + MachineSummary("l", "Laptop", MachineStatus.Offline))
        assertEquals(false, SidebarMachineFilter.showsChips(one))
        assertEquals(true, SidebarMachineFilter.showsChips(two))
        assertEquals("l", SidebarMachineFilter.active("l", two))
        assertNull(SidebarMachineFilter.active("l", one), "One machine: no chips, so no filter")
        assertNull(SidebarMachineFilter.active("gone", two))
        assertNull(SidebarMachineFilter.active(null, two))
    }

    @Test fun persiShowsOnlyWhenOnAndOffersSetUpOnlyWithEveryMachineIn() {
        val machines = listOf(MachineSummary("m", "Studio", MachineStatus.Connected), MachineSummary("n", "Laptop", MachineStatus.Offline))
        assertEquals(DrawerSections.Persi.Hidden, DrawerSections.of(AppState(machines = machines, isLoading = false)).persi)
        assertEquals(DrawerSections.Persi.Waiting, DrawerSections.of(AppState(machines = machines, isLoading = false, aideEnabled = true)).persi)
        assertEquals(DrawerSections.Persi.SetUp, DrawerSections.of(AppState(machines = machines.take(1), isLoading = false, aideEnabled = true)).persi)
        val output = ShellSummaries.build(OnePercyTest.fleet(runner = OnePercyTest.studio))
        val rows = DrawerSections.of(AppState(aide = output.aide, aideSeats = output.aideSeats, aideEnabled = true, isLoading = false)).persi as DrawerSections.Persi.Rows
        assertEquals(listOf(true, false), rows.rows.map { it.talks })
        assertEquals(listOf(null, "not joined"), rows.rows.map { it.subtitle })
    }
}
