package com.specwithcode.sync

import com.specwithcode.wire.ProjectShell
import java.time.Instant

/**
 * One Persi for machines whose assistants are linked (1448). Persi is the same on each machine
 * where you turned it on; a chat stays on the machine it was started on. Seats are linked when
 * they share a `logicalProject.id` that lists more than one member. A seat with no link, or
 * alone in its list, keeps its own row, as every seat did before machines linked them. Pure, so
 * it is tested without sockets. Port of the iOS `AideLink`.
 */
object AideLink {
    /** One machine's assistant, as its project list holds it. */
    internal data class Seat(
        val project: ProjectShell,
        val summary: ProjectSummary,
        /** The seat's own chats. */
        val threads: List<ThreadSummary>,
        val lastSeenAt: Instant?,
        val canOperate: Boolean,
        /** On a machine whose projects the phone lists (see [ShellSummaries.listedMachines]). */
        val listed: Boolean,
    ) {
        fun lists(other: ProjectRef): Boolean =
            project.workspaceSettings?.logicalProject?.members?.any { it.environmentId == other.environmentId && it.projectId == other.projectId } == true

        val ref: ProjectRef get() = summary.ref
        val online: Boolean get() = summary.machineOnline

        /** Online, or still on its first attempt: its chats are listed. */
        val reached: Boolean get() = summary.machineOnline || summary.machineSettling

        /** Its machine's attempt has not ended, so nothing says it is offline yet. */
        val awaiting: Boolean get() = !summary.machineOnline && summary.machineAwaiting
        val routineOwner: Boolean get() = project.workspaceSettings?.coordinatorBinding?.routineOwner == true
    }

    internal data class Output(
        /** The Persi the phone lands on. */
        val aide: ProjectSummary? = null,
        /** The rows to list, [aide] first. */
        val rows: List<ProjectSummary> = emptyList(),
        /** What each seat of a listed row shows as its chats. */
        val threads: Map<ProjectRef, List<ThreadSummary>> = emptyMap(),
        /** The seat each link talks to, by link id, once its machine is online: what automatic keeps to (see [Choice.last]). */
        val talk: Map<String, ProjectRef> = emptyMap(),
    )

    /** Which seat of each linked Persi the phone talks to, by link id (1885). */
    data class Choice(
        /** The machine the person chose on this phone. */
        val picks: Map<String, ProjectRef> = emptyMap(),
        /**
         * The seat automatic used last. It keeps the seat while its machine is reachable, so
         * Persi never changes machines because another one answers.
         */
        val last: Map<String, ProjectRef> = emptyMap(),
    ) {
        /** [last] with each talk seat remembered, as the engine keeps it after a publish. */
        fun remembering(talk: Map<String, ProjectRef>): Choice = if (talk.isEmpty()) this else copy(last = last + talk)

        /** Sets or, with null, clears the machine chosen for [link]. */
        fun picking(seat: ProjectRef?, link: String): Choice = copy(picks = if (seat == null) picks - link else picks + (link to seat))
    }

    /** The link a seat belongs to, or null for a seat that is not linked. */
    internal fun linkId(project: ProjectShell): String? {
        val logical = project.workspaceSettings?.logicalProject ?: return null
        return if (logical.members.size > 1) logical.id else null
    }

