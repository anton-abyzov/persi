package com.specwithcode.sync

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Meaning search, with the vectors of `packages/shared/src/meaningfulSearch.test.ts` so the
 * phone reads a query as the server and the desktop do, then the drawer's ranking and the
 * finder's settle.
 */
class MeaningSearchTest {
    // Monday, December 7, 2026, 15:00 UTC.
    private val now = Instant.parse("2026-12-07T15:00:00Z")
    private fun day(month: Int, date: Int, hour: Int = 0): Instant = Instant.parse(String.format("2026-%02d-%02dT%02d:00:00Z", month + 1, date, hour))
    private fun matched(text: String, terms: List<String>) = MeaningQuery(terms, null).matchedTerms(listOf(text))

    @Test fun keepsTheSubjectOfASpokenSentence() {
        assertEquals(listOf("fix", "iphone", "notification"), MeaningSearch.terms("The thread where we fixed the iPhone notifications last week"))
        assertEquals(listOf("voice", "search"), MeaningSearch.terms("um, find the project about voice search please"))
        assertEquals(listOf("release", "script"), MeaningSearch.terms("what did I do 3 days ago with the release script"))
    }

    @Test fun keepsTypedWordsDigitsAndShortKnownRoots() {
        assertEquals(listOf("1702", "db", "pr"), MeaningSearch.terms("1702 db pr"))
        assertEquals(emptyList(), MeaningSearch.terms("thread"))
        assertEquals(emptyList(), MeaningSearch.terms("the one where we"))
        assertEquals(emptyList(), MeaningSearch.terms("ne%le"))
        assertEquals(emptyList(), MeaningSearch.terms("yesterday"))
    }

    @Test fun matchesEveryFormOfAStemmedWordAndParaphrases() {
        assertEquals(2, matched("bump the dependencies", MeaningSearch.terms("update dependency")))
        assertEquals(1, matched("slow queries", MeaningSearch.terms("query")))
        assertEquals(0, matched("Where is the one config file", MeaningSearch.terms("the one where we")))
        val terms = MeaningSearch.terms("fixed the iPhone notifications")
        assertEquals(3, matched("Repair push alerts on iOS", terms))
        assertEquals(3, matched("The bug where mobile toasts never notify", terms))
        assertEquals(1, matched("Android notification sounds", terms))
        assertEquals(0, matched("Kitchen renovation budget", terms))
    }

    @Test fun matchesWordStartsOnlyAndKeepsShortRootsWhole() {
        assertEquals(0, matched("prefix suffix", listOf("fix")))
        assertEquals(1, matched("open the PR", listOf("merg")))
        assertEquals(0, matched("price list", listOf("merg")))
        assertEquals(0, matched("machine setup", listOf("desktop")))
        assertEquals(1, matched("mac setup", listOf("desktop")))
    }

    private fun contains(query: String, at: Instant): Boolean = MeaningSearch.timeWindow(query, now, ZoneOffset.UTC)?.contains(at) == true

    @Test fun readsRelativeDaysAndWeeks() {
        assertTrue(contains("yesterday", day(11, 6, 12)))
        assertFalse(contains("yesterday", day(11, 4, 12)))
        assertTrue(contains("today", day(11, 7, 9)))
        assertTrue(contains("last week", day(11, 2, 12)))
        assertFalse(contains("last week", day(10, 25, 12)))
        assertTrue(contains("this week", day(11, 7, 10)))
        assertTrue(contains("3 days ago", day(11, 4, 12)))
        assertFalse(contains("three days ago", day(11, 1, 12)))
        assertTrue(contains("two weeks ago", day(10, 23, 12)))
        assertTrue(contains("in the last 2 days", day(11, 6, 1)))
        assertTrue(contains("recently", day(11, 3)))
    }

    @Test fun readsWeekdaysAndMonths() {
        assertTrue(contains("on Friday", day(11, 4, 12)))
        assertTrue(contains("last Monday", day(10, 30, 12)))
        assertTrue(contains("in November", day(10, 15)))
        assertFalse(contains("in November", day(11, 5)))
        assertTrue(contains("last month", day(10, 10)))
        assertTrue(contains("in March", day(2, 10)))
        assertNull(MeaningSearch.timeWindow("may we ship the March build", now, ZoneOffset.UTC))
        assertNull(MeaningSearch.timeWindow("iphone notifications", now, ZoneOffset.UTC))
    }

