package com.specwithcode.android

import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.home.OverviewUi
import com.specwithcode.android.ui.home.SearchResults
import com.specwithcode.android.ui.home.ThreadGroups
import com.specwithcode.android.ui.home.WeaveLayoutClass
import com.specwithcode.android.ui.home.age
import com.specwithcode.android.ui.home.overviewNote
import com.specwithcode.android.ui.home.threadMachines
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.CanonicalGroup
import com.specwithcode.sync.CanonicalState
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.PlanProgress
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.ThreadPlacement
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.ThreadStatusGroups
import com.specwithcode.sync.ThreadSummary
import com.specwithcode.sync.sharedProjectBadge
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import java.time.Instant

class HomeParityTest {
    private val now: Instant = Instant.parse("2026-11-30T12:00:00Z")
    private val app = ProjectRef("m4", "app")

    private fun sampleState(): AppState = AppModel(FixtureEngine(scope = CoroutineScope(Dispatchers.Unconfined))).value

    private fun thread(
        id: String,
        state: CanonicalState = CanonicalState.Finished,
        minutesAgo: Long = 10,
        pinned: Boolean = false,
        online: Boolean = true,
        waitReason: String? = null,
        runsOn: String? = null,
        title: String = "Thread $id",
        preview: String? = null,
    ) = ThreadSummary(
        ref = ThreadRef("m4", id), projectRef = app, projectTitle = "App", title = title, state = state, preview = preview,
        updatedAt = now.minusSeconds(minutesAgo * 60), isPinned = pinned, isResolved = state == CanonicalState.Resolved,
        machineLabel = "M4", machineOnline = online, placement = ThreadPlacement("M4", runsOn), waitReason = waitReason,
    )

    @Test
    fun groupsFollowTheSharedOrder() {
        val groups = ThreadGroups.of(
            listOf(
                thread("a", CanonicalState.NeedsYou),
                thread("b", CanonicalState.Working),
                thread("c", CanonicalState.Failed),
                thread("d", CanonicalState.Unknown, online = false),
                thread("e", CanonicalState.Resolved),
                thread("f", CanonicalState.Waiting, waitReason = "CI"),
                thread("g", CanonicalState.Stopped),
                thread("h", CanonicalState.Planned),
                thread("p", CanonicalState.Paused, minutesAgo = 5),
                thread("i", minutesAgo = 1),
                thread("j", minutesAgo = 100, pinned = true),
            ),
        )
        // Every group shows, in the shared file's order; nothing named Idle or Offline.
        assertEquals(ThreadStatusGroups.ordered.map { it.group }, groups.sections.map { it.group })
        assertEquals(listOf("a"), groups[CanonicalGroup.NeedsYou].map { it.ref.threadId })
        assertEquals(listOf("f"), groups[CanonicalGroup.Waiting].map { it.ref.threadId })
        assertEquals(listOf("c"), groups[CanonicalGroup.Failed].map { it.ref.threadId })
        assertEquals(listOf("d"), groups[CanonicalGroup.Unknown].map { it.ref.threadId })
        assertEquals(listOf("p", "h"), groups[CanonicalGroup.Planned].map { it.ref.threadId })
        // Pinned first, then the most recent.
        assertEquals(listOf("j", "i"), groups[CanonicalGroup.Finished].map { it.ref.threadId })
        assertEquals(listOf("e"), groups[CanonicalGroup.Resolved].map { it.ref.threadId })
        assertEquals("Finished, not resolved", groups.sections.first { it.group == CanonicalGroup.Finished }.heading)
        assertTrue(groups.sections.single { it.foldedByDefault }.group == CanonicalGroup.Resolved)
        assertTrue(groups.sections.none { it.heading.contains("Idle") || it.heading.contains("Offline") })
    }

    @Test
    fun emptyGroupsAreHidden() {
        val groups = ThreadGroups.of(listOf(thread("a", CanonicalState.Working), thread("b", CanonicalState.Resolved)))
        val shown = setOf(CanonicalGroup.Working, CanonicalGroup.Resolved)
        assertEquals(ThreadStatusGroups.ordered.map { it.group }.filter { it in shown }, groups.sections.map { it.group })
    }

    @Test
    fun groupsNarrowBySearchAcrossTitlePreviewAndAgent() {
        val threads = listOf(thread("a", title = "Fix login"), thread("b", preview = "login page done"), thread("c", title = "Docs"))
        assertEquals(setOf("a", "b"), ThreadGroups.of(threads, " LOGIN ")[CanonicalGroup.Finished].map { it.ref.threadId }.toSet())
        assertTrue(ThreadGroups.of(threads, "nothing").isEmpty)
        // Claude Code is every sample thread's agent.
        assertEquals(3, ThreadGroups.of(threads, "")[CanonicalGroup.Finished].size)
    }

    @Test
    fun needsYouCountsOnlyTheNeedsYouState() {
        val threads = listOf(
            thread("ask", CanonicalState.NeedsYou),
            // A failed run or a held queue alone is not something the person must answer.
            thread("failed", CanonicalState.Failed),
            thread("held", CanonicalState.Stopped),
            thread("waiting", CanonicalState.Waiting, waitReason = "CI"),
            thread("unknown", CanonicalState.Unknown),
        )
        val project = ProjectSummary(app, "App", machineLabel = "M4", machineOnline = true)
        val overview = OverviewUi.from(AppState(projects = listOf(project), threadsByProject = linkedMapOf(app to threads)))
        assertEquals(1, overview.totalPending)
        assertEquals(listOf("ask"), overview.needsYou.map { it.ref.threadId })
        assertEquals(1, overview.others.single().pendingCount)
    }

