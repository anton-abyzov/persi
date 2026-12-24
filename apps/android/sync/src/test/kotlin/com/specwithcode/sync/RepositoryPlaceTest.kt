package com.specwithcode.sync

import com.specwithcode.wire.LogicalProject
import com.specwithcode.wire.LogicalProjectMember
import com.specwithcode.wire.ProjectWorkspaceSettings
import com.specwithcode.wire.RepositoryIdentity
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Where a project sits in its repository, and the linked project another machine keeps for the
 * same place (the iPhone's `ShellSummaries.repositoryPlace` and its unlisted-machine pass).
 */
class RepositoryPlaceTest {
    private val now = Instant.parse("2026-12-01T12:00:00Z")

    private fun identity(root: String?, key: String = "GitHub.com/Example/Repo") = RepositoryIdentity(canonicalKey = key, rootPath = root)

    @Test fun thePlaceIsTheRepositoryAndTheFolderInsideIt() {
        assertEquals("github.com/example/repo\n", ShellSummaries.repositoryPlace(TestData.project(root = "/src/repo", identity = identity("/src/repo"))))
        assertEquals("github.com/example/repo\napps/web", ShellSummaries.repositoryPlace(TestData.project(root = "/src/repo/apps/web/", identity = identity("/src/repo"))))
        // Windows paths compare with forward slashes.
        assertEquals("github.com/example/repo\napps/web", ShellSummaries.repositoryPlace(TestData.project(root = "C:\\src\\repo\\apps\\web", identity = identity("C:\\src\\repo"))))
    }

    @Test fun noPlaceOutsideTheCheckoutOrWithoutAnIdentity() {
        assertNull(ShellSummaries.repositoryPlace(TestData.project(root = "/src/repository", identity = identity("/src/repo"))), "A sibling folder sharing the prefix")
        assertNull(ShellSummaries.repositoryPlace(TestData.project(root = "/src/repo", identity = identity(null))))
        assertNull(ShellSummaries.repositoryPlace(TestData.project(root = "/src/repo", identity = null)))
        assertNull(ShellSummaries.repositoryPlace(TestData.project(root = "/src/repo", identity = identity("/src/repo", key = ""))))
    }

    @Test fun anUnlistedMachineShowsOnlyTheLinkedProjectAtAListedPlace() {
        val link = LogicalProject("link-1", "App", "c", listOf(LogicalProjectMember("env-b", "app-b", "c-b"), LogicalProjectMember("env-c", "app-c", "c-c")))
        val standalone = TestData.project("app", "App", root = "/src/repo", identity = identity("/src/repo"))
        val linked = TestData.project("app-b", "App", root = "/work/repo", identity = identity("/work/repo"))
            .copy(workspaceSettings = ProjectWorkspaceSettings(logicalProject = link))
        val unrelated = TestData.project("other", "Other", root = "/work/other", identity = identity("/work/other", key = "github.com/example/other"))
        val home = ShellSummaries.Machine("env-a", "Studio", online = true, snapshot = TestData.shell(threads = emptyList(), projects = listOf(standalone)))
        val peer = ShellSummaries.Machine(
            "env-b", "Laptop", online = true,
            snapshot = TestData.shell(threads = listOf(TestData.thread("t-b", "app-b"), TestData.thread("t-other", "other")), projects = listOf(linked, unrelated)),
        )
        val output = ShellSummaries.build(listOf(home, peer), home = setOf("env-a"), now = now)
        val rows = output.projects.flatMap { row -> listOf(row.ref) + row.members.map { it.ref } }
        assertTrue(ProjectRef("env-b", "app-b") in rows, "The linked counterpart of a listed checkout shows")
        assertTrue(ProjectRef("env-b", "other") !in rows, "The peer's unrelated work stays out")
        assertEquals(listOf("t-b"), output.recentThreads.filter { it.ref.environmentId == "env-b" }.map { it.ref.threadId })
        val linkedRow = output.projects.first { it.contains(ProjectRef("env-b", "app-b")) }
        assertEquals("github.com/example/repo\n", linkedRow.repositoryPlaces[ProjectRef("env-b", "app-b")])
    }

    @Test fun withoutAListedPlaceTheUnlistedMachineStaysOut() {
        val link = LogicalProject("link-1", "App", "c", listOf(LogicalProjectMember("env-b", "app-b", "c-b"), LogicalProjectMember("env-c", "app-c", "c-c")))
        val elsewhere = TestData.project("app", "App", root = "/src/repo", identity = identity("/src/repo", key = "github.com/example/fork"))
        val linked = TestData.project("app-b", "App", root = "/work/repo", identity = identity("/work/repo"))
            .copy(workspaceSettings = ProjectWorkspaceSettings(logicalProject = link))
        val home = ShellSummaries.Machine("env-a", "Studio", online = true, snapshot = TestData.shell(threads = emptyList(), projects = listOf(elsewhere)))
        val peer = ShellSummaries.Machine("env-b", "Laptop", online = true, snapshot = TestData.shell(threads = emptyList(), projects = listOf(linked)))
        val output = ShellSummaries.build(listOf(home, peer), home = setOf("env-a"), now = now)
        assertTrue(output.projects.none { it.contains(ProjectRef("env-b", "app-b")) }, "A fork is another place")
    }
}
