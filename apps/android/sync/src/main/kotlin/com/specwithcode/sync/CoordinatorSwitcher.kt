package com.specwithcode.sync

import java.time.Instant

/**
 * The rules behind the coordinator switcher, as the iPhone's `OrchestratorSwitcher`. A
 * project's view switch is temporary: only the default picker changes what the project row
 * opens. For a linked Persi a tap on a machine is the choice itself, kept on this phone. A
 * separate project never appears as one of its members; it is offered as a linked
 * alternative ([linkedAlternatives]).
 */
object CoordinatorSwitcher {
    const val PERSI_LEAD = "New chats start here"
    const val PERSI_DEFAULT_TITLE = "New chats start on"
    const val PERSI_HEADER = "Persi on"
    const val PERSI_FOOTER = "Persi is the same on each machine. Tap a machine to use it from this phone. If it is offline, Persi answers from another machine and returns to yours when it is back. Automatic keeps one machine while it is reachable and accepts messages."
    const val PROJECT_LEAD = "Coordinator"
    const val PROJECT_DEFAULT_TITLE = "Default on this phone"
    const val PROJECT_HEADER = "View coordinator"
    const val PROJECT_FOOTER = "Each machine has its own conversation. Switching keeps your threads and drafts in place."
    const val LINKED_HEADER = "Linked project in this repository"
    const val LINKED_FOOTER = "This is a separate project. Opening it keeps both histories intact."

    fun automaticLabel(project: ProjectSummary): String = "Automatic · ${project.machineLabel}"

    fun unpairedLabel(environmentId: String): String = "Unconnected machine · ${environmentId.take(6)}"

    fun openLinkedLabel(title: String, machine: String): String = "Open $title on $machine"

    /** What a row of the switcher does when tapped. */
    sealed interface Action {
        /** Show that machine's coordinator (for a linked Persi, also make it the choice). */
        data class View(val ref: ProjectRef) : Action

        /** The machine has not been reached: open its connection. */
        data class Connection(val environmentId: String) : Action

        /** The row already shown: nothing happens. */
        data object None : Action
    }

    /** Everything the switcher shows for a project, so the app only draws it. */
    data class Content(
        val persi: Boolean,
        val header: String,
        val footer: String,
        val members: List<Row>,
        /** Machines the link names that the phone has no copy from. */
        val missing: List<Missing>,
        /** Null when the machine choice has a single entry: no default to pick. */
        val default: Default?,
        val linked: List<Linked>,
    ) {
        /** Shown only with more than one machine, or a machine the link names that is missing. */
        val showsMembers: Boolean get() = members.size > 1 || missing.isNotEmpty()
    }

    data class Row(val member: ProjectMember, val title: String, val detail: String, val isCurrent: Boolean, val action: Action) {
        fun accessibilityLabel(persi: Boolean): String = if (persi) "Use Persi on $title, $detail" else "View $title, $detail"
    }

    /** [paired] is false when the phone does not know the machine: the row is disabled. */
    data class Missing(val environmentId: String, val title: String, val paired: Boolean)

    data class Default(val title: String, val value: String, val automatic: String, val automaticSelected: Boolean, val choices: List<DefaultChoice>)

    /** One machine in the default menu. A machine not reached yet cannot be the default. */
    data class DefaultChoice(val ref: ProjectRef, val title: String, val selected: Boolean, val enabled: Boolean)

    data class Linked(val project: ProjectSummary, val title: String, val machines: String)

    /**
     * The switcher for [project] while [current] is shown. [preferred] is the phone's default
     * (`PersiRouting.defaultCoordinator`), [approvalCode] a machine's pairing code while it waits
     * for approval, [machineName] the name a paired machine shows, and [defaultOf] the default
     * of a linked alternative.
     */
    fun content(
        project: ProjectSummary,
        current: ProjectRef,
        projects: List<ProjectSummary>,
        preferred: ProjectRef?,
        approvalCode: (String) -> String? = { null },
        machineName: (String) -> String? = { null },
        defaultOf: (ProjectSummary) -> ProjectRef? = { null },
        now: Instant = Instant.now(),
    ): Content {
        val persi = project.isLinkedAide
        val members = choices(project.members, current)
        val rows = members.map { member ->
            val title = title(member, members)
            val detail = detail(member, approvalCode(member.ref.environmentId), now, if (persi) PERSI_LEAD else PROJECT_LEAD)
            val action = when {
                member.isUnreached -> Action.Connection(member.ref.environmentId)
                tapOpens(member.ref, current, persi, preferred) -> Action.View(member.ref)
                else -> Action.None
            }
            Row(member, title, detail, member.ref == current, action)
        }
        val missing = missing(project).map { id ->
            val name = machineName(id)
            Missing(id, name ?: unpairedLabel(id), name != null)
        }
        val default = if (members.size > 1) {
            val automatic = automaticLabel(project)
            val saved = members.firstOrNull { it.ref == preferred }?.let { title(it, members) }
            Default(
                title = if (persi) PERSI_DEFAULT_TITLE else PROJECT_DEFAULT_TITLE,
                value = saved ?: automatic,
                automatic = automatic,
                automaticSelected = preferred == null,
                choices = members.map { DefaultChoice(it.ref, title(it, members), it.ref == preferred, !it.isUnreached) },
            )
        } else {
            null
        }
        val linked = project.linkedAlternatives(current, projects).map { other ->
            val destination = defaultOf(other) ?: other.ref
            val name = other.members.firstOrNull { it.ref == destination }?.machineLabel ?: other.machineLabel
            val machines = (if (other.members.isEmpty()) listOf(other.machineLabel) else other.members.map { it.machineLabel }).distinct()
            Linked(other, openLinkedLabel(other.title, name), machines.joinToString(" · "))
        }
        return Content(
            persi = persi,
            header = if (persi) PERSI_HEADER else PROJECT_HEADER,
            footer = if (persi) PERSI_FOOTER else PROJECT_FOOTER,
            members = rows,
            missing = missing,
            default = default,
            linked = linked,
        )
    }