    @Test
    fun searchListsProjectsBeforeTypingThenNarrows() {
        val state = sampleState()
        val empty = SearchResults.of("", state)
        assertTrue(empty.threads.isEmpty())
        assertEquals(state.projects.count { !it.archived && !it.isAutomated } + (if (state.aide != null) 1 else 0), empty.projects.size)
        val release = SearchResults.of("release", state)
        assertEquals(listOf("t-release"), release.threads.map { it.ref.threadId })
        assertTrue(SearchResults.of("zzz-nothing", state).isEmpty)
        val byProject = SearchResults.of("specweave", state)
        assertTrue(byProject.projects.any { it.ref.projectId == "specweave" })
    }

    @Test
    fun searchPutsPercyAndPinsFirstThenRecentActivity() {
        fun project(id: String, pinned: Boolean = false, kind: ProjectKind = ProjectKind.Code) =
            ProjectSummary(ProjectRef("m4", id), id, kind = kind, machineLabel = "M4", machineOnline = true, isPinned = pinned)
        val projects = listOf(project("old"), project("new"), project("pin", pinned = true), project("percy", kind = ProjectKind.Personal))
        val threads = listOf(
            thread("x", minutesAgo = 500).copy(projectRef = ProjectRef("m4", "old")),
            thread("y", minutesAgo = 1).copy(projectRef = ProjectRef("m4", "new")),
        )
        assertEquals(listOf("percy", "pin", "new", "old"), SearchResults.of("", projects, threads).projects.map { it.ref.projectId })
    }

    @Test
    fun searchCapsThreadsAfterSortingAcrossProjects() {
        val other = ProjectRef("m4", "other")
        // Thirty old matches in the first project must not hide a newer one in the next.
        val old = (1..30).map { thread("old$it", minutesAgo = 600L + it, title = "Fix $it") }
        val newer = thread("new", minutesAgo = 1, title = "Fix now").copy(projectRef = other)
        val state = AppState(threadsByProject = linkedMapOf(app to old, other to listOf(newer)))
        val found = SearchResults.of("fix", state).threads
        assertEquals(30, found.size)
        assertEquals("new", found.first().ref.threadId)
    }

    @Test
    fun machineFilterListsCopiesThenMachinesThreadsRunOn() {
        val project = ProjectSummary(
            app, "App", machineLabel = "M4", machineOnline = true,
            members = listOf(ProjectMember(app, "M4", true), ProjectMember(ProjectRef("mini", "app"), "Mini", false)),
        )
        val state = AppState(machines = listOf(MachineSummary("m4", "M4", MachineStatus.Connected), MachineSummary("mini", "Mini", MachineStatus.Offline)))
        val machines = state.threadMachines(project, listOf(thread("a", runsOn = "Build box"), thread("b")))
        assertEquals(listOf("M4", "Mini", "Build box"), machines.map { it.name })
        assertEquals(listOf(true, false, false), machines.map { it.online })
    }

    @Test
    fun overviewNoteAndAge() {
        val working = thread("w", CanonicalState.Working, minutesAgo = 28).copy(planProgress = PlanProgress(3, 5))
        assertEquals("3/5 tasks", working.overviewNote(showsMachine = false))
        assertEquals("M4 · 3/5 tasks", working.overviewNote(showsMachine = true))
        assertEquals("Failed · exit 1", thread("f", CanonicalState.Failed, preview = "exit 1").overviewNote(false))
        assertEquals("M4 → Build box", thread("r", runsOn = "Build box").overviewNote(false))
        assertNull(thread("q").overviewNote(false))
        assertEquals("28m", working.age(now))
        assertEquals("3h", thread("h", minutesAgo = 200).age(now))
    }

    @Test
    fun layoutClassBreakpoints() {
        assertEquals(WeaveLayoutClass.Compact, WeaveLayoutClass.of(360.dp))
        assertEquals(WeaveLayoutClass.Regular, WeaveLayoutClass.of(411.dp))
        assertEquals(WeaveLayoutClass.Large, WeaveLayoutClass.of(673.dp))
        assertEquals(WeaveLayoutClass.Large, WeaveLayoutClass.of(759.dp))
        assertEquals(WeaveLayoutClass.Wide, WeaveLayoutClass.of(760.dp))
        assertEquals(WeaveLayoutClass.Wide, WeaveLayoutClass.of(1280.dp))
    }

    @Test
    fun sampleLinkedProjectWearsTheSharedBadge() {
        val state = sampleState()
        val linked = state.projects.first { it.members.size > 1 }
        val badge = state.sharedProjectBadge(linked)
        assertNotNull(badge)
        assertTrue(badge!!.label, badge.label.startsWith("Shared from Office Mac with"))
        assertNull(state.sharedProjectBadge(state.projects.first { it.members.isEmpty() && it.linkedMachineIds.isEmpty() }))
    }
}
