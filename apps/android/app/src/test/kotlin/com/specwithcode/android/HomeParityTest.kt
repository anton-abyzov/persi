package com.specwithcode.android

import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.home.OverviewUi
import com.specwithcode.sync.DrawerSearch
import com.specwithcode.android.ui.home.ThreadGroups
import com.specwithcode.android.ui.home.WeaveLayoutClass
import com.specwithcode.android.ui.home.age
import com.specwithcode.android.ui.home.overviewNote
import com.specwithcode.android.ui.home.threadMachines
import com.specwithcode.sync.statusLabel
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
import com.specwithcode.sync.ShellSummaries
import com.specwithcode.sync.ThreadAction
import com.specwithcode.sync.ThreadSummary
import com.specwithcode.sync.sharedProjectBadge
import com.specwithcode.wire.ProjectShell
import com.specwithcode.wire.ProjectWorkspaceSettings
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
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
    private val app = ProjectRef("office", "app")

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
        ref = ThreadRef("office", id), projectRef = app, projectTitle = "App", title = title, state = state, preview = preview,
        updatedAt = now.minusSeconds(minutesAgo * 60), isPinned = pinned,
        machineLabel = "Office Mac", machineOnline = online, placement = ThreadPlacement("Office Mac", runsOn), waitReason = waitReason,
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
        val project = ProjectSummary(app, "App", machineLabel = "Office Mac", machineOnline = true)
        val overview = OverviewUi.from(AppState(projects = listOf(project), threadsByProject = linkedMapOf(app to threads)))
        assertEquals(1, overview.totalPending)
        assertEquals(listOf("ask"), overview.needsYou.map { it.ref.threadId })
        assertEquals(1, overview.others.single().pendingCount)
    }

    // The drawer built from the desktop's own cases (packages/shared/src/threadStatusCases/:
    // index.json and the part files it lists), so hiding, counting and Resolve or Reopen read the
    // canonical state, not a separate flag.

    private val casesDir = File("../../../packages/shared/src/threadStatusCases")

    private val cases: JsonObject by lazy {
        Json.parseToJsonElement(File(casesDir, "index.json").readText()).jsonObject
    }

    private val caseScenarios: List<JsonObject> by lazy {
        cases.getValue("files").jsonArray.flatMap { part ->
            Json.parseToJsonElement(File(casesDir, part.jsonPrimitive.content).readText()).jsonObject
                .getValue("scenarios").jsonArray.map { it.jsonObject }
        }
    }

    private fun scenarioShells(vararg names: String): List<ThreadShell> = names.flatMap { name ->
        val scenario = caseScenarios.first { it.getValue("name").jsonPrimitive.content == name }
        WireJson.decodeFromJsonElement(ListSerializer(ThreadShell.serializer()), scenario.getValue("shells"))
    }

    /** The overview a phone shows for one machine holding [shells], with the desktop's clock. */
    private fun overviewOf(shells: List<ThreadShell>): OverviewUi {
        val environmentId = cases.getValue("environmentId").jsonPrimitive.content
        val projectId = cases.getValue("projectId").jsonPrimitive.content
        val coordinator = cases.getValue("coordinatorThreadId").jsonPrimitive.content
        val project = ProjectShell(
            id = projectId,
            title = "App",
            workspaceRoot = "/work/app",
            workspaceSettings = ProjectWorkspaceSettings(coordinatorThreadId = coordinator),
        )
        val machine = ShellSummaries.Machine(environmentId, "Office Mac", online = true, snapshot = ShellSnapshot(snapshotSequence = 0, threads = shells, projects = listOf(project)))
        val output = ShellSummaries.build(listOf(machine), now = Instant.parse(cases.getValue("now").jsonPrimitive.content))
        return OverviewUi.from(AppState(projects = output.projects, threadsByProject = LinkedHashMap(output.threadsByProject)))
    }

    @Test
    fun needsYouBadgeEqualsTheNeedsYouGroupFromShells() {
        val steps = listOf(
            listOf("failed") to 0,
            listOf("failed", "held queue after a completed run", "held queue after a failure") to 0,
            listOf("failed", "held queue after a completed run", "held queue after a failure", "approval requested") to 1,
        )
        for ((names, expected) in steps) {
            val overview = overviewOf(scenarioShells(*names.toTypedArray()))
            val section = overview.others.single()
            val groupRows = ThreadGroups.of(section.threads)[CanonicalGroup.NeedsYou].size
            assertEquals("badge for $names", expected, section.pendingCount)
            assertEquals("Needs you rows for $names", expected, groupRows)
            assertEquals("total for $names", expected, overview.totalPending)
        }
    }

    @Test
    fun resolvedFollowsTheCanonicalState() {
        val overview = overviewOf(scenarioShells("settled time without the override", "approval asked after Resolve", "subagent asks after its lead was resolved"))
        val section = overview.others.single()
        val shown = section.threads.associateBy { it.ref.threadId }
        // "Finished, not resolved" is shown and offers Resolve, not Reopen.
        assertEquals(CanonicalGroup.Finished, shown.getValue("thr_settled_at_only").group)
        assertEquals(ThreadAction.Resolve, shown.getValue("thr_settled_at_only").resolveAction)
        // Asking after Resolve: counted, so shown, and offered Resolve.
        for (id in listOf("thr_ask_after_settle", "thr_lead_resolved_ask")) {
            assertEquals(id, CanonicalGroup.NeedsYou, shown.getValue(id).group)
            assertEquals(id, ThreadAction.Resolve, shown.getValue(id).resolveAction)
        }
        assertEquals(2, section.pendingCount)
        assertEquals(section.pendingCount, ThreadGroups.of(section.threads)[CanonicalGroup.NeedsYou].size)
    }

    @Test
    fun drawerCountsWorkingAndWaitingApart() {
        val threads = listOf(
            thread("w", CanonicalState.Working),
            thread("ci", CanonicalState.Waiting, waitReason = "CI"),
            thread("done", CanonicalState.Finished),
        )
        val project = ProjectSummary(app, "App", machineLabel = "Office Mac", machineOnline = true)
        val section = OverviewUi.from(AppState(projects = listOf(project), threadsByProject = linkedMapOf(app to threads))).others.single()
        assertEquals(1, section.workingCount)
        assertEquals(1, section.waitingCount)
    }

    @Test
    fun searchListsProjectsBeforeTypingThenNarrows() {
        val state = sampleState()
        val empty = DrawerSearch.of("", state)
        assertTrue(empty.threads.isEmpty())
        assertEquals(state.projects.count { !it.archived && !it.isAutomated } + (if (state.aide != null) 1 else 0), empty.projects.size)
        val release = DrawerSearch.of("release", state)
        assertEquals("t-release", release.threads.first().ref.threadId)
        assertTrue(DrawerSearch.of("zzz-nothing", state).isEmpty)
        val byProject = DrawerSearch.of("specweave", state)
        assertTrue(byProject.projects.any { it.ref.projectId == "specweave" })
    }

    @Test
    fun searchPutsPercyAndPinsFirstThenRecentActivity() {
        fun project(id: String, pinned: Boolean = false, kind: ProjectKind = ProjectKind.Code) =
            ProjectSummary(ProjectRef("office", id), id, kind = kind, machineLabel = "Office Mac", machineOnline = true, isPinned = pinned)
        val projects = listOf(project("old"), project("new"), project("pin", pinned = true), project("percy", kind = ProjectKind.Personal))
        val threads = listOf(
            thread("x", minutesAgo = 500).copy(projectRef = ProjectRef("office", "old")),
            thread("y", minutesAgo = 1).copy(projectRef = ProjectRef("office", "new")),
        )
        assertEquals(listOf("percy", "pin", "new", "old"), DrawerSearch.of("", projects, threads).projects.map { it.ref.projectId })
    }

    @Test
    fun searchCapsThreadsAfterSortingAcrossProjects() {
        val other = ProjectRef("office", "other")
        // Thirty old matches in the first project must not hide a newer one in the next.
        val old = (1..30).map { thread("old$it", minutesAgo = 600L + it, title = "Fix $it") }
        val newer = thread("new", minutesAgo = 1, title = "Fix now").copy(projectRef = other)
        val state = AppState(threadsByProject = linkedMapOf(app to old, other to listOf(newer)))
        val found = DrawerSearch.of("fix", state).threads
        assertEquals(30, found.size)
        assertEquals("new", found.first().ref.threadId)
    }

    @Test
    fun machineFilterListsCopiesThenMachinesThreadsRunOn() {
        val project = ProjectSummary(
            app, "App", machineLabel = "Office Mac", machineOnline = true,
            members = listOf(ProjectMember(app, "Office Mac", true), ProjectMember(ProjectRef("travel", "app"), "Travel laptop", false)),
        )
        val state = AppState(machines = listOf(MachineSummary("office", "Office Mac", MachineStatus.Connected), MachineSummary("travel", "Travel laptop", MachineStatus.Offline)))
        val machines = state.threadMachines(project, listOf(thread("a", runsOn = "Build box"), thread("b")))
        assertEquals(listOf("Office Mac", "Travel laptop", "Build box"), machines.map { it.name })
        assertEquals(listOf(true, false, false), machines.map { it.online })
    }

    /** The iPhone's ProjectMachine carries the machine's status label; TalkBack reads it on each chip. */
    @Test
    fun machineChipsCarryTheStatusLabel() {
        val project = ProjectSummary(
            app, "App", machineLabel = "Office Mac", machineOnline = true,
            members = listOf(ProjectMember(app, "Office Mac", true), ProjectMember(ProjectRef("travel", "app"), "Travel laptop", false)),
        )
        val state = AppState(machines = listOf(MachineSummary("office", "Office Mac", MachineStatus.Reconnecting), MachineSummary("travel", "Travel laptop", MachineStatus.Offline)))
        val machines = state.threadMachines(project, listOf(thread("a", runsOn = "Build box")), now)
        assertEquals(
            listOf(state.machines[0].statusLabel(now), state.machines[1].statusLabel(now), "Offline"),
            machines.map { it.statusLabel },
        )
        assertEquals("Reconnecting", machines[0].statusLabel)
    }

    @Test
    fun overviewNoteAndAge() {
        val working = thread("w", CanonicalState.Working, minutesAgo = 28).copy(planProgress = PlanProgress(3, 5))
        assertEquals("3/5 tasks", working.overviewNote(showsMachine = false))
        assertEquals("Office Mac · 3/5 tasks", working.overviewNote(showsMachine = true))
        assertEquals("Failed · exit 1", thread("f", CanonicalState.Failed, preview = "exit 1").overviewNote(false))
        assertEquals("Office Mac → Build box", thread("r", runsOn = "Build box").overviewNote(false))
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
