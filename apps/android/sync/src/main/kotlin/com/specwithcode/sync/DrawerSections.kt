package com.specwithcode.sync

import com.specwithcode.wire.MachineColor
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit

/** Recent chats by day, newest first, as the iPhone's `RecentChatGroups`. */
data class RecentChatGroups(val groups: List<Group>) {
    data class Group(val label: String, val threads: List<ThreadSummary>)

    companion object {
        val LABELS = listOf("Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older")

        /** A date in the future counts as today. */
        fun bucket(date: Instant, now: Instant, zone: ZoneId = ZoneId.systemDefault()): String {
            val days = ChronoUnit.DAYS.between(date.atZone(zone).toLocalDate(), now.atZone(zone).toLocalDate())
            return when {
                days <= 0 -> LABELS[0]
                days == 1L -> LABELS[1]
                days <= 7 -> LABELS[2]
                days <= 30 -> LABELS[3]
                else -> LABELS[4]
            }
        }

        fun of(threads: List<ThreadSummary>, now: Instant = Instant.now(), zone: ZoneId = ZoneId.systemDefault()): RecentChatGroups {
            val sorted = threads.sortedWith(
                compareByDescending<ThreadSummary> { it.activityAt }.thenBy { it.ref.environmentId }.thenBy { it.ref.threadId },
            )
            val byDate = sorted.groupBy { bucket(it.activityAt, now, zone) }
            return RecentChatGroups(LABELS.mapNotNull { label -> byDate[label]?.let { Group(label, it) } })
        }
    }
}

/** The drawer's "Show all" and folded sections. */
data class DrawerFolds(
    val allProjects: Boolean = false,
    val allRecents: Boolean = false,
    val automated: Boolean = false,
    val archived: Boolean = false,
)

/** A machine one of a project's copies is on, as its row names it. */
data class ProjectMachineMark(val id: String, val name: String, val online: Boolean, val statusLabel: String, val color: MachineColor?)

/** The machines a project's copies are on, each once, in the row's order. */
fun AppState.machinesOf(project: ProjectSummary, now: Instant = Instant.now()): List<ProjectMachineMark> {
    val copies = if (project.members.isEmpty()) listOf(Triple(project.ref.environmentId, project.machineLabel, project.machineOnline))
    else project.members.map { Triple(it.ref.environmentId, it.machineLabel, it.machineOnline) }
    val seen = mutableSetOf<String>()
    return copies.mapNotNull { (id, label, online) ->
        if (!seen.add(id)) return@mapNotNull null
        val machine = machine(id)
        if (machine != null) ProjectMachineMark(id, machine.displayName, machine.status.isOnline, machine.statusLabel(now), machine.color ?: machineColors[id])
        else ProjectMachineMark(id, label, online, if (online) "Online" else "Offline", machineColors[id])
    }
}

/**
 * Every section of the drawer, as the iPhone's `DrawerView` lays it out, so the app only draws
 * it: Persi's rows, projects with their folds, dated recents and machines.
 */
