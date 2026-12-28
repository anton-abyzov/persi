package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.ui.chat.ChatBannerKind
import com.specwithcode.android.ui.chat.ChatConnection
import com.specwithcode.android.ui.chat.ChatRules
import com.specwithcode.android.ui.chat.ChatViewModel
import com.specwithcode.android.ui.chat.ConnectionAction
import com.specwithcode.android.ui.chat.CoordinatorDestination
import com.specwithcode.android.ui.chat.CoordinatorDestinations
import com.specwithcode.android.ui.chat.OfflineTranscript
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.CoordinatorPickStore
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureOnePercy
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.PersiRouting
import com.specwithcode.sync.ProjectMember
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.TranscriptRow
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A chat across linked machines: the coordinator sheet's choices (the iPhone's
 * CoordinatorPickTests), the connection notice and offline transcript, and the send that
 * holds Persi's seat.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkedChatTest {
    private val dispatcher = StandardTestDispatcher()
    private val store = ViewModelStore()
    private val verified = ProjectRef("env-studio-mac", "verified-skill")
    private val buildBox = ProjectRef("env-build-box", "verified-skill")

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() {
        store.clear()
        Dispatchers.resetMain()
    }

    private fun TestScope.fixture(scenario: FixtureScenario = FixtureScenario.Default): Pair<AppModel, FixtureEngine> {
        val engine = FixtureEngine(scenario, aideEnabled = true, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        return AppModel(engine) to engine
    }

    private fun resolve(destination: CoordinatorDestination, current: ProjectRef, state: AppState, picks: CoordinatorPickStore, seats: MutableList<Pair<ProjectRef?, String>> = mutableListOf()) =
        CoordinatorDestinations.resolve(destination, current, state, picks) { seat, link -> seats += seat to link }

    @Test fun makingAMachineTheDefaultBringsItBackAndSurvivesARelaunch() = runTest(dispatcher) {
        val (model, _) = fixture()
        advanceUntilIdle()
        val state = model.state.value
        val preferences = MemoryPhonePreferences()
        val picks = CoordinatorPickStore(preferences)
        val go = resolve(CoordinatorDestination.MakeDefault(buildBox), verified, state, picks)
        assertEquals(CoordinatorDestinations.Go.Open(ChatTarget.Project(buildBox)), go)
        val row = state.project(verified)!!
        assertEquals(buildBox, PersiRouting.defaultCoordinator(row, state, CoordinatorPickStore(preferences)))
        // The drawer row opens the picked copy.
        assertEquals(ChatTarget.Project(buildBox), PersiRouting.remembered(ChatTarget.Project(verified), state) { PersiRouting.defaultCoordinator(it, state, picks) })
    }

    @Test fun viewingAnotherCopyKeepsTheDefaultAndAutomaticClearsIt() = runTest(dispatcher) {
        val (model, _) = fixture()
        advanceUntilIdle()
        val state = model.state.value
        val picks = CoordinatorPickStore()
        resolve(CoordinatorDestination.MakeDefault(buildBox), verified, state, picks)
        val viewed = resolve(CoordinatorDestination.View(verified), buildBox, state, picks)
        assertEquals(CoordinatorDestinations.Go.Open(ChatTarget.Project(verified)), viewed)
        val row = state.project(verified)!!
        assertEquals(buildBox, picks.pick(row), "Viewing a copy does not change the default")
        // Picking the active coordinator again sticks.
        resolve(CoordinatorDestination.MakeDefault(verified), buildBox, state, picks)
        assertEquals(verified, picks.pick(row))
        resolve(CoordinatorDestination.Automatic, verified, state, picks)
        assertNull(picks.pick(row))
    }

    @Test fun aMachineNotReachedYetCannotBeTheDefault() = runTest(dispatcher) {
        val (model, _) = fixture()
        advanceUntilIdle()
        val loaded = model.state.value
        val row = loaded.project(verified)!!
        val unreached = row.copy(members = row.members.map { if (it.ref == buildBox) it.copy(isUnreached = true) else it })
        val state = loaded.copy(projects = loaded.projects.map { if (it.ref == row.ref) unreached else it })
        val picks = CoordinatorPickStore()
        assertNull(resolve(CoordinatorDestination.MakeDefault(buildBox), verified, state, picks))
        assertNull(picks.pick(unreached))
        assertEquals(CoordinatorDestinations.Go.Machine("env-build-box"), resolve(CoordinatorDestination.Connection("env-build-box"), verified, state, picks))
    }

    @Test fun tappingALinkedPersisMachineChoosesItAndAutomaticForgetsIt() = runTest(dispatcher) {
        val (model, engine) = fixture(FixtureScenario.OnePercy)
        advanceUntilIdle()
        val state = model.state.value
        val picks = CoordinatorPickStore()
        val seats = mutableListOf<Pair<ProjectRef?, String>>()
        val go = resolve(CoordinatorDestination.View(FixtureOnePercy.laptop), FixtureOnePercy.studio, state, picks, seats)
        assertEquals(CoordinatorDestinations.Go.Open(ChatTarget.Aide(FixtureOnePercy.laptop)), go)
        assertEquals(listOf<Pair<ProjectRef?, String>>(FixtureOnePercy.laptop to FixtureOnePercy.LINK), seats)
        engine.chooseAideSeat(FixtureOnePercy.laptop, FixtureOnePercy.LINK)
        advanceUntilIdle()
        assertEquals(FixtureOnePercy.laptop, model.state.value.aideSeatPicks[FixtureOnePercy.LINK])
        resolve(CoordinatorDestination.Automatic, FixtureOnePercy.laptop, model.state.value, picks, seats)
        assertEquals(null to FixtureOnePercy.LINK, seats.last())
        // A linked Persi keeps no project default.
        assertNull(picks.pick(state.project(FixtureOnePercy.studio)!!))
    }

    private fun chat(online: Boolean = false, rows: Int = 0, loaded: Boolean = rows > 0, blocked: String? = null, settling: Boolean = false, stale: Boolean = false) = ChatState(
        title = "Coordinator",
        subtitle = "",
        rows = (1..rows).map { TranscriptRow("r$it", TranscriptRow.Kind.Notice("$it")) },
        isLoaded = loaded,
        isStale = stale,
        machineLabel = "M4",
        machineOnline = online,
        sendBlockedReason = blocked,
        machineSettling = settling,
    )

    private val m4 = MachineSummary("env-m4", "M4", MachineStatus.Offline)
    private val thread = ChatTarget.Thread(ThreadRef("env-m4", "t-1"))
    private val coordinator = ChatTarget.Project(ProjectRef("env-m4", "app"))
    private val other = ProjectMember(ProjectRef("env-mini", "app"), "Mini", machineOnline = true)

    @Test fun aThreadOnAnOfflineMachineSaysWhatItShows() {
        assertEquals("M4 is offline.", ChatConnection.notice(thread, chat(loaded = true), m4, null, null)?.message)
        val saved = ChatConnection.notice(thread, chat(rows = 2), m4, null, null)!!
        assertEquals("M4 is offline. Showing saved messages.", saved.message)
        assertEquals(ConnectionAction.Reconnect, saved.action)
        assertEquals("Showing saved messages.", ChatConnection.notice(thread, chat(rows = 2, blocked = "M4 is offline"), m4, null, null)?.message)
        assertNull(ChatConnection.notice(thread, chat(rows = 2, settling = true), m4, null, null), "Nothing on the first attempt")
        assertEquals(
            "Showing saved messages. Live updates resume when M4 reconnects.",
            ChatConnection.notice(thread, chat(online = true, rows = 2, stale = true), m4.copy(status = MachineStatus.Connected), null, null)?.message,
        )
    }

    @Test fun anOfflineCoordinatorOffersAnotherMachinesCoordinator() {
        val notice = ChatConnection.notice(coordinator, chat(rows = 2), m4, other, null)!!
        assertEquals(ConnectionAction.ContinueOn(other), notice.action)
        assertEquals("Continue on Mini's coordinator", notice.action!!.title)
        assertEquals("env-m4", notice.coveredMachine, "The linked banner need not repeat it")
        assertTrue(notice.message.startsWith("M4 is not answering."))
        // A machine that refuses the pairing has nothing to retry.
        val repair = ChatConnection.notice(coordinator, chat(rows = 2), m4.copy(status = MachineStatus.NeedsRepair), other, null)!!
        assertEquals(ConnectionAction.ConnectionOptions, repair.action)
    }

    @Test fun aWaitingApprovalNamesTheCodeAndTheWayToKeepWorking() {
        val waiting = m4.copy(deviceApprovalCode = "4821")
        val notice = ChatConnection.notice(coordinator, chat(rows = 2), waiting, other, null)!!
        assertEquals("Waiting for approval. Type 4821 on M4. Mini's coordinator is available.", notice.message)
        assertEquals(ConnectionAction.ContinueOn(other), notice.action)
        val laptop = MachineSummary("env-laptop", "Laptop", MachineStatus.Offline, deviceApprovalCode = "1234")
        val transcript = ChatConnection.offlineTranscript(coordinator, chat(), waiting, listOf(waiting, laptop), other, connect = false)
        assertIs<OfflineTranscript.Approval>(transcript)
        assertEquals(listOf(laptop), transcript.others)
        assertEquals(other, transcript.continueOn)
    }

    @Test fun anEmptyTranscriptExplainsTheOutageInsteadOfSpinning() {
        assertNull(ChatConnection.notice(coordinator, chat(), m4, null, null), "The transcript says it")
        val gone = ChatConnection.offlineTranscript(coordinator, chat(), null, emptyList(), null, connect = false)
        assertEquals(OfflineTranscript.Placeholder("Machine unavailable", "Choose a machine or connect again.", ConnectionAction.Machines, connectionOptions = false), gone)
        val elsewhere = ChatConnection.offlineTranscript(coordinator, chat(), m4, emptyList(), other, connect = false)
        assertEquals(ConnectionAction.ContinueOn(other), (elsewhere as OfflineTranscript.Placeholder).action)
        val asleep = ChatConnection.offlineTranscript(coordinator, chat(), m4, emptyList(), null, connect = false) as OfflineTranscript.Placeholder
        assertEquals(ConnectionAction.Reconnect, asleep.action)
        val viaAccount = ChatConnection.offlineTranscript(coordinator, chat(), m4, emptyList(), null, connect = true) as OfflineTranscript.Placeholder
        assertEquals(ConnectionAction.Persi, viaAccount.action, "Paired directly: Persi accounts may reach it")
        assertEquals(false, ChatConnection.showsOfflineTranscript(chat(), m4.copy(status = MachineStatus.Connecting)))
    }

    @Test fun theStandInLineShowsOnlyWhileTheMachineIsUp() {
        val up = m4.copy(status = MachineStatus.Connected)
        val line = "Bravo is answering for Alpha."
        val notice = ChatConnection.notice(coordinator, chat(online = true, rows = 1), up, null, line)!!
        assertEquals(line, notice.message)
        assertEquals(ChatBannerKind.Info, notice.kind)
    }

    @Test fun anAccessRequestNamesAnAppsBundle() {
        assertEquals("com.apple.Notes", ChatRules.bundleId("app", "app-bundle:com.apple.Notes"))
        assertNull(ChatRules.bundleId("app", "app-name:Notes"))
        assertNull(ChatRules.bundleId("folder", "app-bundle:com.apple.Notes"))
        assertNull(ChatRules.bundleId("app", "app-bundle:"))
    }

    @Test fun aSendHoldsPersisSeatUntilAMomentAfterItWentOut() = runTest(dispatcher) {
        val (model, _) = fixture(FixtureScenario.OnePercy)
        val target = ChatTarget.Aide(FixtureOnePercy.studio)
        val vm = ViewModelProvider.create(store, viewModelFactory { initializer { ChatViewModel(model, target) } })[ChatViewModel::class]
        advanceUntilIdle()
        vm.setDraft("Book the table")
        vm.send()
        runCurrent()
        assertEquals(1, vm.ui.value.seatHold.sendsInFlight)
        advanceTimeBy(PersiRouting.SEND_SETTLE_MILLIS - 1)
        runCurrent()
        assertEquals(1, vm.ui.value.seatHold.sendsInFlight, "Held while the reply starts there")
        advanceTimeBy(2)
        runCurrent()
        assertEquals(0, vm.ui.value.seatHold.sendsInFlight)
    }
}
