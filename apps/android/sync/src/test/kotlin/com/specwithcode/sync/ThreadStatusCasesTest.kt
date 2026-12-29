package com.specwithcode.sync

import com.specwithcode.wire.ActorKind
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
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
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The desktop's thread status, case by case. apps/web/src/studio/threadStatusCases.ts writes
 * packages/shared/src/threadStatusCases/ (index.json and the part files it lists, read in order)
 * from the desktop's own engine; the iPhone runs the same folder. Each scenario's shells go through the production decoder, listing and engine, and
 * the listed threads, their states and groups must match the desktop's.
 */
class ThreadStatusCasesTest {
    private fun shared(property: String, name: String): JsonObject {
        val file = File(System.getProperty(property) ?: "../../../packages/shared/src/$name")
        assertTrue(file.isFile, "Missing shared file at ${file.absolutePath}")
        return Json.parseToJsonElement(file.readText()).jsonObject
    }

    private val casesDir: File by lazy {
        File(System.getProperty("swc.threadStatusCases") ?: "../../../packages/shared/src/threadStatusCases")
    }

    /** index.json: the fields every scenario shares and the part files, in order. */
    private val cases: JsonObject by lazy {
        val file = File(casesDir, "index.json")
        assertTrue(file.isFile, "Missing cases index at ${file.absolutePath}")
        Json.parseToJsonElement(file.readText()).jsonObject
    }

    private val parts: List<String> by lazy { cases.getValue("files").jsonArray.map { it.jsonPrimitive.content } }
    private val groupsFile: JsonObject by lazy { shared("swc.threadStatusGroups", "threadStatusGroups.json") }

    /** The project's rows as a phone builds them from one machine's shells. */
    private fun rows(shells: List<ThreadShell>, online: Boolean): Map<String, ThreadSummary> {
        val environmentId = cases.getValue("environmentId").jsonPrimitive.content
        val projectId = cases.getValue("projectId").jsonPrimitive.content
        val coordinator = cases.getValue("coordinatorThreadId").jsonPrimitive.content
        val now = Instant.parse(cases.getValue("now").jsonPrimitive.content)
        // No workspace settings: the cases use the default coordinator id, which the phone must work out itself.
        val project = TestData.project(id = projectId).copy(workspaceSettings = null)
        check(project.coordinatorThreadId == coordinator) { "the cases no longer use the default coordinator id" }
        val machine = ShellSummaries.Machine(
            environmentId = environmentId,
            label = "Cases",
            online = online,
            snapshot = ShellSnapshot(snapshotSequence = 0, threads = shells, projects = listOf(project)),
        )
        val output = ShellSummaries.build(listOf(machine), now = now)
        return output.threadsByProject[ProjectRef(environmentId, projectId)].orEmpty().associateBy { it.ref.threadId }
    }

    private val scenarios: List<JsonObject> by lazy {
        assertTrue(parts.isNotEmpty(), "threadStatusCases/index.json lists no parts")
        parts.flatMap { name ->
            val file = File(casesDir, name)
            assertTrue(file.isFile, "Missing listed part at ${file.absolutePath}")
            Json.parseToJsonElement(file.readText()).jsonObject.getValue("scenarios").jsonArray.map { it.jsonObject }
        }
    }

    private fun scenario(name: String): JsonObject = scenarios.firstOrNull { it.getValue("name").jsonPrimitive.content == name } ?: fail("no scenario \"$name\"")

    private fun shellsOf(scenario: JsonObject): List<ThreadShell> =
        WireJson.decodeFromJsonElement(ListSerializer(ThreadShell.serializer()), scenario.getValue("shells"))

    private fun rowsOf(scenario: JsonObject): Map<String, ThreadSummary> =
        rows(shellsOf(scenario), online = scenario["offline"]?.jsonPrimitive?.booleanOrNull != true)

    @Test fun everyScenarioMatchesTheDesktop() {
        assertTrue(scenarios.isNotEmpty(), "threadStatusCases has no scenarios")
        val failures = mutableListOf<String>()
        val reached = mutableSetOf<CanonicalState>()
        var dated = 0
        for (scenario in scenarios) {
            val name = scenario.getValue("name").jsonPrimitive.content
            val got = rowsOf(scenario)
            val expect = scenario.getValue("expect").jsonObject
            if (got.keys != expect.keys) failures += "$name: listed ${got.keys.sorted()}, the desktop lists ${expect.keys.sorted()}"
            for ((id, value) in expect) {
                val row = got[id] ?: continue
                val state = value.jsonObject.getValue("state").jsonPrimitive.content
                val group = value.jsonObject.getValue("group").jsonPrimitive.content
                CanonicalState.fromRaw(state)?.let(reached::add) ?: failures.add("$name: unknown state $state in the cases")
                if (row.state.raw != state) failures += "$name: $id is ${row.state.raw}, the desktop says $state"
                if (row.group.raw != group) failures += "$name: $id is in ${row.group.raw}, the desktop says $group"
                // Under Failed the desktop dates the failure for its fold (null: nothing dates it);
                // no other group is asked for a date, and a row there carries none.
                val failedAt = value.jsonObject["failedAt"]
                if (group == "Failed") {
                    dated += 1
                    when {
                        failedAt == null -> failures += "$name: $id is Failed but the cases give no failedAt"
                        failedAt is JsonNull -> if (row.failedAt != null) failures += "$name: $id is dated ${row.failedAt}, the desktop leaves it undated"
                        else -> {
                            val want = Instant.parse(failedAt.jsonPrimitive.content).toEpochMilli()
                            if (row.failedAt?.toEpochMilli() != want) {
                                failures += "$name: $id failed at ${row.failedAt}, the desktop says ${failedAt.jsonPrimitive.content}"
                            }
                        }
                    }
                } else {
                    if (failedAt != null) failures += "$name: $id is $group, yet the cases date a failure"
                    if (row.failedAt != null) failures += "$name: $id is ${row.group.raw} on the phone, yet dated ${row.failedAt}"
                }
            }
        }
        if (failures.isNotEmpty()) fail("${failures.size} mismatches:\n" + failures.joinToString("\n"))
        assertTrue(dated > 0, "no Failed expectation carries a failedAt")
        // A fixture that stopped reaching a state would let a broken branch pass unnoticed.
        assertEquals(CanonicalState.entries.toSet(), reached, "states the cases reach")
    }

