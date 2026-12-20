package com.specwithcode.sync

// The desktop's canonical thread states and the groups a project's thread list shows them in
// (`CANONICAL_THREAD_STATES` and `CANONICAL_THREAD_GROUPS` in
// packages/client-runtime/src/state/threadStatusEngine.ts). The group order, headings and
// state-to-group map are written down once for the phones in
// packages/shared/src/threadStatusGroups.json; ThreadStatusCasesTest fails when
// [ThreadStatusGroups] differs from it.

/** What a thread is doing, in the desktop's words. [raw] is the desktop's state name. */
enum class CanonicalState(val raw: String, val label: String) {
    NeedsYou("needs_you", "Needs you"),
    Working("working", "Working"),
    Waiting("waiting", "Waiting"),
    Failed("failed", "Failed"),
    Stopped("stopped", "Stopped"),
    Planned("planned", "Planned"),
    Paused("paused", "Paused"),
    Unknown("unknown", "Unknown"),
    Finished("finished", "Finished"),
    Resolved("resolved", "Resolved"),
    ;

    /** The group the thread list shows this state under. */
    val group: CanonicalGroup get() = ThreadStatusGroups.groupOf(this)

    companion object {
        fun fromRaw(raw: String): CanonicalState? = entries.firstOrNull { it.raw == raw }
    }
}

/**
 * A section of a project's thread list. [raw] is the desktop's group name. The declaration order
 * means nothing: lists follow [ThreadStatusGroups.ordered].
 */
enum class CanonicalGroup(val raw: String) {
    NeedsYou("Needs you"),
    Working("Working"),
    Waiting("Waiting"),
    Failed("Failed"),
    Stopped("Stopped"),
    Planned("Planned"),
    Unknown("Unknown"),
    Finished("Finished"),
    Resolved("Resolved"),
    ;

    /** The words above the group in a list. */
    val heading: String get() = ThreadStatusGroups.headingOf(this)

    companion object {
        fun fromRaw(raw: String): CanonicalGroup? = entries.firstOrNull { it.raw == raw }
    }
}

/**
 * The one place the phone keeps the group order, headings, state map, default fold and failed
 * fold age. Every view iterates [ordered]; nothing else may assume where a group sits.
 */
object ThreadStatusGroups {
    data class Spec(val group: CanonicalGroup, val heading: String, val states: List<CanonicalState>)

    val ordered: List<Spec> = listOf(
        Spec(CanonicalGroup.NeedsYou, "Needs you", listOf(CanonicalState.NeedsYou)),
        Spec(CanonicalGroup.Failed, "Failed", listOf(CanonicalState.Failed)),
        Spec(CanonicalGroup.Working, "Working", listOf(CanonicalState.Working)),
        Spec(CanonicalGroup.Waiting, "Waiting", listOf(CanonicalState.Waiting)),
        Spec(CanonicalGroup.Stopped, "Stopped", listOf(CanonicalState.Stopped)),
        Spec(CanonicalGroup.Planned, "Planned & paused", listOf(CanonicalState.Planned, CanonicalState.Paused)),
        Spec(CanonicalGroup.Unknown, "Unknown & offline", listOf(CanonicalState.Unknown)),
        Spec(CanonicalGroup.Finished, "Finished, not resolved", listOf(CanonicalState.Finished)),
        Spec(CanonicalGroup.Resolved, "Resolved", listOf(CanonicalState.Resolved)),
    )

    /** Groups that start folded behind their heading. */
    val foldedByDefault: Set<CanonicalGroup> = setOf(CanonicalGroup.Resolved)

    /** A failure older than this many days sits behind the Failed group's "N older" line. */
    const val FAILED_FOLD_AFTER_DAYS: Long = 7

    private val byState: Map<CanonicalState, Spec> = ordered.flatMap { spec -> spec.states.map { it to spec } }.toMap()
    private val byGroup: Map<CanonicalGroup, Spec> = ordered.associateBy { it.group }

    fun groupOf(state: CanonicalState): CanonicalGroup = byState.getValue(state).group

    fun headingOf(group: CanonicalGroup): String = byGroup.getValue(group).heading
}