data class DrawerSections(
    val persi: Persi,
    val projects: List<ProjectRow>,
    /** "Show all 9" / "Show less"; null when every project fits. */
    val projectsFold: Fold?,
    /** "Automated (3)" / "Hide automated"; null when there are none. */
    val automatedFold: Fold?,
    val automated: List<ProjectRow>,
    val archivedFold: Fold?,
    val archived: List<ProjectRow>,
    /** Only the rows shown, with their day labels. */
    val recents: List<RecentChatGroups.Group>,
    /** "Updating" while a machine's lists catch up. */
    val recentsDetail: String?,
    /** "Show all 12 chats" / "Show fewer chats"; null when every chat fits. */
    val recentsFold: Fold?,
    val machines: List<MachineSummary>,
    /** "No projects on <machine>" when the wide list's machine chip leaves no project. */
    val noProjectsOn: String? = null,
) {
    val showsProjects: Boolean get() = projects.isNotEmpty() || automatedFold != null || archivedFold != null

    data class Fold(val title: String, val open: Boolean)

    /** A project row: [subtitle] names its machines, or one machine when its name is shared. */
    data class ProjectRow(val project: ProjectSummary, val subtitle: String?, val machines: List<ProjectMachineMark>) {
        /** The machines offline, then the row's own status, for accessibility. */
        val offlineNames: List<String> get() = machines.filter { !it.online }.map { "${it.name} offline" }
    }

    sealed interface Persi {
        /** Persi is turned off: nothing shows, set-up offer included. */
        data object Hidden : Persi

        /** One row for the Persi machines linked, then one per assistant that is not linked. */
        data class Rows(val rows: List<PersiRow>) : Persi

        /** Every machine answered and none has Persi. */
        data object SetUp : Persi

        /** An offline machine may hold Persi: wait for it. */
        data object Waiting : Persi

        /** Nothing to show yet (still loading). */
        data object Empty : Persi
    }

    /** [talks] is the Persi voice talks to: the Talk button sits beside it. */
    data class PersiRow(val seat: ProjectSummary, val title: String, val subtitle: String?, val offlineLines: List<String>, val talks: Boolean)

    companion object {
        const val COLLAPSED_PROJECT_COUNT = 6
        const val RECENT_COUNT = 8
        const val SET_UP_TITLE = "Set up Persi"
        const val SET_UP_SUBTITLE = "Your personal assistant"
        const val WAITING_LINE = "Persi appears when your machines reconnect"

        /**
         * The drawer for [state]. [selected] tells whether a chat is the one on screen, so the
         * folded section holding it opens by itself.
         */
        fun of(
            state: AppState,
            folds: DrawerFolds = DrawerFolds(),
            selected: (ChatTarget) -> Boolean = { false },
            now: Instant = Instant.now(),
            zone: ZoneId = ZoneId.systemDefault(),
            /** The wide list's machine chip ([SidebarMachineFilter.active]); null lists every machine. */
            machine: String? = null,
        ): DrawerSections {
            // A machine chip keeps the projects with a copy on that machine and the chats there.
            val projects = state.projectsOn(machine, state.pinnedProjects + state.otherProjects)
            val automated = state.projectsOn(machine, state.automatedProjects)
            val archived = state.projectsOn(machine, state.archivedProjects)
            val recentThreads = if (machine == null) state.recentThreads else state.recentThreads.filter { it.ref.environmentId == machine }
            val shared = sharedTitles(projects + automated + archived)
            fun row(project: ProjectSummary): ProjectRow {
                // With more than one machine, every row says which ones it is on; otherwise the
                // name only tells apart projects with the same name.
                val machines = if (state.machines.size > 1) state.machinesOf(project, now) else emptyList()
                val subtitle = if (machines.isEmpty()) project.machineLabel.takeIf { project.title.lowercase() in shared }
                else machines.joinToString(" · ") { it.name }
                return ProjectRow(project, subtitle, machines)
            }
            val visible = if (folds.allProjects) projects else projects.take(COLLAPSED_PROJECT_COUNT)
            val projectsFold = if (projects.size > COLLAPSED_PROJECT_COUNT) Fold(if (folds.allProjects) "Show less" else "Show all ${projects.size}", folds.allProjects) else null
            // Checks and agents make these for themselves; they stay folded until asked for.
            val automatedOpen = folds.automated || automated.any { selected(ChatTarget.Project(it.ref)) }
            val archivedOpen = folds.archived || archived.any { selected(ChatTarget.Project(it.ref)) }

            val grouped = RecentChatGroups.of(recentThreads, now, zone)
            val ordered = grouped.groups.flatMap { it.threads }
            val shownRecents = (if (folds.allRecents) ordered else ordered.take(RECENT_COUNT)).map { it.ref }.toSet()
            val recents = grouped.groups.mapNotNull { group ->
                group.threads.filter { it.ref in shownRecents }.takeIf { it.isNotEmpty() }?.let { RecentChatGroups.Group(group.label, it) }
            }
            val recentsFold = if (recentThreads.size > RECENT_COUNT) {
                Fold(if (folds.allRecents) "Show fewer chats" else "Show all ${recentThreads.size} chats", folds.allRecents)
            } else {
                null
            }

            return DrawerSections(
                persi = persi(state),
                projects = visible.map(::row),
                projectsFold = projectsFold,
                automatedFold = if (automated.isEmpty()) null else Fold(if (automatedOpen) "Hide automated" else "Automated (${automated.size})", automatedOpen),
                automated = if (automatedOpen) automated.map(::row) else emptyList(),
                archivedFold = if (archived.isEmpty()) null else Fold(if (archivedOpen) "Hide archived" else "Archived (${archived.size})", archivedOpen),
                archived = if (archivedOpen) archived.map(::row) else emptyList(),
                recents = recents,
                recentsDetail = if (state.machines.any { it.isStale }) "Updating" else null,
                recentsFold = recentsFold,
                // The machines section belongs to the whole list, not to one machine's.
                machines = if (machine == null) state.machines else emptyList(),
                noProjectsOn = if (projects.isEmpty() && automated.isEmpty() && archived.isEmpty()) {
                    machine?.let(state::machine)?.let { noProjectsOn(it.displayName) }
                } else {
                    null
                },
            )
        }

        private fun persi(state: AppState): Persi {
            val aide = state.aide
            return when {
                !state.aideEnabled -> Persi.Hidden
                aide != null && !aide.archived -> Persi.Rows(
                    state.aideSeats.ifEmpty { listOf(aide) }.map { seat ->
                        PersiRow(seat, seat.aideRowTitle, seat.aideRowSubtitle, seat.aideOfflineLines, seat.ref == aide.ref)
                    },
                )
                state.allMachinesLoaded -> Persi.SetUp
                state.machines.isNotEmpty() && !state.isLoading && aide == null -> Persi.Waiting
                else -> Persi.Empty
            }
        }

        fun noProjectsOn(machine: String): String = "No projects on $machine"

        /** Titles more than one project shares, lowercased: those rows name their machine. */
        fun sharedTitles(projects: List<ProjectSummary>): Set<String> =
            projects.groupingBy { it.title.lowercase() }.eachCount().filter { it.value > 1 }.keys
    }
}

