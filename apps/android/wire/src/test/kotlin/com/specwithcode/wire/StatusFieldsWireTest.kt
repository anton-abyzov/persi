package com.specwithcode.wire

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import org.junit.Test
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The thread shell fields the status engine reads. An older server sends none of them, a newer
 * one may send values the phone does not know; neither may lose the shell.
 */
class StatusFieldsWireTest {
    private val base = Fixture.json("threadShell.min.json") as JsonObject

    private fun shell(vararg extra: Pair<String, String>): ThreadShell {
        val fields: Map<String, JsonElement> = extra.associate { (key, json) -> key to parse(json) }
        return JsonObject(base + fields).decode()
    }

    @Test fun anOlderServerShellStillDecodes() {
        val shell = JsonObject(base).decode<ThreadShell>()
        assertEquals("thr_1", shell.id)
        assertNull(shell.lifecycleSummary)
        assertTrue(shell.lostBackgroundWork.isEmpty())
        assertNull(shell.nativeSubagentStatus)
        assertNull(shell.nativeSubagentCompletedAt)
        assertNull(shell.activeRunActivityAt)
        assertNull(shell.pullRequests)
        assertNull(shell.goal)
        // Absent, not null: the desktop reads these two differently.
        assertNull(shell.sentLatestRunCompletedAt)
        assertNull(shell.sentActiveWork)
    }

    @Test fun absentAndNullStayApart() {
        val nulls = shell("latestRunCompletedAt" to "null", "activeWork" to "null")
        assertEquals(Sent<Instant>(null), nulls.sentLatestRunCompletedAt)
        assertEquals(Sent<ActiveWork>(null), nulls.sentActiveWork)
        assertNull(nulls.latestRunCompletedAt)
        assertNull(nulls.activeWork)
        assertEquals(JsonNull, encodeToJSON(nulls)["latestRunCompletedAt"])
    }

    @Test fun statusFieldsDecode() {
        val shell = shell(
            "lifecycleSummary" to """{"runId":"run-1","acceptanceRevision":"r1","requestedAt":"2026-12-01T10:00:00.000Z","recordedAt":"2026-12-01T10:05:00.000Z","validUntil":"2026-12-02T10:05:00.000Z","kind":"verified","scope":"thread","reportedBy":"agent","pendingGates":[{"gate":"ci","reason":"checks running"}],"obligations":[{"kind":"stopped","reason":"r","owner":"o","nextEvent":"n","needsUserOutput":true}],"obligationCount":1,"goalObligations":[],"goalObligationCount":0}""",
            "lostBackgroundWork" to """["monitor-1", 7, "task-2"]""",
            "nativeSubagentStatus" to "\"completed\"",
            "nativeSubagentCompletedAt" to "\"2026-12-01T10:00:00.000Z\"",
            "activeRunActivityAt" to "\"2026-12-01T10:01:00.000Z\"",
            "activeWork" to """{"label":"Waiting on thr_2","startedAt":"2026-12-01T10:00:00.000Z","waitThreadId":"thr_2","kind":"thread"}""",
            "pullRequests" to """[{"number":42,"url":"https://github.com/o/r/pull/42","snapshot":{"state":"open"},"watch":{"startedAt":"2026-12-01T09:00:00.000Z","passed":false}},{"number":"nope"}]""",
            "goal" to """{"objective":"Ship it","status":"paused"}""",
            "latestRunCompletedAt" to "\"2026-12-01T09:30:00.000Z\"",
        )
        val summary = assertNotNull(shell.lifecycleSummary)
        assertEquals("verified", summary.kind)
        assertEquals(listOf("ci"), summary.pendingGates.map { it.gate })
        assertTrue(summary.obligations.single().needsUserOutput)
        assertEquals(listOf("monitor-1", "task-2"), shell.lostBackgroundWork)
        assertEquals("completed", shell.nativeSubagentStatus)
        assertEquals(Instant.parse("2026-12-01T10:00:00Z"), shell.nativeSubagentCompletedAt)
        assertEquals(Instant.parse("2026-12-01T10:01:00Z"), shell.activeRunActivityAt)
        assertEquals("thread", shell.activeWork?.kind)
        val pr = assertNotNull(shell.pullRequests).single()
        assertEquals(42, pr.number)
        assertEquals("open", pr.snapshot?.state)
        assertEquals(false, pr.watch?.passed)
        assertEquals("paused", shell.goal?.status)
        assertEquals(Instant.parse("2026-12-01T09:30:00Z"), shell.latestRunCompletedAt)
    }

    @Test fun unknownOrMalformedValuesNeverLoseTheShell() {
        val shell = shell(
            "status" to "\"teleporting\"",
            "executionState" to "\"orbiting\"",
            "settledOverride" to "\"maybe\"",
            "lastErrorClass" to "\"cosmic_ray\"",
            "lifecycleSummary" to """{"runId":5}""",
            "pullRequests" to "\"not a list\"",
            "activeWork" to """{"label":"x","startedAt":"later","kind":"teleport"}""",
            "goal" to "[]",
            "nativeSubagentCompletedAt" to "\"yesterday\"",
            "activeRunActivityAt" to "12",
            "lostBackgroundWork" to "{}",
        )
        assertEquals("thr_1", shell.id)
        assertEquals("teleporting", shell.status.rawValue)
        assertNull(shell.lifecycleSummary)
        assertNull(shell.pullRequests)
        assertNull(shell.activeWork)
        assertNull(shell.goal)
        assertNull(shell.nativeSubagentCompletedAt)
        assertNull(shell.activeRunActivityAt)
        assertTrue(shell.lostBackgroundWork.isEmpty())
    }
}
