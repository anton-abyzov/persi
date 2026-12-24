package com.specwithcode.sync

import com.specwithcode.wire.CoordinatorBinding
import com.specwithcode.wire.CoordinatorBindingState
import com.specwithcode.wire.LogicalProject
import com.specwithcode.wire.LogicalProjectMember
import com.specwithcode.wire.ShellSnapshot
import com.specwithcode.wire.WorkspaceKind
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Landing, restore and a linked Persi's seat, as the iPhone's PersiSeatReturnTests,
 * LastOpenedTests and CoordinatorPickTests pin them. Bravo runs the routines; Zulu, last in
 * environment order, never sleeps.
 */
class PersiRoutingTest {
    private val link = "persi-link"
    private val alpha = ProjectRef("env-a", "persi")
    private val bravo = ProjectRef("env-b", "persi")
    private val charlie = ProjectRef("env-c", "persi")
    private val zulu = ProjectRef("env-z", "persi")
    private val labels = mapOf(alpha to "Alpha", bravo to "Bravo", charlie to "Charlie", zulu to "Zulu")

    /** The phone's navigation state as the app keeps it, settled the way the app does after each publish. */
    private inner class Phone {
        var choice = AideLink.Choice()
        var state = AppState(isLoading = false)
        var root: ChatTarget? = null
        var chosen: ProjectRef? = null
        var toast: String? = null
        val drafts = mutableMapOf<ChatTarget, String>()
        var sendsInFlight = 0
        var photoBatches = 0

        fun holds(seat: ProjectRef) = PersiRouting.SeatHold(
            draft = drafts[ChatTarget.Aide(seat)],
            sendsInFlight = if (seat == bravo) sendsInFlight else 0,
            photoBatches = if (seat == bravo) photoBatches else 0,
        ).holds

        fun publish(seats: List<ProjectRef>, offline: Set<ProjectRef> = emptySet(), awaiting: Set<ProjectRef> = emptySet()): ProjectSummary {
            val machines = seats.map { ref ->
                val base = TestData.project(id = ref.projectId, title = "Assistant", root = "/assistant")
                val project = base.copy(workspaceSettings = base.workspaceSettings!!.copy(
                    kind = WorkspaceKind.Personal,
                    logicalProject = LogicalProject(link, "Persi", "c", seats.map { LogicalProjectMember(it.environmentId, it.projectId, "project-coordinator:${it.projectId}") }),
                    coordinatorBinding = CoordinatorBinding(1, CoordinatorBindingState.Active, routineOwner = if (ref == bravo) true else null),
                ))
                ShellSummaries.Machine(ref.environmentId, labels.getValue(ref), ref !in offline && ref !in awaiting, ShellSnapshot(threads = emptyList(), projects = listOf(project)), awaiting = ref in awaiting)
            }
            val output = ShellSummaries.build(machines, aideChoice = choice)
            choice = choice.remembering(output.aideTalk)
            state = state.copy(aide = output.aide, aideSeats = output.aideSeats, projects = output.projects, aideSeatPicks = choice.picks)
            settle()
            return output.aide!!
        }

        fun landing() = PersiRouting.landing(root, null, state)

        fun settle() {
            val settled = PersiRouting.settleAideSeat(root, chosen, landing(), state, null, ::holds)
            root = settled.root
            chosen = settled.chosen
            settled.toast?.let { toast = it }
        }

        fun standIn(target: ChatTarget) = state.aideStandInLine(target)
    }

    /** Alpha is chosen from its row and its chat is open. */
    private fun chosen(seats: List<ProjectRef>): Phone {
        val phone = Phone()
        phone.publish(seats)
        phone.choice = phone.choice.picking(alpha, link)
        phone.publish(seats)
        phone.root = ChatTarget.Aide(alpha)
        return phone
    }

    @Test fun theChosenMachineSleepsAndWakes() = sleepAndWake(listOf(alpha, bravo, zulu), setOf(alpha), bravo)

    @Test fun everyOtherMachineSleepsToo() = sleepAndWake(listOf(alpha, bravo, charlie, zulu), setOf(alpha, bravo, charlie), zulu)

