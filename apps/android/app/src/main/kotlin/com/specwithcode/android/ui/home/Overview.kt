package com.specwithcode.android.ui.home

import com.specwithcode.sync.AppState
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.ThreadActivityCounts
import com.specwithcode.sync.ThreadSummary
import com.specwithcode.sync.needsYouCount

/** A project row in the drawer, with its threads and badge counts. */
data class ProjectSection(
    val project: ProjectSummary,
    val threads: List<ThreadSummary>,
    /** Threads in the Needs you group, exactly; a failure or a held queue alone is not counted. */
    val pendingCount: Int,
    /** Threads whose canonical state is Working. */
    val workingCount: Int,
    /** Threads whose canonical state is Waiting: neither working nor idle. */
    val waitingCount: Int = 0,
)

/** What the overview and drawer show, derived from [AppState] only. */
data class OverviewUi(
    /** Persi's rows: one for the machines linked, then one per assistant that did not join. */
    val aides: List<ProjectSection>,
    val pinned: List<ProjectSection>,
    val others: List<ProjectSection>,
    val automated: List<ProjectSection>,
    val needsYou: List<ThreadSummary>,
    val recent: List<ThreadSummary>,
    val totalPending: Int,
) {
    /** The row the phone talks to, first of [aides]. */
    val aide: ProjectSection? get() = aides.firstOrNull()

    val isEmpty: Boolean get() = aides.isEmpty() && pinned.isEmpty() && others.isEmpty() && automated.isEmpty()

    companion object {
        /** A project's row with its threads; hidden only when resolved by its canonical state, so every counted thread is a row. */
        fun section(state: AppState, project: ProjectSummary): ProjectSection {
            val threads = state.threads(project.ref).filter { !it.hiddenInDrawer }
            val counts = ThreadActivityCounts.of(threads)
            return ProjectSection(
                project = project,
                threads = threads.sortedWith(compareBy<ThreadSummary> { !it.isPinned }.thenByDescending { it.updatedAt }),
                pendingCount = needsYouCount(threads),
                workingCount = counts.working,
                waitingCount = counts.waiting,
            )
        }

        fun from(state: AppState): OverviewUi {
            fun section(project: ProjectSummary) = section(state, project)
            val all = state.threadsByProject.values.flatten().distinctBy { it.ref }
            val needs = all.filter { it.needsAttention }.sortedByDescending { it.updatedAt }
            val aide = state.aide?.takeIf { !it.archived }
            return OverviewUi(
                aides = if (aide == null) emptyList() else state.aideSeats.ifEmpty { listOf(aide) }.filter { !it.archived }.map(::section),
                pinned = state.pinnedProjects.map(::section),
                others = state.otherProjects.map(::section),
                automated = state.automatedProjects.map(::section),
                needsYou = needs,
                recent = state.recentThreads.filter { !it.needsAttention },
                totalPending = needs.size,
            )
        }
    }
}
