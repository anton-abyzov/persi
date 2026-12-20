package com.specwithcode.sync

import com.specwithcode.wire.ProjectWorkspaceSettings
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The desktop's thread status, case by case. apps/web/src/studio/threadStatusCases.ts writes
 * packages/shared/src/threadStatus.cases.json from the desktop's own engine; the iPhone runs the
 * same file. Each scenario's shells go through the production decoder, listing and engine, and
 * the listed threads, their states and groups must match the desktop's.
 */
class ThreadStatusCasesTest {
    private fun shared(property: String, name: String): JsonObject {
        val file = File(System.getProperty(property) ?: "../../../packages/shared/src/$name")
        assertTrue(file.isFile, "Missing shared file at ${file.absolutePath}")
        return Json.parseToJsonElement(file.readText()).jsonObject
    }

    private val cases: JsonObject by lazy { shared("swc.threadStatusCases", "threadStatus.cases.json") }
    private val groupsFile: JsonObject by lazy { shared("swc.threadStatusGroups", "threadStatusGroups.json") }

    private data class Row(val state: CanonicalState, val group: CanonicalGroup, val needsAttention: Boolean)

    /** The project's rows as a phone builds them from one machine's shells. */
    private fun rows(shells: List<ThreadShell>, online: Boolean): Map<String, Row> {
        val environmentId = cases.getValue("environmentId").jsonPrimitive.content
        val projectId = cases.getValue("projectId").jsonPrimitive.content
        val coordinator = cases.getValue("coordinatorThreadId").jsonPrimitive.content
        val now = Instant.parse(cases.getValue("now").jsonPrimitive.content)
        val project = TestData.project(id = projectId).copy(workspaceSettings = ProjectWorkspaceSettings(coordinatorThreadId = coordinator))
        val machine = ShellSummaries.Machine(
            environmentId = environmentId,
            label = "Cases",
            online = online,
            snapshot = ShellSnapshot(snapshotSequence = 0, threads = shells, projects = listOf(project)),
        )
        val output = ShellSummaries.build(listOf(machine), now = now)
        return output.threadsByProject[ProjectRef(environmentId, projectId)].orEmpty()
            .associate { it.ref.threadId to Row(it.state, it.group, it.needsAttention) }
    }

    private val scenarios: List<JsonObject> by lazy { cases.getValue("scenarios").jsonArray.map { it.jsonObject } }

    @Test fun everyScenarioMatchesTheDesktop() {
        assertTrue(scenarios.isNotEmpty(), "threadStatus.cases.json has no scenarios")
        val failures = mutableListOf<String>()
        val reached = mutableSetOf<CanonicalState>()
        for (scenario in scenarios) {
            val name = scenario.getValue("name").jsonPrimitive.content
            val shells = WireJson.decodeFromJsonElement(ListSerializer(ThreadShell.serializer()), scenario.getValue("shells"))
            val offline = scenario["offline"]?.jsonPrimitive?.booleanOrNull == true
            val got = rows(shells, online = !offline)
            val expect = scenario.getValue("expect").jsonObject
            if (got.keys != expect.keys) failures += "$name: listed ${got.keys.sorted()}, the desktop lists ${expect.keys.sorted()}"
            for ((id, value) in expect) {
                val row = got[id] ?: continue
                val state = value.jsonObject.getValue("state").jsonPrimitive.content
                val group = value.jsonObject.getValue("group").jsonPrimitive.content
                CanonicalState.fromRaw(state)?.let(reached::add) ?: failures.add("$name: unknown state $state in the cases")
                if (row.state.raw != state) failures += "$name: $id is ${row.state.raw}, the desktop says $state"
                if (row.group.raw != group) failures += "$name: $id is in ${row.group.raw}, the desktop says $group"
            }
        }
        if (failures.isNotEmpty()) fail("${failures.size} mismatches:\n" + failures.joinToString("\n"))
        // A fixture that stopped reaching a state would let a broken branch pass unnoticed.
        assertEquals(CanonicalState.entries.toSet(), reached, "states the cases reach")
    }

    @Test fun needsYouCountsExactlyTheNeedsYouState() {
        for (scenario in scenarios) {
            val name = scenario.getValue("name").jsonPrimitive.content
            val shells = WireJson.decodeFromJsonElement(ListSerializer(ThreadShell.serializer()), scenario.getValue("shells"))
            val offline = scenario["offline"]?.jsonPrimitive?.booleanOrNull == true
            for ((id, row) in rows(shells, online = !offline)) {
                assertEquals(row.state == CanonicalState.NeedsYou, row.needsAttention, "$name: $id")
            }
        }
    }

    @Test fun groupsMatchTheSharedGroupFile() {
        val groups = groupsFile.getValue("groups").jsonArray.map { it.jsonObject }
        assertEquals(
            groups.map { it.getValue("group").jsonPrimitive.content },
            ThreadStatusGroups.ordered.map { it.group.raw },
            "group order",
        )
        for (entry in groups) {
            val group = CanonicalGroup.fromRaw(entry.getValue("group").jsonPrimitive.content) ?: fail("unknown group in $entry")
            val spec = ThreadStatusGroups.ordered.first { it.group == group }
            assertEquals(entry.getValue("heading").jsonPrimitive.content, spec.heading, "heading of ${group.raw}")
            assertEquals(entry.getValue("heading").jsonPrimitive.content, group.heading, "heading of ${group.raw}")
            val states = entry.getValue("states").jsonArray.map { it.jsonPrimitive.content }
            assertEquals(states, spec.states.map { it.raw }, "states of ${group.raw}")
            for (raw in states) assertEquals(group, CanonicalState.fromRaw(raw)?.group, "group of $raw")
        }
        assertEquals(CanonicalState.entries.size, groups.sumOf { it.getValue("states").jsonArray.size }, "every state has one group")
        assertEquals(
            groupsFile.getValue("foldedByDefault").jsonArray.map { it.jsonPrimitive.content }.toSet(),
            ThreadStatusGroups.foldedByDefault.map { it.raw }.toSet(),
            "folded by default",
        )
        assertEquals(groupsFile.getValue("failedFoldAfterDays").jsonPrimitive.long, ThreadStatusGroups.FAILED_FOLD_AFTER_DAYS, "failed fold age")
    }

    @Test fun noStatusWordSaysIdle() {
        for (state in CanonicalState.entries) assertTrue(!state.label.contains("Idle"), state.raw)
        for (spec in ThreadStatusGroups.ordered) assertTrue(!spec.heading.contains("Idle") && !spec.heading.contains("Offline"), spec.heading)
    }
}