    private fun sleepAndWake(seats: List<ProjectRef>, asleep: Set<ProjectRef>, fallback: ProjectRef) {
        val phone = chosen(seats)
        // Alpha sleeps: another machine answers, the chat says so and the choice is kept.
        var row = phone.publish(seats, offline = asleep)
        assertEquals(fallback, row.ref)
        assertEquals(ChatTarget.Aide(fallback), phone.root)
        assertEquals(alpha, phone.choice.picks[link])
        assertEquals("Alpha is offline, Persi is answering from ${labels[fallback]}", phone.standIn(ChatTarget.Aide(fallback)))

        // Alpha wakes in the same run: the open chat returns, and says so once.
        row = phone.publish(seats, offline = asleep - alpha)
        assertEquals(alpha, row.ref)
        assertEquals(ChatTarget.Aide(alpha), phone.root)
        assertEquals(ChatTarget.Aide(alpha), phone.landing())
        assertNull(phone.standIn(ChatTarget.Aide(alpha)))
        assertEquals("Persi is back on Alpha", phone.toast)

        phone.publish(seats)
        assertEquals(ChatTarget.Aide(alpha), phone.root)
        // A relaunch whose saved chat is the stand-in still opens on the choice.
        assertEquals(ChatTarget.Aide(alpha), PersiRouting.onTalkSeat(ChatTarget.Aide(fallback), phone.state))
    }

    @Test fun aDraftOrASendOnTheStandInHoldsTheReturn() {
        val seats = listOf(alpha, bravo, zulu)
        val phone = chosen(seats)
        phone.publish(seats, offline = setOf(alpha))
        phone.drafts[ChatTarget.Aide(bravo)] = "Remind me to"
        phone.publish(seats)
        assertEquals(ChatTarget.Aide(bravo), phone.root)
        assertTrue(PersiRouting.aideReturnIsHeld(phone.root, phone.chosen, phone.state, phone::holds))
        // Sent: the composer is empty but the message is on its way out.
        phone.drafts[ChatTarget.Aide(bravo)] = ""
        phone.sendsInFlight = 1
        phone.settle()
        assertEquals(ChatTarget.Aide(bravo), phone.root)
        phone.sendsInFlight = 0
        assertFalse(PersiRouting.aideReturnIsHeld(phone.root, phone.chosen, phone.state, phone::holds))
        phone.settle()
        assertEquals(ChatTarget.Aide(alpha), phone.root)
    }

    @Test fun picturesBeingReadHoldTheReturn() {
        val seats = listOf(alpha, bravo, zulu)
        val phone = chosen(seats)
        phone.publish(seats, offline = setOf(alpha))
        // Photos still being prepared on the stand-in: no draft, no attachment yet.
        phone.photoBatches = 1
        phone.publish(seats)
        assertEquals(ChatTarget.Aide(bravo), phone.root)
        assertTrue(PersiRouting.aideReturnIsHeld(phone.root, phone.chosen, phone.state, phone::holds))
        phone.toast = null
        phone.photoBatches = 0
        phone.settle()
        assertEquals(ChatTarget.Aide(alpha), phone.root)
        assertEquals(PersiRouting.backOnToast("Alpha"), phone.toast)
    }

    @Test fun aDeadStandInWaitsForTheChoicesAttempt() {
        val seats = listOf(alpha, bravo, zulu)
        val phone = chosen(seats)
        phone.publish(seats, offline = setOf(alpha))
        assertEquals(ChatTarget.Aide(bravo), phone.root)
        phone.publish(seats, offline = setOf(bravo), awaiting = setOf(alpha))
        assertEquals(ChatTarget.Aide(bravo), phone.landing())
        phone.publish(seats, offline = setOf(alpha, bravo))
        assertEquals(ChatTarget.Aide(zulu), phone.landing())
    }

    @Test fun aSeatBesideAThreadIsPinnedUntilTheThreadCloses() {
        val seats = listOf(alpha, bravo, zulu)
        val phone = chosen(seats)
        val pinned = PersiRouting.pinAideSeatBesideThread(null, ChatTarget.Aide(alpha), threadOpen = true, phone.state, null)
        assertEquals(alpha, pinned)
        assertEquals(alpha, PersiRouting.pinAideSeatBesideThread(pinned, ChatTarget.Aide(alpha), threadOpen = true, phone.state, null))
        assertNull(PersiRouting.pinAideSeatBesideThread(pinned, null, threadOpen = false, phone.state, null))
        // While a restore waits nothing is pinned or dropped.
        assertEquals(alpha, PersiRouting.pinAideSeatBesideThread(alpha, null, false, phone.state, LastOpened(ChatTarget.Aide(alpha))))
    }

    // Landing and restore

    private val solo = ProjectRef("env-solo", "separate")
    private val groupRef = ProjectRef("env-a", "app")