    /**
     * [seats] are every machine's assistant, in the order machines are visited: listed machines
     * by environment id, then the others. [machines] are every machine the phone knows, to name
     * a linked seat whose machine has not sent its projects. [choice] is the seat chosen on this
     * phone and the one automatic used last.
     */
    internal fun rows(seats: List<Seat>, machines: List<ShellSummaries.Machine>, choice: Choice = Choice()): Output {
        val byId = LinkedHashMap<String, ShellSummaries.Machine>()
        for (machine in machines) byId.putIfAbsent(machine.environmentId, machine)
        val seated = seats.map { it.ref.environmentId }.toSet()
        val online = seats.filter { it.online }
        val departed = seats.mapNotNull { seat ->
            val id = linkId(seat.project) ?: return@mapNotNull null
            val peers = online.filter { it.ref != seat.ref && linkId(it.project) == id }
            // A lone snapshot can describe its link. Once peers are online, at least one must
            // still name this seat, even if it claims the routines.
            if (peers.isEmpty() || peers.any { it.lists(seat.ref) }) null else seat.ref
        }.toSet()
        val currentOnline = online.filter { it.ref !in departed }
        val links = mutableListOf<String>()
        val linked = HashMap<String, MutableList<Seat>>()
        val single = mutableListOf<Seat>()
        for (seat in seats) {
            val id = if (seat.ref in departed) null else linkId(seat.project) ?: staleLink(seat, currentOnline)
            if (id == null) {
                single += seat
                continue
            }
            if (linked[id] == null) links += id
            linked.getOrPut(id) { mutableListOf() } += seat
        }

        val threads = LinkedHashMap<ProjectRef, List<ThreadSummary>>()
        val talk = LinkedHashMap<String, ProjectRef>()
        val units = mutableListOf<Pair<ProjectSummary, Boolean>>()
        for (id in links) {
            val group = linked[id] ?: continue
            val (row, rowThreads) = row(group, id, byId, seated, choice)
            if (row.machineOnline) talk[id] = row.ref
            units += row to group.any { it.listed }
            for (seat in group) threads[seat.ref] = rowThreads
        }
        for (seat in single) {
            units += seat.summary to seat.listed
            threads[seat.ref] = seat.threads
        }

        // A linked Persi leads, then an active one beats an archived one, then a listed
        // machine's beats another's, then the lowest environment id wins (seats arrive in that
        // order), as the web's findPersonalAssistant.
        val listed = units.filter { it.second }.map { it.first }
        val others = units.filter { !it.second }.map { it.first }
        val aide = listed.firstOrNull { !it.archived } ?: others.firstOrNull { !it.archived } ?: listed.firstOrNull() ?: others.firstOrNull()
        // Each listed machine's live seat is offered. A machine the desktop does not list
        // (another person's, a bare worker) only shows its Persi when that is the chosen one.
        val rest = listed.filter { !it.archived && it.ref != aide?.ref }
        var rows = listOfNotNull(aide) + rest.filter { it.isLinkedAide } +
            rest.filter { !it.isLinkedAide }.sortedWith { a, b -> TextOrder.standard(a.machineLabel, b.machineLabel) }
        if (rows.any { it.isLinkedAide }) rows = rows.map { if (it.isLinkedAide) it else it.copy(aideNotJoined = true) }
        val shown = rows.flatMap { listOf(it.ref) + it.members.map { member -> member.ref } }.toSet()
        return Output(
            aide = rows.firstOrNull { it.ref == aide?.ref } ?: aide,
            rows = rows.filter { !it.archived },
            threads = threads.filterKeys { it in shown },
            talk = talk,
        )
    }

    /**
     * A seat the phone last saw before it joined: its machine is unreachable, its saved copy
     * says nothing of a link, and a linked seat that is online lists it. It belongs to that
     * link, not to a row of its own.
     */
    private fun staleLink(seat: Seat, seats: List<Seat>): String? {
        if (seat.reached) return null
        for (other in seats) if (other.lists(seat.ref)) linkId(other.project)?.let { return it }
        return null
    }

    /**
     * The seat the phone talks to. The machine chosen on this phone leads while it is reached,
     * and until its attempt has ended, so a reconnect slower than the connecting grace does not
     * move Persi (1989). Then the seat automatic used last, on the same terms and while it
     * accepts sends, so a machine that answers later never takes Persi from it. Otherwise a
     * fresh pick: a seat that accepts sends and is online or still on its first attempt, the
     * routine owner first, then environment order. Counting a connecting seat makes the first
     * pick the same whichever machine answers first. Read-only and offline rows stay browsable.
     */
    internal fun talkSeat(seats: List<Seat>, pick: ProjectRef? = null, last: ProjectRef? = null): Seat? {
        val ordered = seats.sortedWith(compareBy<Seat> { it.ref.environmentId }.thenBy { it.ref.projectId })
        if (pick != null) ordered.firstOrNull { it.ref == pick }?.takeIf { it.reached || it.awaiting }?.let { return it }
        if (last != null) ordered.firstOrNull { it.ref == last }?.takeIf { (it.reached || it.awaiting) && it.canOperate }?.let { return it }
        val online = ordered.filter { it.online }
        val ready = ordered.filter { it.reached && it.canOperate }
        val available = ready.ifEmpty { online }
        return available.firstOrNull { it.routineOwner } ?: available.firstOrNull() ?: ordered.firstOrNull { it.routineOwner } ?: ordered.firstOrNull()
    }

