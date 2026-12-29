package com.specwithcode.android.ui.home

import com.specwithcode.sync.statusLabel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.CanonicalGroup
import com.specwithcode.sync.CanonicalState
import com.specwithcode.sync.MachineNickname
import com.specwithcode.sync.MeaningQuery
import com.specwithcode.sync.ProjectSummary
import com.specwithcode.sync.ThreadContentMatch
import com.specwithcode.sync.ThreadMeaningRank
import com.specwithcode.sync.matchesExactly
import com.specwithcode.sync.ProjectThreadSections
import com.specwithcode.sync.ThreadSection
import com.specwithcode.sync.ThreadStatusGroups
import com.specwithcode.sync.ThreadSummary
import java.time.Duration
import java.time.Instant

/**
 * A project's threads in the shared status groups ([ThreadStatusGroups.ordered]), empty groups
 * left out. A query keeps only matching threads.
 */
data class ThreadGroups(val sections: List<ThreadSection>) {
    val isEmpty: Boolean get() = sections.isEmpty()

    /** The threads in [group], in list order; empty when the group is hidden. */
    operator fun get(group: CanonicalGroup): List<ThreadSummary> = sections.firstOrNull { it.group == group }?.threads ?: emptyList()

    companion object {
        /** The same finder as the drawer: exact matches, then matches by meaning or by what a machine found in them. */
        fun of(threads: List<ThreadSummary>, query: String = "", content: List<ThreadContentMatch> = emptyList(), now: Instant = Instant.now()): ThreadGroups {
            val needle = query.trim()
            val meant = if (needle.isEmpty()) emptySet() else ThreadMeaningRank.rank(threads, MeaningQuery(needle, now), content).map { it.ref }.toSet()
            return ThreadGroups(ProjectThreadSections.of(threads) { needle.isEmpty() || it.matchesExactly(needle) || it.ref in meant })
        }
    }
}

/** One machine a project's threads can be narrowed to, with how it is doing ("Reconnecting", "Offline · checked 5m ago"). */
data class ProjectMachine(val id: String, val name: String, val online: Boolean, val statusLabel: String = if (online) "Online" else "Offline")

/** The machine a thread runs on: where it lives unless it runs elsewhere. */
val ThreadSummary.runsOnMachine: String get() = placement.runsOn ?: placement.owner

/** "Anton's M4" and "m4" name the same machine. */
fun sameMachine(a: String, b: String): Boolean = MachineNickname.shortName(a).equals(MachineNickname.shortName(b), ignoreCase = true)

fun ThreadSummary.runsOn(machine: String): Boolean = sameMachine(runsOnMachine, machine)

/** The machines a project's threads can be narrowed to, by name: the project's own, then any other one a thread runs on. */
fun AppState.threadMachines(project: ProjectSummary, threads: List<ThreadSummary>, now: java.time.Instant = java.time.Instant.now()): List<ProjectMachine> {
    val copies = if (project.members.isEmpty()) listOf(Triple(project.ref.environmentId, project.machineLabel, project.machineOnline))
    else project.members.map { Triple(it.ref.environmentId, it.machineLabel, it.machineOnline) }
    val list = mutableListOf<ProjectMachine>()
    for ((id, label, online) in copies.distinctBy { it.first }) {
        val known = machine(id)
        val name = known?.displayName ?: label
        if (list.none { sameMachine(it.id, name) }) list += machineChip(name, name, known, online, now)
    }
    for (thread in threads) {
        if (list.any { thread.runsOn(it.id) }) continue
        val name = thread.runsOnMachine
        val known = machines.firstOrNull { sameMachine(it.displayName, name) }
        list += machineChip(name, known?.displayName ?: name, known, thread.placement.runsOn == null && thread.machineOnline, now)
    }
    return list
}

/** A known machine says how it is doing; one this phone does not know reads online or offline. */
private fun machineChip(id: String, name: String, known: com.specwithcode.sync.MachineSummary?, online: Boolean, now: java.time.Instant): ProjectMachine =
    if (known != null) ProjectMachine(id, name, known.status.isOnline, known.statusLabel(now)) else ProjectMachine(id, name, online)

/** "28m" at a row's edge: how long it has worked, else how long since it last changed. Null while its machine is unreachable. */
fun ThreadSummary.age(now: Instant = Instant.now()): String? {
    if (isUnknown) return null
    val since = if (state == CanonicalState.Working) workStartedAt ?: updatedAt else updatedAt
    val seconds = Duration.between(since, now).seconds.coerceAtLeast(0)
    return when {
        seconds < 60 -> "now"
        seconds < 3600 -> "${seconds / 60}m"
        seconds < 86_400 -> "${seconds / 3600}h"
        seconds < 7 * 86_400 -> "${seconds / 86_400}d"
        else -> "${seconds / (7 * 86_400)}w"
    }
}

/** The line under a thread in the overview: where it runs when that tells threads apart, then its plan, failure or preview. */
fun ThreadSummary.overviewNote(showsMachine: Boolean): String? {
    val machine = if (showsMachine || placement.runsOn != null || isUnknown) placement.label else null
    val status = when {
        isUnknown -> null
        state == CanonicalState.Working -> planProgress?.let { "${it.completed}/${it.total} tasks" }
        state == CanonicalState.Failed -> "Failed" + (preview?.let { " · $it" } ?: "")
        else -> preview
    }
    return listOfNotNull(machine, status).filter { it.isNotEmpty() }.joinToString(" · ").ifEmpty { null }
}