    private fun projects(place: String = "repo\n"): List<ProjectSummary> {
        val linked = ProjectSummary(
            ref = groupRef, title = "App", machineLabel = "Alpha", machineOnline = true, logicalProjectId = "group",
            members = listOf(ProjectMember(groupRef, "Alpha", true, isCoordinator = true), ProjectMember(ProjectRef("env-b", "app"), "Bravo", true)),
            repositoryPlaces = mapOf(groupRef to "repo\n"),
        )
        val separate = ProjectSummary(ref = solo, title = "App", machineLabel = "Solo", machineOnline = true, repositoryPlaces = mapOf(solo to place))
        return listOf(separate, linked)
    }

    @Test fun onlyAnAutomaticStartPrefersTheMatchingLink() {
        val list = projects()
        assertEquals(ChatTarget.Project(groupRef), PersiRouting.defaultLanding(null, list))
        assertEquals(listOf(groupRef), list[0].linkedAlternatives(solo, list).map { it.ref })
        // A restored checkout keeps its own destination.
        val state = AppState(isLoading = false, projects = list, machines = listOf(MachineSummary("env-solo", "Solo", MachineStatus.Connected)))
        val step = PersiRouting.restoreStep(LastOpened(ChatTarget.Project(solo)), null, state, false) { null }
        assertEquals(PersiRouting.RestoreStep.Done(open = ChatTarget.Project(solo)), step)
        // Another folder of the repository is another place.
        assertEquals(ChatTarget.Project(solo), PersiRouting.defaultLanding(null, projects("repo\napps/other")))
    }

    @Test fun aRestoreWaitsForItsRootAndForgetsOneThatIsGone() {
        val list = projects()
        val machines = listOf(MachineSummary("env-solo", "Solo", MachineStatus.Connected))
        val loading = AppState(isLoading = true, machines = machines)
        val saved = LastOpened(ChatTarget.Project(solo), ThreadRef("env-solo", "t1"))
        // Not in yet: the screen shows loading, not the default landing.
        assertEquals(PersiRouting.RestoreStep.Wait, PersiRouting.restoreStep(saved, null, loading, false) { null })
        assertNull(PersiRouting.landing(null, saved, loading))
        // The drawer opened meanwhile: the person is choosing something else.
        assertEquals(PersiRouting.RestoreStep.Done(store = PersiRouting.StoreAction.Keep), PersiRouting.restoreStep(saved, null, loading, true) { null })
        // In, but the thread's machine has not said: wait for the thread, then open it by its ref.
        val loaded = loading.copy(projects = list)
        assertEquals(PersiRouting.RestoreStep.Wait, PersiRouting.restoreStep(saved, null, loaded, false) { null })
        assertEquals(PersiRouting.RestoreStep.Done(ChatTarget.Project(solo), saved.thread), PersiRouting.restoreStep(saved, null, loaded.copy(isLoading = false), false) { null })
        // A missing thread restores the project only.
        assertEquals(PersiRouting.RestoreStep.Done(ChatTarget.Project(solo)), PersiRouting.restoreStep(saved, null, loaded, false) { false })
        // A project that is gone is forgotten once loading ends.
        val gone = PersiRouting.restoreStep(LastOpened(ChatTarget.Project(ProjectRef("env-solo", "gone"))), null, loaded.copy(isLoading = false), false) { null }
        assertEquals(PersiRouting.RestoreStep.Done(store = PersiRouting.StoreAction.Forget), gone)
        // Kept for the next launch while its machine's list has not arrived.
        val unloaded = loaded.copy(isLoading = false, unloadedShells = setOf("env-solo"))
        assertEquals(PersiRouting.RestoreStep.Done(store = PersiRouting.StoreAction.Keep), PersiRouting.restoreStep(LastOpened(ChatTarget.Project(ProjectRef("env-solo", "gone"))), null, unloaded, false) { null })
    }

    @Test fun threadExistsWaitsForTheMachinesWholeList() {
        val machines = listOf(MachineSummary("env-solo", "Solo", MachineStatus.Connected))
        val ref = ThreadRef("env-solo", "child")
        val state = AppState(isLoading = false, machines = machines, unloadedShells = setOf("env-solo"))
        assertNull(PersiRouting.threadExists(ref, state, null))
        assertEquals(false, PersiRouting.threadExists(ref, state.copy(unloadedShells = emptySet()), null))
        val listed = listOf(ThreadLinkResolver.Machine("env-solo", listOf(ThreadLinkResolver.Thread("child", "Child", false))))
        assertEquals(true, PersiRouting.threadExists(ref, state, listed))
        assertEquals(false, PersiRouting.threadExists(ThreadRef("env-gone", "x"), state, listed))
        assertNull(PersiRouting.threadExists(ThreadRef("env-gone", "x"), state.copy(isLoading = true), listed))
    }