    /** The index lists every part in the folder and nothing else. */
    @Test fun indexListsEveryPartOnDisk() {
        val onDisk = casesDir.list { _, name -> name.endsWith(".json") && name != "index.json" }?.sorted()
            ?: fail("Missing cases folder at ${casesDir.absolutePath}")
        assertTrue(parts.isNotEmpty(), "threadStatusCases/index.json lists no parts")
        assertEquals(parts.sorted(), onDisk, "part files on disk")
    }

    /**
     * A Needs you count equals the Needs you group's rows for the same threads, built from shells:
     * a failed run and a held queue add nothing, a question for the person adds one.
     */
    @Test fun needsYouCountEqualsTheNeedsYouGroupsRows() {
        fun rowsFrom(vararg names: String): List<ThreadSummary> = rows(names.flatMap { shellsOf(scenario(it)) }, online = true).values.toList()
        fun needsYouRows(rows: List<ThreadSummary>) = ProjectThreadSections.of(rows).firstOrNull { it.group == CanonicalGroup.NeedsYou }?.threads.orEmpty()
        val steps = listOf(
            listOf("failed") to 0,
            listOf("failed", "held queue after a completed run") to 0,
            listOf("failed", "held queue after a completed run", "held queue after a failure") to 0,
            listOf("failed", "held queue after a completed run", "held queue after a failure", "approval requested") to 1,
        )
        for ((names, expected) in steps) {
            val rows = rowsFrom(*names.toTypedArray())
            assertEquals(names.size, rows.size, "rows for $names")
            assertEquals(expected, needsYouCount(rows), "count for $names")
            assertEquals(expected, needsYouRows(rows).size, "Needs you rows for $names")
        }
        // Every scenario: the count and the group agree, whatever the threads are doing.
        for (scenario in scenarios) {
            val rows = rowsOf(scenario).values.toList()
            assertEquals(needsYouRows(rows).size, needsYouCount(rows), scenario.getValue("name").jsonPrimitive.content)
        }
    }

    /**
     * A subagent's ask reaches the listed thread above it, whoever made that thread. The desktop
     * lists a person's own thread only in a linked project, so no shared case covers this.
     */
    @Test fun aSubagentsAskReachesAPersonsOwnThread() {
        val shells = shellsOf(scenario("subagent asks for approval"))
        for (maker in listOf(ActorKind.User, ActorKind.Agent)) {
            val made = shells.map { if (it.id == "thr_lead_child_asks") it.copy(createdBy = maker) else it }
            assertEquals(CanonicalGroup.NeedsYou, rows(made, online = true).getValue("thr_lead_child_asks").group, "made by $maker")
        }
    }

    /** Resolved follows the canonical state, for hiding, grouping, counting and Resolve or Reopen. */
    @Test fun resolvedMeansTheResolvedStateOnly() {
        // A settled time without the override is "Finished, not resolved": shown, offered Resolve.
        val settledAt = rowsOf(scenario("settled time without the override")).getValue("thr_settled_at_only")
        assertEquals(CanonicalGroup.Finished, settledAt.group)
        assertFalse(settledAt.isResolved)
        assertFalse(settledAt.hiddenInDrawer)
        assertEquals(ThreadAction.Resolve, settledAt.resolveAction)
        // Asking after Resolve makes it Needs you again: shown and counted, never hidden while counted.
        for ((name, id) in listOf("approval asked after Resolve" to "thr_ask_after_settle", "subagent asks after its lead was resolved" to "thr_lead_resolved_ask")) {
            val rows = rowsOf(scenario(name))
            val row = rows.getValue(id)
            assertEquals(CanonicalGroup.NeedsYou, row.group, name)
            assertFalse(row.isResolved, name)
            assertFalse(row.hiddenInDrawer, name)
            assertEquals(ThreadAction.Resolve, row.resolveAction, name)
            val shown = rows.values.filter { !it.hiddenInDrawer }
            assertEquals(needsYouCount(rows.values.toList()), needsYouCount(shown), "$name: every counted thread is shown")
        }
        // An explicit Resolve is resolved: hidden unless pinned, offered Reopen.
        val resolved = rowsOf(scenario("resolved after completing")).getValue("thr_settled")
        assertTrue(resolved.isResolved)
        assertTrue(resolved.hiddenInDrawer)
        assertFalse(resolved.copy(isPinned = true).hiddenInDrawer)
        assertEquals(ThreadAction.Unresolve, resolved.resolveAction)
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
