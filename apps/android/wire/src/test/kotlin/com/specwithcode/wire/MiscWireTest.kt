package com.specwithcode.wire

import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DeviceStateTest {
    @Test fun decodesAServerStateAndIgnoresFieldsItDoesNotRead() {
        val state = decodeJSON<DeviceServiceState>(
            """
            {"supportsHostRetry":true,"hosts":[{"id":"local","kind":"local","label":"M4","tools":{"hub":"1.2.0"}}],
             "hostStatus":"ready","hostStatuses":{"local":{"status":"ready"}},
             "devices":[{"hostId":"local","id":"439CE36F","platform":"ios","name":"iPhone Duo","version":"iOS 26.0","booted":true,"physical":false,"formFactor":"fold"}],
             "sessions":[{"threadId":"t-1","hostId":"local","deviceId":"439CE36F","platform":"ios","openedAt":"2026-10-25T08:00:00.000Z"}],
             "onboardingCompleted":true,"agentAccessEnabled":true,"hubBasePath":"/api/device-hub","revision":7}
            """.trimIndent(),
        )
        assertEquals(listOf(DeviceHostSummary(id = "local", kind = "local", label = "M4")), state.hosts)
        assertEquals("iPhone Duo", state.devices.first().name)
        assertEquals(DevicePlatform.Ios, state.devices.first().platform)
        assertEquals("439CE36F", state.sessions.first().deviceId)
        assertEquals("ready", state.hostStatus)
        assertEquals(7, state.revision)
        assertEquals("/api/device-hub", state.hubPath)
    }

    @Test fun skipsEntriesItCannotReadAndDefaultsMissingLists() {
        val state = decodeJSON<DeviceServiceState>(
            """
            {"devices":[{"hostId":"local","id":"a","platform":"ios","name":"One"},{"id":"no-host"},{"hostId":"h","id":"b","platform":"tvos","name":"Two"}],
             "sessions":"not a list","hostStatus":42,"hubBasePath":"https://elsewhere.example/hub"}
            """.trimIndent(),
        )
        assertEquals(listOf("a", "b"), state.devices.map { it.id })
        assertEquals("tvos", state.devices.last().platform.rawValue)
        assertTrue(state.hosts.isEmpty())
        assertTrue(state.sessions.isEmpty())
        assertNull(state.hostStatus)
        // Only an origin-relative hub path is used.
        assertEquals("/api/device-hub", state.hubPath)
    }
}

class PromptSuggestionWireTest {
    private val run = """"id":"run_1","threadId":"thr_1","ordinal":1,"providerInstanceId":"claudeAgent","modelSelection":{"instanceId":"claudeAgent","model":"claude-opus-5-5"},"userMessageId":"msg_1","status":"completed","requestedAt":"2026-10-18T06:11:00.000Z""""

    @Test fun runWithoutSuggestion() {
        val decoded = decodeJSON<Run>("{$run}")
        assertNull(decoded.promptSuggestion)
        assertNull(encodeToJSON(decoded)["promptSuggestion"])
    }

    @Test fun runWithSuggestion() {
        val decoded = decodeJSON<Run>("""{$run,"promptSuggestion":{"text":"Open a PR","source":"provider"}}""")
        assertEquals(PromptSuggestion(text = "Open a PR", source = "provider"), decoded.promptSuggestion)
        val round = encodeToJSON(decoded)
        assertEquals(JsonPrimitive("Open a PR"), round["promptSuggestion"]["text"])
        assertEquals(JsonPrimitive("provider"), round["promptSuggestion"]["source"])
    }

    @Test fun malformedSuggestionKeepsTheRun() {
        val decoded = decodeJSON<Run>("""{$run,"promptSuggestion":{"text":7}}""")
        assertEquals("run_1", decoded.id)
        assertNull(decoded.promptSuggestion)
    }

    @Test fun promptSuggestedEvent() {
        val json = """{"id":"ev_ps","threadId":"thr_1","runId":"run_1","occurredAt":"2026-10-18T06:20:00.000Z","type":"run.prompt-suggested","payload":{"runId":"run_1","promptSuggestion":{"text":"Run the tests","source":"generated"}}}"""
        val event = decodeJSON<DomainEvent>(json)
        assertTrue("run.prompt-suggested" in DomainEvent.typedEventTypes)
        assertFalse(event.isUnknown)
        val payload = assertIs<DomainEvent.Payload.PromptSuggestionPayload>(event.payload)
        assertEquals(RunPromptSuggestion("run_1", PromptSuggestion("Run the tests", "generated")), payload.value)
        assertEquals(parse(json), encodeToJSON(event))
    }

    @Test fun malformedPromptSuggestedEventFails() {
        assertFailsWith<IllegalArgumentException> {
            decodeJSON<DomainEvent>(
                """{"id":"ev_ps","threadId":"thr_1","occurredAt":"2026-10-18T06:20:00.000Z","type":"run.prompt-suggested","payload":{"runId":"run_1"}}""",
            )
        }
    }
}