    /** Machines the linked project names that sent no copy of it. */
    fun missing(project: ProjectSummary): List<String> =
        project.linkedMachineIds.filter { id -> project.members.none { it.ref.environmentId == id } }

    /**
     * Whether a tap on a machine's row does anything. The row already shown has nowhere to go,
     * except for a linked Persi whose shown machine is a stand-in or automatic's: the tap still
     * makes it the choice.
     */
    fun tapOpens(ref: ProjectRef, current: ProjectRef, persi: Boolean, preferred: ProjectRef?): Boolean =
        ref != current || (persi && preferred != ref)

    /**
     * One entry per folder on each machine: same-folder copies on one machine would otherwise
     * list that machine twice, while separate checkouts each stay openable. Each entry is the
     * viewed copy, else the coordinator copy, else a linked copy, else the lowest project id.
     */
    fun choices(members: List<ProjectMember>, current: ProjectRef): List<ProjectMember> {
        fun rank(member: ProjectMember): Int = when {
            member.ref == current -> 0
            member.isCoordinator -> 1
            member.isLinked -> 2
            else -> 3
        }
        val best = LinkedHashMap<String, ProjectMember>()
        for (member in members) {
            val place = "${member.ref.environmentId}\n${member.folder.orEmpty()}"
            val kept = best[place]
            if (kept != null && compareValuesBy(kept, member, { rank(it) }, { it.ref.projectId }) <= 0) continue
            best[place] = member
        }
        return best.values.sortedWith { a, b ->
            val order = TextOrder.standard(a.machineLabel, b.machineLabel)
            if (order != 0) order else compareValuesBy(a, b, { it.ref.environmentId }, { it.folder.orEmpty() }, { it.ref.projectId })
        }
    }

    /** The machine, and the folder's name when the machine holds several checkouts. */
    fun title(member: ProjectMember, among: List<ProjectMember>): String {
        val sameMachine = among.count { it.ref.environmentId == member.ref.environmentId }
        val folder = member.folder?.split('/')?.lastOrNull { it.isNotEmpty() }
        return if (sameMachine > 1 && folder != null) "${member.machineLabel} · $folder" else member.machineLabel
    }

    /**
     * "Coordinator", "Offline · last seen 2:05 PM", or "Online". [lead] names the member the row
     * leads with: the coordinator, or Persi's machine. A machine not reached yet says why.
     */
    fun detail(member: ProjectMember, approvalCode: String? = null, now: Instant = Instant.now(), lead: String = PROJECT_LEAD): String {
        if (member.isUnreached) {
            if (!approvalCode.isNullOrEmpty()) return "Waiting for approval · type $approvalCode on ${member.machineLabel}"
            return if (member.machineSettling) "Connecting" else "Not reached yet"
        }
        val parts = mutableListOf<String>()
        if (member.isCoordinator) parts += lead
        val seen = member.lastSeenAt
        when {
            member.machineOnline -> if (parts.isEmpty()) parts += "Online"
            member.machineSettling -> parts += "Connecting"
            seen != null -> parts += "Offline · last seen ${LinkedProjectResolver.seenTime(minute(seen), minute(now))}"
            else -> parts += "Offline"
        }
        return parts.joinToString(" · ")
    }

    private fun minute(instant: Instant): Instant = Instant.ofEpochSecond(Math.floorDiv(instant.epochSecond, 60L) * 60)
}

/**
 * The coordinator button beside the composer (machine | model) and the words of its sheet, as
 * the iPhone's `CoordinatorButton` and `CoordinatorSheet`.
 */
data class CoordinatorButtonLabel(val machine: String, val model: String) {
    val accessibilityLabel: String get() = "Coordinator on $machine, $model"

    companion object {
        const val HINT = "Choose a machine, model or model options"
        const val SHEET_TITLE = "Coordinator"
        const val READ_ONLY = "This connection is read-only."
        const val RECONNECT = "Reconnect to change the model."
        const val GONE_MODEL = "This model is no longer available. Choose another model to save."
        const val NO_MODELS = "No models are ready on this machine."
        const val CONFLICT = "This project changed while you were editing. Reload to see the latest settings."
        const val MORE_OPTIONS = "More model options"

        fun of(session: ChatState): CoordinatorButtonLabel = CoordinatorButtonLabel(
            machine = session.machineLabel.ifEmpty { "Machine" },
            model = session.coordinatorModel ?: if (session.machineOnline) "Automatic" else "Unknown",
        )

        fun sectionHeader(machine: String): String = "Model on $machine"

        /** Edits block switching machines until saved or cancelled. */
        fun footer(dirty: Boolean, editable: Boolean): String? = when {
            dirty -> "Save or cancel your edits before switching machines."
            editable -> "Changes apply to the next message on this machine."
            else -> null
        }
    }
}
