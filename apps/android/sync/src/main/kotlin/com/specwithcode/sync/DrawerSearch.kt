package com.specwithcode.sync

import com.specwithcode.wire.SearchThreadsInput
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.text.Normalizer
import java.time.Instant
import java.time.ZoneId

/**
 * Drawer search over projects and threads, as the iPhone's `SearchResults`. Typed and spoken
 * queries go through the same path: exact matches first, in the order they had, then threads
 * that match by meaning (title, preview, project, or the messages a machine found), then
 * projects named like the query or holding those threads.
 */
data class DrawerSearch(
    val projects: List<ProjectSummary>,
    val threads: List<ThreadSummary>,
    /** The matching message text for threads found by what was said in them. */
    val snippets: Map<ThreadRef, String> = emptyMap(),
) {
    val isEmpty: Boolean get() = projects.isEmpty() && threads.isEmpty()

    companion object {
        const val HINT = "Type or say a project or thread, or what it was about."

        fun of(
            query: String,
            projects: List<ProjectSummary>,
            threads: List<ThreadSummary>,
            content: List<ThreadContentMatch> = emptyList(),
            threadLimit: Int = 30,
            now: Instant = Instant.now(),
            zone: ZoneId = ZoneId.systemDefault(),
        ): DrawerSearch {
            val needle = query.trim()
            // Every project is listed before anything is typed, Persi and pinned first (pins keep
            // their own order), then the most recently active; typing only narrows that list.
            val listed = recentFirst(projects.filter { !it.archived && !it.isAutomated }, threads)
            if (needle.isEmpty()) return DrawerSearch(listed, emptyList())
            val exactProjects = listed.filter { standardContains(it.title, needle) }
            val exactThreads = threads.filter { it.matchesExactly(needle) }
            val exactRefs = exactThreads.map { it.ref }.toSet()
            val meaning = MeaningQuery(needle, now, zone)
            val ranked = ThreadMeaningRank.rank(threads, meaning, content, exactRefs)
            val shownThreads = (exactThreads + ranked).take(threadLimit)
            val found = LinkedHashMap<ThreadRef, String>()
            for (match in content) found.putIfAbsent(match.ref, match.snippet)
            val snippets = shownThreads.filter { it.ref !in exactRefs }.mapNotNull { thread -> found[thread.ref]?.let { thread.ref to it } }.toMap()
            if (!meaning.isMeaningful) return DrawerSearch(exactProjects, shownThreads, snippets)
            // As the desktop finders: projects named like the query, then projects whose threads
            // it found, in the order of their first found thread. A short name needs fewer of a
            // long sentence's terms ("the football project where we did goal celebrations"
            // finds "Football sim").
            val shown = exactProjects.map { it.ref }.toMutableSet()
            val named = if (meaning.terms.isEmpty()) emptyList() else listed.filter { project ->
                if (project.ref in shown) return@filter false
                val nameTerms = MeaningSearch.terms(project.title).size
                val needed = minOf(meaning.requiredMatches, maxOf(1, (nameTerms + 1) / 2))
                meaning.matchedTerms(listOf(project.title)) >= needed
            }
            shown += named.map { it.ref }
            val related = mutableListOf<ProjectSummary>()
            for (thread in ranked) {
                val ref = thread.projectRef ?: continue
                val project = listed.firstOrNull { it.contains(ref) } ?: continue
                if (project.ref in shown) continue
                shown += project.ref
                related += project
            }
            return DrawerSearch(exactProjects + named + related, shownThreads, snippets)
        }

        /** Searchable projects and threads in [state]: Persi's rows, then projects; every thread once, most recent first. */
        fun of(query: String, state: AppState, content: List<ThreadContentMatch> = emptyList(), now: Instant = Instant.now()): DrawerSearch =
            of(
                query,
                state.aideSeats.ifEmpty { listOfNotNull(state.aide) } + state.projects,
                (state.threadsByProject.values.flatten() + state.recentThreads).distinctBy { it.ref }.sortedByDescending { it.activityAt },
                content,
                now = now,
            )

        private fun recentFirst(projects: List<ProjectSummary>, threads: List<ThreadSummary>): List<ProjectSummary> {
            val latest = HashMap<ProjectRef, Instant>()
            for (thread in threads) {
                val ref = thread.projectRef ?: continue
                latest[ref] = maxOf(latest[ref] ?: Instant.MIN, thread.activityAt)
            }
            fun rank(p: ProjectSummary) = if (p.kind == ProjectKind.Personal) 0 else if (p.isPinned) 1 else 2
            // Only unpinned projects move by activity; a project linked across machines counts its newest copy.
            fun active(p: ProjectSummary) = if (rank(p) < 2) Instant.MIN else (listOf(p.ref) + p.members.map { it.ref }).mapNotNull { latest[it] }.maxOrNull() ?: Instant.MIN
            return projects.withIndex().sortedWith(
                compareBy<IndexedValue<ProjectSummary>> { rank(it.value) }.thenByDescending { active(it.value) }.thenBy { it.index },
            ).map { it.value }
        }

        private val marks = Regex("\\p{Mn}+")

        private fun foldForMatch(text: String): String = marks.replace(Normalizer.normalize(text, Normalizer.Form.NFD), "").lowercase()

        /** Case- and accent-insensitive containment, as `localizedStandardContains`. */
        fun standardContains(text: String, needle: String): Boolean = foldForMatch(text).contains(foldForMatch(needle))
    }
}

/** A case- and accent-insensitive match on a thread's title, agent, preview or project. */
fun ThreadSummary.matchesExactly(needle: String): Boolean =
    DrawerSearch.standardContains(title, needle) ||
        DrawerSearch.standardContains(identity.label, needle) ||
        preview?.let { DrawerSearch.standardContains(it, needle) } == true ||
        projectTitle?.let { DrawerSearch.standardContains(it, needle) } == true

/**
 * What a finder (the drawer's search, a project's thread search) knows beyond its text: the
 * machines' message matches for the query. Dictation rewrites the query many times a second;
 * each machine is asked once the query has been still for [settleMillis], and an answer for an
 * older query is dropped. Call [queryChanged] on every change of the field and [close] when the
 * finder closes.
 */
class FinderSearch(
    private val scope: CoroutineScope,
    private val search: suspend (String) -> List<ThreadContentMatch>,
    private val settleMillis: Long = SETTLE_MILLIS,
) {
    data class Answer(val content: List<ThreadContentMatch> = emptyList(), val query: String = "")

    private val mutableAnswer = MutableStateFlow(Answer())

    /** The machines' matches and the query they answer. */
    val answer: StateFlow<Answer> = mutableAnswer.asStateFlow()

    private var asked = ""
    private var pending: Job? = null

    fun queryChanged(query: String) {
        val trimmed = query.trim()
        if (trimmed == asked) return
        asked = trimmed
        pending?.cancel()
        if (SearchThreadsInput.query(trimmed) == null) {
            mutableAnswer.value = Answer(emptyList(), trimmed)
            return
        }
        pending = scope.launch {
            delay(settleMillis)
            val matches = search(trimmed)
            if (asked == trimmed) mutableAnswer.value = Answer(matches, trimmed)
        }
    }

    fun close() {
        pending?.cancel()
        pending = null
    }

    companion object {
        const val SETTLE_MILLIS = 350L
    }
}