class ProjectOriginTest {
    @Test fun demoFoldersAreAutomatedLikeTheWeb() {
        // Sample apps an agent registered to record a demo (October 30, 2026).
        assertTrue(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/Projects/experiments/greet-app-demo"))
        assertTrue(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/Projects/experiments/swc-demo-greet-fleet"))
        // Only whole words count, and the app's projects folder is always the person's.
        assertFalse(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/Projects/demographics"))
        assertFalse(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/Projects/demo/invoices"))
        assertFalse(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/.specwithcode/m4/projects/demo-notes"))
        assertFalse(ProjectOrigin.isAutomatedWorkspaceRoot("/Users/x/Projects/sw-easychamp"))
    }
}

class ProjectWorkspaceErrorTextTest {
    private fun error(vararg fields: Pair<String, String>): ServerError = ServerError.from(
        listOf(RpcCause.Fail(obj("_tag" to JsonPrimitive("ProjectWorkspaceError"), *fields.map { it.first to JsonPrimitive(it.second) }.toTypedArray()))),
    )

    @Test fun showsTheReasonTheServerSent() {
        val refused = error("code" to "provider_unavailable", "detail" to "Copilot is not installed on this machine.")
        assertEquals(ServerError.Kind.ProjectWorkspace("provider_unavailable"), refused.kind)
        assertEquals("Copilot is not installed on this machine.", refused.message)
    }

    @Test fun aServerWithoutDetailStillGetsASentence() {
        val refused = error("code" to "provider_unavailable")
        assertTrue(refused.message.startsWith("The coordinator's model can't run on that machine."))
        assertFalse(refused.message.contains("provider_unavailable"))
    }
}

class ActiveWorkPhraseTest {
    private fun work(label: String, kind: String? = null) = ActiveWork(label, java.time.Instant.EPOCH, kind = kind)

    /** A row never shows the raw command line or prompt, only what kind of step it is. */
    @Test fun eachKindHasItsPhrase() {
        assertEquals("Running a command", work("pnpm test --filter x", "command").phrase)
        assertEquals("Using a tool", work("mcp__x__y", "tool").phrase)
        assertEquals("Waiting on a subagent", work("Review the diff", "subagent").phrase)
        assertEquals("Waiting on another thread", work("thr_9", "thread").phrase)
        assertEquals("Waiting on a delegated task", work("Port the tests", "task").phrase)
    }

    /** An older machine sends no kind, but its fixed labels still name one. */
    @Test fun olderMachinesFixedLabelsNameTheirKind() {
        assertEquals("Waiting on another thread", work("another thread").phrase)
        assertEquals("Waiting on a delegated task", work("a delegated task").phrase)
        assertEquals("Waiting on a subagent", work("a subagent").phrase)
        assertEquals("Using a tool", work("a tool").phrase)
        assertEquals("Using a tool", work("rm -rf build").phrase)
    }

    @Test fun anUnknownKindFallsBackToTheLabel() {
        assertEquals("Waiting on a subagent", work("a subagent", "hologram").phrase)
        assertEquals("Using a tool", work("whatever", "hologram").phrase)
    }
}

class OpeningChoicesTest {
    private val options = listOf(
        UserInputQuestion.Option("Alpha", "Reachable.", value = "a", recommended = true),
        UserInputQuestion.Option("Beta", "Reachable.", recommended = true),
        UserInputQuestion.Option("Gamma", "Stays off."),
    )

    private fun question(multiSelect: Boolean? = null, required: Boolean? = null) =
        UserInputQuestion(id = "q", question = "Which?", options = options, multiSelect = multiSelect, required = required)

    @Test fun onlyAnOptionalMultiSelectOpensWithItsRecommendedOptionsTicked() {
        assertEquals(listOf("a", "Beta"), question(multiSelect = true, required = false).openingChoices)
        // Recommended is only a label on every other card: a first tap ticks what was tapped.
        assertTrue(question(multiSelect = true).openingChoices.isEmpty())
        assertTrue(question(multiSelect = true, required = true).openingChoices.isEmpty())
        assertTrue(question(required = false).openingChoices.isEmpty())
    }
}

class SearchThreadsWireTest {
    @Test fun shortOrOversizedQueriesKeepTheServerBounds() {
        assertNull(SearchThreadsInput.query(" a "))
        assertEquals("ci", SearchThreadsInput.query("ci"))
        assertEquals(200, SearchThreadsInput.query("x".repeat(250))?.length)
        assertEquals("the thread", SearchThreadsInput.query("  the thread  "))
        // Cut to 200 and trimmed again, a query too short is still refused.
        assertNull(SearchThreadsInput.query("a" + " ".repeat(199) + "b"))
    }

    /** A malformed match is dropped, not the whole answer. */
    @Test fun aMatchThisBuildCannotReadIsDropped() {
        val result = decodeJSON<SearchThreadsResult>(
            """{"matches":[{"threadId":"thr_9","projectId":"p1","source":"user","snippet":"Fixed the iPhone push alerts","messageCreatedAt":"2026-12-02T10:00:00.000Z"},{"threadId":"thr_8","source":"assistant"},null]}""",
        )
        assertEquals(
            listOf(SearchThreadsResult.Match("thr_9", "Fixed the iPhone push alerts", WireDates.parse("2026-12-02T10:00:00.000Z"))),
            result.matches,
        )
        assertTrue(decodeJSON<SearchThreadsResult>("{}").matches.isEmpty())
        assertTrue(decodeJSON<SearchThreadsResult>("""{"matches":"soon"}""").matches.isEmpty())
    }

    @Test fun inputEncodesQueryAndLimit() {
        assertEquals(obj("query" to JsonPrimitive("push alerts"), "limit" to JsonPrimitive(30)), encodeToJSON(SearchThreadsInput("push alerts")))
    }
}
