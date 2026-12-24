package com.specwithcode.sync

import com.specwithcode.wire.ProjectShell
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.WireDates
import com.specwithcode.wire.WireJson
import java.time.Instant

/**
 * One Persi on linked machines (1448): Studio and Laptop hold linked seats, Studio runs the
 * routines, and Desktop holds an assistant that never joined. Built through [ShellSummaries], so
 * sample data shows what the phone makes of real shells. `away` takes Laptop offline. Port of
 * the iOS `FixtureOnePercy`.
 */
object FixtureOnePercy {
    const val STUDIO = "env-studio"
    const val LAPTOP = "env-laptop"
    const val DESKTOP = "env-desktop"
    const val LINK = "percy-link"

    val studio = ProjectRef(STUDIO, "percy")
    val laptop = ProjectRef(LAPTOP, "percy")
    val desktop = ProjectRef(DESKTOP, "assistant")

    fun machines(away: Boolean): List<MachineSummary> = listOf(
        MachineSummary(STUDIO, "Studio", MachineStatus.Connected, "macOS · arm64", "1.1.0", "https://studio.local:3773", 28),
        MachineSummary(LAPTOP, "Laptop", if (away) MachineStatus.Offline else MachineStatus.Connected, "macOS · arm64", "1.1.0", "https://laptop.local:3773", 28),
        MachineSummary(DESKTOP, "Desktop", MachineStatus.Connected, "Windows · x64", "1.1.0", "https://desktop.local:3773", 28),
    )

    fun output(now: Instant, away: Boolean, includeAide: Boolean = true, choice: AideLink.Choice = AideLink.Choice()): ShellSummaries.Output {
        fun ago(minutes: Long) = now.minusSeconds(minutes * 60)
        val members = listOf(STUDIO to "percy", LAPTOP to "percy")
        return ShellSummaries.build(
            listOf(
                ShellSummaries.Machine(
                    STUDIO, "Studio", online = true,
                    snapshot = ShellSnapshot(
                        threads = listOf(
                            thread("t-week", "percy", "Plan the week", ago(12)),
                            thread("t-passport", "percy", "Renew the passport", ago(2 * 24 * 60)),
                            thread("t-hero", "website", "Tighten the hero copy", ago(45)),
                        ),
                        projects = listOf(assistant("percy", members, routineOwner = true), project("website", "Website", "/Users/sample/Projects/website")),
                    ),
                ),
                ShellSummaries.Machine(
                    LAPTOP, "Laptop", online = !away,
                    snapshot = ShellSnapshot(
                        threads = listOf(
                            thread("t-flights", "percy", "Book flights to Lisbon", ago(70), unread = true),
                            thread("t-gifts", "percy", "Gift ideas for the team", ago(5 * 60)),
                        ),
                        projects = listOf(assistant("percy", members, routineOwner = false)),
                    ),
                    lastSeenAt = if (away) ago(3 * 60) else null,
                ),
                ShellSummaries.Machine(
                    DESKTOP, "Desktop", online = true,
                    snapshot = ShellSnapshot(
                        threads = listOf(thread("t-notes", "assistant", "Sort the old notes", ago(26 * 60))),
                        projects = listOf(assistant("assistant", emptyList(), routineOwner = null)),
                    ),
                ),
            ),
            includeAide = includeAide,
            now = now,
            aideChoice = choice,
        )
    }

    val transcript: List<TranscriptRow.Kind> = listOf(
        TranscriptRow.Kind.User("Good morning. What needs me today?"),
        TranscriptRow.Kind.Assistant(
            "Good morning. Two things are open.\n\n" +
                "- *Book flights to Lisbon*, started on Laptop, has fares ready to compare.\n" +
                "- *Plan the week*, started on Studio, is waiting for your priorities.",
            streaming = false,
        ),
    )

    private fun assistant(id: String, members: List<Pair<String, String>>, routineOwner: Boolean?): ProjectShell {
        val shell = project(id, "Persi", "/Users/sample/.assistant", kind = "personal")
        if (members.isEmpty()) return shell
        val settings = shell.workspaceSettings ?: return shell
        return shell.copy(
            workspaceSettings = settings.copy(
                logicalProject = com.specwithcode.wire.LogicalProject(
                    LINK, "Persi", "coordinator:$LINK",
                    members.map { com.specwithcode.wire.LogicalProjectMember(it.first, it.second, "project-coordinator:${it.second}") },
                ),
                coordinatorBinding = com.specwithcode.wire.CoordinatorBinding(1, com.specwithcode.wire.CoordinatorBindingState.Active, routineOwner = routineOwner),
            ),
        )
    }