/**
 * Every paired machine is online and has answered, so a missing Persi really is missing. An
 * offline machine may hold Persi; until it is back, offering to set Persi up could create a
 * second one.
 */
val AppState.allMachinesLoaded: Boolean
    get() = !isLoading && allShellsLoaded && machines.isNotEmpty() && machines.all { it.status.isOnline }

/** The projects with a copy on [machine], or all of them for null (the iPhone's `projectsOn`). */
fun AppState.projectsOn(machine: String?, projects: List<ProjectSummary>): List<ProjectSummary> {
    if (machine == null) return projects
    return projects.filter { project -> project.ref.environmentId == machine || project.members.any { it.ref.environmentId == machine } }
}

/**
 * The wide list's machine chips, "All" then one per machine, as the iPhone's `SidebarView`: they
 * show with more than one machine, and a picked machine that is gone counts as "All", so the
 * list never narrows to nothing with no chip to undo it.
 */
object SidebarMachineFilter {
    const val ALL = "All"

    fun showsChips(state: AppState): Boolean = state.machines.size > 1

    fun active(selected: String?, state: AppState): String? {
        val machine = selected ?: return null
        if (state.machines.size <= 1 || state.machine(machine) == null) return null
        return machine
    }
}

/**
 * The lines above and below a project's or Persi's threads, as the iPhone's
 * `ProjectOverviewView`: the catching-up banner, a quiet line per offline seat of a linked
 * Persi, and "Persi is the same on each machine" under a linked Persi on several machines.
 */
data class OverviewLines(
    val title: String,
    /** Every seat of a linked Persi answers for itself: no coordinator banner for an assistant. */
    val showsCoordinatorBanner: Boolean,
    val catchingUp: String?,
    val offlineSeats: List<String>,
    val sameOnEachMachine: String?,
    /** The machines a pull to refresh asks to come back: the project's, and for a linked Persi each seat's. */
    val wakeMachines: Set<String>,
) {
    companion object {
        fun of(project: ProjectRef, state: AppState, machineCount: Int): OverviewLines {
            val summary = state.project(project)
            val assistant = summary?.kind == ProjectKind.Personal || state.isAideSeat(project)
            val machine = state.machine(project.environmentId)
            val catchingUp = machine?.takeIf { it.isStale }?.let {
                "Catching up with ${it.displayName}. ${if (assistant) "Topics" else "Threads"} may be a little behind for a moment."
            }
            val linked = summary?.isLinkedAide == true
            val wake = setOf(project.environmentId) + (if (linked) summary!!.members.map { it.ref.environmentId } else emptyList())
            return OverviewLines(
                title = if (assistant) "Topics" else "Threads",
                showsCoordinatorBanner = !assistant,
                catchingUp = catchingUp,
                offlineSeats = summary?.aideOfflineLines ?: emptyList(),
                sameOnEachMachine = if (linked && machineCount > 1) AideLink.SAME_ON_EACH_MACHINE else null,
                wakeMachines = wake,
            )
        }

        /** A project row's status for accessibility. A linked Persi's row names no machine, so it says which seats are away. */
        fun spoken(project: ProjectSummary): String {
            val parts = mutableListOf<String>()
            if (project.workingCount > 0) parts += "${project.workingCount} working"
            if (project.waitingCount > 0) parts += "${project.waitingCount} waiting"
            if (project.hasUnread) parts += "Unread"
            if (project.paused) parts += "Paused"
            if (project.showsMachineOffline) parts += "${project.machineLabel} offline"
            if (project.aideOfflineLines.isNotEmpty() && !project.showsMachineOffline) {
                parts += project.members.filter { it.showsMachineOffline }.map { "${it.machineLabel} offline" }
            }
            return parts.joinToString(", ")
        }
    }
}