    /** One row for the seats of a link: the link's name, every seat as a member, the counts summed and the reached seats' chats in one list. */
    private fun row(
        group: List<Seat>,
        linkId: String,
        machines: Map<String, ShellSummaries.Machine>,
        seated: Set<String>,
        choice: Choice,
    ): Pair<ProjectSummary, List<ThreadSummary>> {
        // An archived seat leads only when every seat is archived.
        val live = group.filter { !it.summary.archived }
        val seats = live.ifEmpty { group }
        val talk = talkSeat(seats, choice.picks[linkId], choice.last[linkId]) ?: group[0]
        // An unreachable seat's saved chats stay out: its line says they are back with it.
        val reached = seats.filter { it.reached }
        val threads = ShellSummaries.sortThreads(reached.flatMap { it.threads })

        val members = (listOf(talk) + seats.filter { it.ref != talk.ref }.sortedBy { it.ref.environmentId }).map { seat ->
            ProjectMember(
                ref = seat.ref,
                machineLabel = seat.summary.machineLabel,
                machineOnline = seat.online,
                lastSeenAt = seat.lastSeenAt,
                isCoordinator = seat.ref == talk.ref,
                machineSettling = seat.summary.machineSettling,
                machineAwaiting = seat.awaiting,
                machineColor = seat.summary.machineColor,
            )
        }.toMutableList()
        // A seat the link names on a machine that has not sent its projects: it is listed as
        // away, so its machine can say why its chats are missing.
        val named = seated.toMutableSet()
        for (entry in seats.flatMap { it.project.workspaceSettings?.logicalProject?.members ?: emptyList() }) {
            val machine = machines[entry.environmentId] ?: continue
            if (machine.online || !named.add(entry.environmentId)) continue
            members += ProjectMember(
                ref = ProjectRef(entry.environmentId, entry.projectId),
                machineLabel = machine.displayName,
                machineOnline = false,
                lastSeenAt = machine.lastSeenAt,
                isUnreached = true,
                machineSettling = machine.isSettling,
                machineAwaiting = machine.isAwaiting,
            )
        }

        val others = mutableSetOf(talk.ref.environmentId)
        val row = talk.summary.copy(
            members = members,
            logicalProjectId = linkId,
            linkedMachineIds = (talk.project.workspaceSettings?.logicalProject?.members ?: emptyList()).map { it.environmentId }.filter { others.add(it) },
            archived = live.isEmpty(),
            workingCount = reached.sumOf { it.summary.workingCount },
            waitingCount = reached.sumOf { it.summary.waitingCount },
            hasUnread = reached.any { it.summary.hasUnread },
        )
        return row to threads
    }

    /** Shown where a linked Persi lists chats from more than one machine. */
    const val SAME_ON_EACH_MACHINE = "Persi is the same on each machine where you turned it on. Choose Continue on another machine to copy a chat into a new topic."

    /** Points the person to the personal copy action from ordinary project handoff. */
    const val CHAT_STAYS_ON_ITS_MACHINE = "Use Continue on another machine to start a new topic with this history. The original stays here."

    fun standInLine(chosen: String, answering: String): String =
        "${chosen.ifEmpty { "Your machine" }} is offline, Persi is answering from ${answering.ifEmpty { "another machine" }}"

    fun offlineLine(machine: String): String = "${machine.ifEmpty { "A machine" }} is offline: its chats appear when it is back"
}

/** Persi linked across machines: one row for all of its seats. */
val ProjectSummary.isLinkedAide: Boolean get() = kind == ProjectKind.Personal && logicalProjectId != null

/** The name of Persi's row. A linked Persi shows the link's name; an assistant that is not part of a listed link says which machine it is on. */
val ProjectSummary.aideRowTitle: String
    get() {
        if (isLinkedAide) return title
        return if (aideNotJoined && machineLabel.isNotEmpty()) "Persi on $machineLabel" else "Persi"
    }

/** The second line of Persi's row: nothing for a linked Persi, "not joined" beside one, and the machine's name when no machines are linked. */
val ProjectSummary.aideRowSubtitle: String?
    get() {
        if (isLinkedAide) return null
        if (aideNotJoined) return "not joined"
        return machineLabel.ifEmpty { null }
    }

/** One quiet line per linked seat whose machine is offline. */
val ProjectSummary.aideOfflineLines: List<String>
    get() {
        if (!isLinkedAide) return emptyList()
        val seen = mutableSetOf<String>()
        return members.filter { it.showsMachineOffline && seen.add(it.ref.environmentId) }.map { AideLink.offlineLine(it.machineLabel) }
    }