    @Test fun aThreadOverTheDefaultLandingIsSavedOverIt() {
        val thread = ThreadRef("env-solo", "t1")
        val state = AppState(isLoading = false, projects = projects())
        assertEquals(LastOpened(ChatTarget.Project(groupRef), thread), PersiRouting.lastOpenedToSave(null, thread, state))
        assertNull(PersiRouting.lastOpenedToSave(null, null, state))
        assertEquals(LastOpened(ChatTarget.Thread(thread)), PersiRouting.lastOpenedToSave(null, thread, AppState()))
        assertEquals(LastOpened(ChatTarget.Project(solo), thread), PersiRouting.lastOpenedToSave(ChatTarget.Project(solo), thread, state))
    }

    @Test fun storesRoundTripThroughThePhonesPreferences() {
        val preferences = MemoryPhonePreferences()
        val lastOpened = LastOpenedStore(preferences)
        val saved = LastOpened(ChatTarget.Aide(alpha), ThreadRef("env-a", "t1"))
        lastOpened.save(saved)
        assertEquals(saved, LastOpenedStore(preferences).load())
        lastOpened.save(LastOpened(ChatTarget.Thread(ThreadRef("env-b", "t2"))))
        assertEquals(LastOpened(ChatTarget.Thread(ThreadRef("env-b", "t2"))), LastOpenedStore(preferences).load())
        lastOpened.save(null)
        assertNull(LastOpenedStore(preferences).load())

        // A project's default follows the project whichever copy leads its row, and a copy
        // that left the project falls back to automatic.
        val picks = CoordinatorPickStore(preferences)
        val row = projects()[1]
        val other = row.members[1].ref
        picks.save(other, row)
        assertEquals(other, CoordinatorPickStore(preferences).pick(row))
        val led = row.copy(ref = other, members = row.members.reversed())
        assertEquals(other, picks.pick(led))
        assertNull(picks.pick(row.copy(members = row.members.take(1))))
        picks.clear(row)
        assertNull(CoordinatorPickStore(preferences).pick(row))
    }

    // The switcher

    @Test fun theSwitcherOffersMachinesTheDefaultAndALinkedAlternative() {
        val list = projects()
        val linked = list[1].copy(linkedMachineIds = listOf("env-a", "env-b", "env-c"))
        val content = CoordinatorSwitcher.content(linked, groupRef, list, preferred = null, machineName = { if (it == "env-c") "Charlie" else null })
        assertFalse(content.persi)
        assertEquals(listOf(CoordinatorSwitcher.Action.None, CoordinatorSwitcher.Action.View(ProjectRef("env-b", "app"))), content.members.map { it.action })
        assertEquals(listOf(CoordinatorSwitcher.Missing("env-c", "Charlie", true)), content.missing)
        assertEquals("Automatic · Alpha", content.default?.value)
        // From the separate checkout, the linked project is offered and nothing else.
        val fromSolo = CoordinatorSwitcher.content(list[0], solo, list, preferred = null)
        assertFalse(fromSolo.showsMembers)
        assertEquals(listOf("Open App on Alpha"), fromSolo.linked.map { it.title })
    }

    @Test fun aLinkedPersiTapChoosesEvenTheMachineShown() {
        assertFalse(CoordinatorSwitcher.tapOpens(alpha, alpha, persi = false, preferred = null))
        assertTrue(CoordinatorSwitcher.tapOpens(alpha, alpha, persi = true, preferred = null))
        assertFalse(CoordinatorSwitcher.tapOpens(alpha, alpha, persi = true, preferred = alpha))
        assertTrue(CoordinatorSwitcher.tapOpens(bravo, alpha, persi = true, preferred = alpha))
        // A machine not reached yet opens its connection instead.
        val member = ProjectMember(bravo, "Bravo", false, isUnreached = true)
        val row = ProjectSummary(ref = alpha, title = "Persi", kind = ProjectKind.Personal, machineLabel = "Alpha", machineOnline = true, logicalProjectId = link,
            members = listOf(ProjectMember(alpha, "Alpha", true, isCoordinator = true), member))
        val content = CoordinatorSwitcher.content(row, alpha, emptyList(), preferred = null)
        assertTrue(content.persi)
        assertEquals(CoordinatorSwitcher.Action.Connection("env-b"), content.members.first { it.member.ref == bravo }.action)
        assertEquals(listOf(true, false), content.default?.choices?.map { it.enabled })
    }
}