    private fun project(id: String, title: String, root: String, kind: String = "code"): ProjectShell = WireJson.decodeFromString(
        ProjectShell.serializer(),
        """
        {"id":"$id","title":"$title","workspaceRoot":"$root","defaultModelSelection":null,
         "workspaceSettings":{"kind":"$kind","environment":{"additionalFolders":[],"repositories":[]},"revision":1,
           "goal":"","instructions":"","coordinatorModelSelection":null,"coordinatorThreadId":"project-coordinator:$id",
           "paused":false,"archived":false,"autoResume":false},
         "scripts":[],"createdAt":"2026-11-01T00:00:00.000Z","updatedAt":"2026-11-01T00:00:00.000Z"}
        """.trimIndent(),
    )

    private fun thread(id: String, projectId: String, title: String, at: Instant, unread: Boolean = false): ThreadShell {
        val time = WireDates.format(at)
        val visited = WireDates.format(at.minusSeconds(60))
        val unreadFields = if (unread) "\"latestRunCompletedAt\":\"$time\",\"lastVisitedAt\":\"$visited\"," else ""
        return WireJson.decodeFromString(
            ThreadShell.serializer(),
            """
            {"createdBy":"user","creationSource":"mobile","id":"$id","projectId":"$projectId","title":"$title",
             "providerInstanceId":"claude","modelSelection":{"instanceId":"claude","model":"claude-opus-5-5"},
             "runtimeMode":"full-access","interactionMode":"default","branch":null,"worktreePath":null,
             "lineage":{"parentThreadId":null,"relationshipToParent":null,"rootThreadId":"$id"},
             "forkedFrom":null,"activeProviderThreadId":null,"latestRunId":null,"activeRunId":null,"status":"idle",
             "pendingRuntimeRequest":null,"latestVisibleMessage":null,"latestUserMessageAt":"$time",$unreadFields
             "hasActionableProposedPlan":false,"pendingBackgroundTasks":[],"providerInstanceHistory":[],
             "itemCount":0,"visibleItemCount":0,"createdAt":"2026-11-01T06:00:00.000Z","updatedAt":"$time",
             "archivedAt":null,"settledOverride":null,"settledAt":null,"deletedAt":null}
            """.trimIndent(),
        )
    }

    /** What continuing a sample chat would copy: sent messages and finished replies. */
    fun preview(route: PersonalContinuationRoute, rows: List<TranscriptRow>): Pair<PersonalContinuationPreview, List<TranscriptRow>> {
        val copied = rows.filter {
            val kind = it.kind
            (kind is TranscriptRow.Kind.User && kind.state == UserMessageState.Sent) || (kind is TranscriptRow.Kind.Assistant && !kind.streaming)
        }
        val attachments = copied.sumOf { (it.kind as? TranscriptRow.Kind.User)?.attachments?.size ?: 0 }
        val contents = copied.joinToString("\n") { it.kind.toString() }
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(contents.toByteArray()).joinToString("") { "%02x".format(it) }
        return PersonalContinuationPreview(route.plan(digest), copied.size, attachments, rows.size - copied.size) to copied
    }

    /** The new topic on the destination seat, listed under every seat of the linked row. */
    fun addTopic(next: ThreadRef, route: PersonalContinuationRoute, model: AppModel, now: Instant) {
        val project = model.project(route.destination) ?: throw SyncError.ProjectNotFound
        val machine = model.machine(route.destination.environmentId) ?: throw SyncError.ProjectNotFound
        val summary = ThreadSummary(
            ref = next, projectRef = route.destination, projectTitle = project.title,
            title = model.thread(route.thread)?.title ?: "Morning plans", state = CanonicalState.Stopped,
            updatedAt = now, machineLabel = machine.displayName, machineOnline = true,
        )
        model.update { state ->
            val lists = state.threadsByProject.toMutableMap()
            for (ref in (listOf(project.ref) + project.members.map { it.ref }).distinct()) lists[ref] = listOf(summary) + (lists[ref] ?: emptyList())
            state.copy(threadsByProject = lists)
        }
    }
}
