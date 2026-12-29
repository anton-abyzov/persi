package com.specwithcode.sync

import com.specwithcode.wire.ServerProviderSummary
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * One project's thread list as the desktop shows it. The web runs the same cases in
 * apps/web/src/studio/threadListCases.test.ts and the iPhone in ThreadListCasesTests.swift.
 */
class ThreadListCasesTest {
    private val file: JsonObject by lazy {
        val path = File(System.getProperty("swc.threadListCases") ?: "../../../packages/shared/src/threadList.cases.json")
        assertTrue(path.isFile, "Missing shared cases at ${path.absolutePath}")
        Json.parseToJsonElement(path.readText()).jsonObject
    }
    private val environmentId get() = file.getValue("environmentId").jsonPrimitive.content
    private val projectId get() = file.getValue("projectId").jsonPrimitive.content
    private val threads get() = file.getValue("threads").jsonArray.map { it.jsonObject }

    /** The machine's provider catalog the cases name rows against. */
    private val providers: List<ServerProviderSummary> by lazy {
        WireJson.decodeFromJsonElement(ListSerializer(ServerProviderSummary.serializer()), file.getValue("providers"))
    }

    private fun JsonObject.text(key: String) = this[key]?.jsonPrimitive?.contentOrNull
    private fun JsonObject.flag(key: String) = this[key]?.jsonPrimitive?.booleanOrNull == true

    /** The shell a machine sends for one case, with [extra] fields on top. */
    private fun shell(case: JsonObject, extra: Map<String, kotlinx.serialization.json.JsonElement> = emptyMap()): ThreadShell {
        val at = "2026-11-10T15:00:00.000Z"
        val id = case.getValue("id").jsonPrimitive.content
        val parent = case.text("parent")
        val json = buildJsonObject {
            put("createdBy", case.getValue("createdBy").jsonPrimitive.content)
            put("id", id)
            put("projectId", projectId)
            put("title", case.getValue("title").jsonPrimitive.content)
            put("providerInstanceId", case.getValue("provider").jsonPrimitive.content)
            put("modelSelection", buildJsonObject { put("instanceId", case.getValue("provider")); put("model", case.getValue("model")) })
            put("runtimeMode", "full-access")
            put("interactionMode", "default")
            put("lineage", buildJsonObject {
                put("parentThreadId", parent?.let(::JsonPrimitive) ?: JsonNull)
                put("relationshipToParent", if (parent == null) JsonNull else JsonPrimitive("subagent"))
                put("rootThreadId", parent ?: id)
            })
            put("status", "idle")
            put("hasActionableProposedPlan", false)
            put("pendingBackgroundTasks", buildJsonArray {})
            put("providerInstanceHistory", buildJsonArray {})
            put("itemCount", 2)
            put("visibleItemCount", 2)
            put("createdAt", at)
            put("updatedAt", at)
            if (case.flag("imported")) put("historyOrigin", "v1_import")
            if (case.flag("settled")) put("settledOverride", "settled")
            if (case.flag("deleted")) put("deletedAt", at)
            for ((key, value) in extra) put(key, value)
        }
        return WireJson.decodeFromJsonElement(ThreadShell.serializer(), json)
    }

    private fun rows(shells: List<ThreadShell>): List<ThreadSummary> {
        val machine = ShellSummaries.Machine(
            environmentId = environmentId,
            label = "MacBook Air",
            online = true,
            snapshot = ShellSnapshot(snapshotSequence = 0, threads = shells, projects = listOf(TestData.project(id = projectId))),
            providers = providers,
        )
        // A fixed clock: states read snoozes, receipts and quiet runs against it.
        return ShellSummaries.build(listOf(machine), now = java.time.Instant.parse("2026-11-10T15:00:00Z"))
            .threadsByProject[ProjectRef(environmentId, projectId)].orEmpty()
    }

    private fun groupOf(id: String, rows: List<ThreadSummary>): String? =
        ProjectThreadSections.of(rows).firstOrNull { section -> section.threads.any { it.ref.threadId == id } }?.group?.raw

    @Test fun listsAndGroupsEachThreadAsTheDesktopDoes() {
        val shells = threads.map { shell(it) }
        val rows = rows(shells)
        assertEquals(threads.filter { it.flag("listed") }.map { it.text("id") }.toSet(), rows.map { it.ref.threadId }.toSet(), "listed threads")
        for (case in threads.filter { it.flag("listed") }) {
            val id = case.text("id")!!
            assertEquals(case.text("group"), groupOf(id, rows), case.text("name"))
            // Who runs it, in the desktop's words: the driver names the harness, the model drops its maker.
            val row = rows.first { it.ref.threadId == id }
            assertEquals(case.text("label"), row.identity.label, case.text("name"))
        }
    }

    @Test fun groupsAttentionAsTheDesktopDoes() {
        val base = threads.first { it.text("id") == "thr_login" }
        for (input in file.getValue("attention").jsonArray.map { it.jsonObject }) {
            val name = input.text("name")
            val extra = buildMap {
                // A machine reports a run alongside any run status; with no run the thread has
                // never started and the status is ignored, as on the desktop.
                put("latestRunId", JsonPrimitive("run-1"))
                put("status", JsonPrimitive(input.text("status")))
                input.text("error")?.let { put("lastErrorClass", JsonPrimitive(it)) }
                input["held"]?.jsonPrimitive?.intOrNull?.let { put("heldQueuedCount", JsonPrimitive(it)) }
                input.text("blocker")?.let { put("reportedBlocker", JsonPrimitive(it)) }
                if (input.flag("plan")) put("hasActionableProposedPlan", JsonPrimitive(true))
                if (input.flag("resolved")) put("settledOverride", JsonPrimitive("settled"))
                put("executionState", JsonPrimitive(if (input.flag("fenced")) "fenced" else "running"))
            }
            val row = assertNotNull(rows(listOf(shell(base, extra))).firstOrNull(), name)
            assertEquals(input.text("group"), groupOf(row.ref.threadId, listOf(row)), name)
            // A failed run or a held queue alone is not a Needs you count.
            assertEquals(input.text("group") == "Needs you", row.needsAttention, "$name: needs you")
        }
    }

    @Test fun importedSessionTitlesMatchTheServer() {
        for (entry in file.getValue("titles").jsonArray.map { it.jsonObject }) {
            val title = entry.getValue("title").jsonPrimitive.content
            assertEquals(entry.flag("markup"), ThreadTitle.isHarnessMarkup(title), title)
        }
        assertEquals("Imported session", ThreadTitle.shown("  <environment_context>"))
        assertEquals("New thread", ThreadTitle.shown("  "))
    }
}