    @Test fun usesTheGivenTimeZoneForDayEdges() {
        val newYork = assertNotNull(MeaningSearch.timeWindow("today", now, ZoneId.of("America/New_York")))
        assertEquals(day(11, 7, 5).minusSeconds(3 * 3600), newYork.start)
    }

    // The drawer

    private fun thread(id: String, title: String, at: String, project: ProjectRef? = null) = ThreadSummary(
        ref = ThreadRef("env-a", id), projectRef = project, title = title, state = CanonicalState.Stopped, updatedAt = Instant.parse(at), machineLabel = "Studio", machineOnline = true,
    )

    @Test fun exactMatchesLeadThenMeaningThenMessagesAMachineFound() {
        val sim = ProjectSummary(ref = ProjectRef("env-a", "sim"), title = "Football sim", machineLabel = "Studio", machineOnline = true)
        val kitchen = ProjectSummary(ref = ProjectRef("env-a", "kitchen"), title = "Kitchen", machineLabel = "Studio", machineOnline = true)
        val threads = listOf(
            thread("exact", "Goal celebrations", "2026-12-01T10:00:00Z", sim.ref),
            thread("meaning", "Celebrations after a goal", "2026-12-06T10:00:00Z", sim.ref),
            thread("said", "Untitled", "2026-12-05T10:00:00Z", kitchen.ref),
            thread("other", "Tiles", "2026-12-07T10:00:00Z", kitchen.ref),
        )
        val content = listOf(ThreadContentMatch(ThreadRef("env-a", "said"), "we talked about goal celebrations"))
        val results = DrawerSearch.of("goal celebrations", listOf(kitchen, sim), threads, content, now = now)
        assertEquals(listOf("exact", "meaning", "said"), results.threads.map { it.ref.threadId })
        // Only a thread found by its messages shows the message.
        assertEquals(mapOf(ThreadRef("env-a", "said") to "we talked about goal celebrations"), results.snippets)
        assertEquals(listOf("sim", "kitchen"), results.projects.map { it.ref.projectId })

        // A short project name needs fewer of a long sentence's terms.
        val spoken = DrawerSearch.of("the football project where we did goal celebrations", listOf(kitchen, sim), emptyList(), now = now)
        assertEquals(listOf(sim.ref), spoken.projects.map { it.ref })
        // One letter narrows by exact match only.
        assertEquals(listOf("kitchen"), DrawerSearch.of("k", listOf(kitchen, sim), threads, now = now).projects.map { it.ref.projectId })
    }

    @Test fun sampleDataFindsTheReleaseThreadByMeaning() {
        // The drawer's instrumented search types "deploy": no sample thread says it, but the
        // release checklist means it.
        val threads = FixtureSample.threads(now)
        assertTrue(threads.none { it.matchesExactly("deploy") })
        val results = DrawerSearch.of("deploy", FixtureSample.projects, threads, now = now)
        assertTrue("t-release" in results.threads.map { it.ref.threadId })
    }

    @Test fun aTimeClueAloneListsOnlyThatSpan() {
        val threads = listOf(thread("old", "Tiles", "2026-11-01T10:00:00Z"), thread("new", "Paint", "2026-12-06T12:00:00Z"))
        assertEquals(listOf("new"), ThreadMeaningRank.rank(threads, MeaningQuery("yesterday", now, ZoneOffset.UTC), emptyList()).map { it.ref.threadId })
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test fun theFinderAsksOnceTheQueryIsStillAndDropsOlderAnswers() = runTest {
        val asked = mutableListOf<String>()
        val finder = FinderSearch(this, { query -> asked += query; listOf(ThreadContentMatch(ThreadRef("env-a", query), query)) })
        finder.queryChanged("vo")
        advanceTimeBy(200)
        finder.queryChanged("voice")
        advanceTimeBy(349)
        runCurrent()
        assertTrue(asked.isEmpty())
        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf("voice"), asked)
        assertEquals("voice", finder.answer.value.query)
        // Too short to ask: answered at once with nothing.
        finder.queryChanged("v")
        assertEquals(FinderSearch.Answer(emptyList(), "v"), finder.answer.value)
        finder.close()
    }
}