/**
 * The seat of this Persi a chat should be on, given the one it shows now: that seat while its
 * machine is still reachable, so an open chat never changes machines under someone typing, and
 * until the machine's attempt has ended, so nothing moves on a slow reconnect or in the
 * background; otherwise the seat the phone talks to. The move back to a chosen machine is
 * [aideReturnSeat].
 */
fun ProjectSummary.aideSeat(showing: ProjectRef?): ProjectRef {
    if (!isLinkedAide || showing == null || showing == ref) return ref
    val member = members.firstOrNull { it.ref == showing } ?: return ref
    // Its machine is gone, but the seat to move to is still being tried: wait for that, so the
    // chat moves once, to a machine that answers.
    val destinationPending = !machineOnline && machineAwaiting
    if (member.showsMachineOffline && !member.machineAwaiting && !destinationPending) return ref
    return showing
}

/**
 * The machine chosen on this phone, when the chat should go back to it: it is connected and the
 * chat shows another seat, which stood in for it while it was offline (1989). Null with no
 * choice, so automatic keeps the seat it shows.
 */
fun ProjectSummary.aideReturnSeat(showing: ProjectRef?, pick: ProjectRef?): ProjectRef? {
    if (!isLinkedAide || pick == null || showing == null || showing == pick || !contains(showing)) return null
    val member = members.firstOrNull { it.ref == pick } ?: return null
    return if (!member.isUnreached && member.machineOnline) pick else null
}

/** Said in the chat while another machine answers for the chosen one. */
fun ProjectSummary.aideStandInLine(showing: ProjectRef?, pick: ProjectRef?): String? {
    if (!isLinkedAide || pick == null || showing == null || showing == pick) return null
    val chosen = members.firstOrNull { it.ref == pick } ?: return null
    val answering = members.firstOrNull { it.ref == showing } ?: return null
    if (!chosen.showsMachineOffline || !answering.machineOnline) return null
    return AideLink.standInLine(chosen.machineLabel, answering.machineLabel)
}

/** Ordering of names as a person reads them. */
object TextOrder {
    /**
     * Case-insensitive, with runs of digits compared by value ("Mac 2" before "Mac 10"), close to
     * Foundation's `localizedStandardCompare` that the iPhone sorts machine names with.
     */
    fun standard(a: String, b: String): Int {
        var i = 0
        var j = 0
        while (i < a.length && j < b.length) {
            val x = a[i]
            val y = b[j]
            if (x.isDigit() && y.isDigit()) {
                var ei = i
                while (ei < a.length && a[ei].isDigit()) ei++
                var ej = j
                while (ej < b.length && b[ej].isDigit()) ej++
                val left = a.substring(i, ei).trimStart('0')
                val right = b.substring(j, ej).trimStart('0')
                if (left.length != right.length) return left.length - right.length
                val digits = left.compareTo(right)
                if (digits != 0) return digits
                i = ei
                j = ej
                continue
            }
            val order = x.lowercaseChar().compareTo(y.lowercaseChar())
            if (order != 0) return order
            i++
            j++
        }
        val rest = (a.length - i) - (b.length - j)
        return if (rest != 0) rest else a.compareTo(b)
    }
}

/** The two tones of the Persi mark. */
enum class PersiMarkTone { Lavender, Gold }

/**
 * A personal assistant's bell and sparkles icons draw as the Persi mark, as on the web and the
 * iPhone (`PersiMark.tone(forAssistantIcon:)`); any other icon it chose, and every project's
 * icon, is its own. Null when the row draws its own icon.
 */
val ProjectSummary.persiMarkTone: PersiMarkTone?
    get() = icon.persiMarkTone(personal = kind == ProjectKind.Personal)

/**
 * The mark an icon draws as for a personal assistant ([personal]) or a project, as the iPhone's
 * `ProjectIcon.avatarIcon(personal:)`: used where only the icon is at hand, such as the icon
 * button in project settings and the icon picker.
 */
fun ProjectIcon.persiMarkTone(personal: Boolean): PersiMarkTone? {
    if (!personal) return null
    val symbol = this as? ProjectIcon.Symbol ?: return null
    return when (symbol.name.lowercase()) {
        "concierge-bell" -> PersiMarkTone.Lavender
        "sparkles" -> PersiMarkTone.Gold
        else -> null
    }
}
