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
    val aide: ProjectSection?,
    val pinned: List<ProjectSection>,
    val others: List<ProjectSection>,
    val automated: List<ProjectSection>,
    val needsYou: List<ThreadSummary>,
    val recent: List<ThreadSummary>,
    val totalPending: Int,
) {
    val isEmpty: Boolean get() = aide == null && pinned.isEmpty() && others.isEmpty() && automated.isEmpty()

    companion object {
        fun from(state: AppState): OverviewUi {
            fun section(project: ProjectSummary): ProjectSection {
                // Hidden only when resolved by its canonical state, so every counted thread is a row.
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
            val all = state.threadsByProject.values.flatten().distinctBy { it.ref }
            val needs = all.filter { it.needsAttention }.sortedByDescending { it.updatedAt }
            return OverviewUi(
                aide = state.aide?.let(::section),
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

