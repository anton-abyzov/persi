package com.specwithcode.android

import androidx.compose.runtime.saveable.SaverScope
import com.specwithcode.android.app.AppSession
import com.specwithcode.android.app.CoordinatorBesideSetting
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.SidebarCollapsedSetting
import com.specwithcode.android.ui.chat.ComposerFocusPolicy
import com.specwithcode.android.ui.chat.CoordinatorDestination
import com.specwithcode.android.ui.home.LandingStep
import com.specwithcode.android.ui.home.RootEmpty
import com.specwithcode.android.ui.home.RootPlace
import com.specwithcode.android.ui.home.RootRouter
import com.specwithcode.android.ui.home.SwitcherNav
import com.specwithcode.android.ui.home.WidePanes
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureOnePercy
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.MemoryPhonePreferences
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * The phone's root navigation on the one-percy sample data, as the iPhone's `AppRouter` tests:
 * the cold start, the saved place, "New chat" and the coordinator switcher. Studio and Laptop
 * hold linked seats, Studio runs the routines; Desktop's assistant never joined.
 */
class RootRouterTest {
    private val studio = FixtureOnePercy.studio
    private val laptop = FixtureOnePercy.laptop
    private val desktop = FixtureOnePercy.desktop
    private val link = FixtureOnePercy.LINK

    private fun TestScope.fixture(scenario: FixtureScenario = FixtureScenario.OnePercy): Pair<AppModel, FixtureEngine> {
        val engine = FixtureEngine(scenario, aideEnabled = true, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        return AppModel(engine) to engine
    }

    @Test fun aColdStartLandsOnPersiWhereThePhoneTalksTo() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        assertEquals(LandingStep.Go(ChatTarget.Aide(studio)), router.coldStart(model.value, onHomeOnly = true))
        // It lands once.
        assertEquals(LandingStep.Stay, router.coldStart(model.value, onHomeOnly = true))
    }

    @Test fun aRotationAfterTheLandingStaysOnHome() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val saver = RootRouter.saver(preferences, live = true)
        val router = RootRouter(preferences, live = true)
        assertIs<LandingStep.Go>(router.coldStart(model.value, onHomeOnly = true))
        router.save(null, model.value)
        // Back on Home, the phone turns: the activity starts over with the router it saved.
        val saved = with(saver) { SaverScope { true }.save(router) }!!
        val rotated = saver.restore(saved)!!
        assertEquals(LandingStep.Stay, rotated.coldStart(model.value, onHomeOnly = true))
    }

    @Test fun theLastChatAndItsThreadReopenAfterAColdStart() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val first = RootRouter(preferences, live = true)
        first.coldStart(model.value, onHomeOnly = true)
        val chat = model.threads(laptop).first().ref
        first.save(RootPlace.of(ChatTarget.Thread(chat), ChatTarget.Aide(laptop)), model.value)

        val relaunch = RootRouter(preferences, live = true)
        val step = relaunch.coldStart(model.value, onHomeOnly = true)
        assertIs<LandingStep.Go>(step)
        assertEquals(chat, step.push)
        assertIs<ChatTarget.Aide>(step.open)
    }

    /**
     * The iPhone's `applyRestore`: the drawer opened while the saved chat loads means the person
     * is choosing something else. Nothing lands over the drawer, and the saved place is kept.
     */
    @Test fun aDrawerOpenedDuringTheWaitIsNotCoveredByTheRestore() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val first = RootRouter(preferences, live = true)
        first.coldStart(model.value, onHomeOnly = true)
        val chat = model.threads(laptop).first().ref
        first.save(RootPlace.of(ChatTarget.Thread(chat), ChatTarget.Aide(laptop)), model.value)

        val relaunch = RootRouter(preferences, live = true)
        relaunch.homeDrawerOpen = true
        assertEquals(LandingStep.Stay, relaunch.coldStart(model.value, onHomeOnly = true))
        assertFalse(relaunch.landingPending)
        assertNull(relaunch.pendingRestore)
        // Closing the drawer again does not bring the landing back.
        relaunch.homeDrawerOpen = false
        assertEquals(LandingStep.Stay, relaunch.coldStart(model.value, onHomeOnly = true))
        // Still saved for the next launch.
        assertNotNull(relaunch.saved())
    }

    /** The iPhone's `PaneSwitch`: the detail word follows what the screen beside the column shows. */
    @Test fun thePanesMenuSaysThreadsBesideTheThreadList() {
        assertEquals(listOf("Coordinator only", "Coordinator and thread", "Thread only"), WidePanes.labels(threadsBeside = false).map { it.second })
        assertEquals(listOf("Coordinator only", "Coordinator and threads", "Threads only"), WidePanes.labels(threadsBeside = true).map { it.second })
        assertEquals(listOf(WidePanes.Column, WidePanes.Both, WidePanes.Detail), WidePanes.labels(true).map { it.first })
    }

    @Test fun aSavedThreadThatIsGoneIsForgottenAndPersiOpens() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        // A thread saved on its own, as a phone with no landing saves it.
        com.specwithcode.sync.LastOpenedStore(preferences).save(com.specwithcode.sync.LastOpened(ChatTarget.Thread(ThreadRef(FixtureOnePercy.STUDIO, "t-week"))))

        val relaunch = RootRouter(preferences, live = true)
        val step = relaunch.coldStart(model.value, onHomeOnly = true, exists = { false })
        assertEquals(LandingStep.Go(ChatTarget.Aide(studio)), step)
        assertNull(relaunch.saved())
    }

    /**
     * As the iPhone's `saveLastOpened`: a thread with no chat under it (opened from Home or a
     * notification) is saved over the default landing, so the next launch opens Persi with the
     * thread on top and Back leads to Persi, not to the Home list.
     */
    @Test fun aThreadOverHomeIsSavedOverTheDefaultLanding() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.coldStart(model.value, onHomeOnly = true)
        val thread = ThreadRef(FixtureOnePercy.STUDIO, "t-week")
        router.save(RootPlace.of(ChatTarget.Thread(thread), null), model.value)
        val landing = com.specwithcode.sync.PersiRouting.defaultLanding(model.value.aide, model.value.projects)!!
        assertEquals(com.specwithcode.sync.LastOpened(landing, thread), router.saved())
    }

    /**
     * As the iPhone's restore: a saved chat whose machine has not listed its chats yet is kept
     * for the next launch. The default landing shown meanwhile is not the person's navigation, so
     * it does not overwrite it; going somewhere else does.
     */
    @Test fun theLandingShownForAChatNotListedYetKeepsItSaved() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val kept = com.specwithcode.sync.LastOpened(ChatTarget.Project(ProjectRef(FixtureOnePercy.LAPTOP, "not-listed-yet")))
        com.specwithcode.sync.LastOpenedStore(preferences).save(kept)
        val state = model.value.copy(isLoading = false, unloadedShells = setOf(FixtureOnePercy.LAPTOP))
        val saver = RootRouter.saver(preferences, live = true)
        val router = RootRouter(preferences, live = true)
        val step = router.coldStart(state, onHomeOnly = true)
        assertIs<LandingStep.Go>(step)
        assertNull(step.push)
        router.save(null, state)
        router.save(RootPlace(step.open), state)
        assertEquals(kept, router.saved(), "the landing overwrote the place kept for the next launch")
        // Through a rotation too.
        val rotated = saver.restore(with(saver) { SaverScope { true }.save(router) }!!)!!
        rotated.save(RootPlace(step.open), state)
        assertEquals(kept, rotated.saved())
        // The person going somewhere else is navigation, and it is saved.
        rotated.save(RootPlace(ChatTarget.Aide(laptop)), state)
        assertEquals(com.specwithcode.sync.LastOpened(ChatTarget.Aide(laptop)), rotated.saved())
    }

    /**
     * As the iPhone, where only the move back to the chosen machine waits on a hold: Persi's chat
     * on a machine that went offline moves to the seat that answers even while a draft holds it.
     */
    @Test fun aHeldChatStillLeavesASeatThatWentOffline() = runTest {
        val (model, engine) = fixture(FixtureScenario.OnePercyAway)
        // Studio is chosen on this phone, so a return to it is on offer and the draft holds it.
        engine.chooseAideSeat(studio, link)
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.coldStart(model.value, onHomeOnly = true)
        val onLaptop = ChatTarget.Aide(laptop)
        val holds = { _: ProjectRef -> true }
        assertTrue(router.returnIsHeld(onLaptop, model.value, holds))
        assertNull(router.settleInFront(active = false, onLaptop, threadOpen = false, model.value, holds))
        assertEquals(ChatTarget.Aide(studio), router.settleInFront(active = true, onLaptop, threadOpen = false, model.value, holds)?.root)
    }

    @Test fun openingSomethingFirstKeepsTheSavedChatForTheNextLaunch() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val first = RootRouter(preferences, live = true)
        first.coldStart(model.value, onHomeOnly = true)
        first.save(RootPlace(ChatTarget.Aide(laptop)), model.value)
        val saved = first.saved()

        val relaunch = RootRouter(preferences, live = true)
        assertEquals(LandingStep.Stay, relaunch.coldStart(model.value, onHomeOnly = false))
        assertEquals(saved, relaunch.saved())
    }

    @Test fun sampleDataNeitherLandsNorSaves() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        val router = RootRouter(preferences, live = false)
        assertEquals(LandingStep.Stay, router.coldStart(model.value, onHomeOnly = true))
        router.save(RootPlace(ChatTarget.Aide(laptop)), model.value)
        assertNull(router.saved())
    }

    @Test fun nothingIsSavedWhileTheColdStartWaits() = runTest {
        val preferences = MemoryPhonePreferences()
        val router = RootRouter(preferences, live = true)
        val loading = AppState(isLoading = true, machines = FixtureOnePercy.machines(away = false))
        assertEquals(LandingStep.Wait, router.coldStart(loading, onHomeOnly = true))
        router.save(RootPlace(ChatTarget.Aide(laptop)), loading)
        assertNull(router.saved())
    }

    /**
     * As the iPhone's `ComposerFocusPolicy`: "New chat" raises the software keyboard only over an
     * empty conversation on a screen that is not wide, unless a hardware keyboard is attached, and
     * a request is good for 3 seconds.
     */
    @Test fun aNewChatFocusesOnlyAnEmptyConversationOnANarrowScreen() = runTest {
        val (model, _) = fixture()
        var now = 1_000L
        val router = RootRouter(MemoryPhonePreferences(), live = true) { now }
        val target = router.newChat(null, model.value)!!
        assertTrue(router.focusIsFresh(target))
        now += ComposerFocusPolicy.REQUEST_LIFE_MILLIS + 1
        assertFalse(router.focusIsFresh(target), "a request outlived its 3 seconds")
        assertTrue(router.focuses(target))

        assertTrue(ComposerFocusPolicy.grantsNewChat(isEmpty = true, wide = false, hardwareKeyboard = false))
        assertFalse(ComposerFocusPolicy.grantsNewChat(isEmpty = false, wide = false, hardwareKeyboard = false), "history keeps the keyboard down")
        assertFalse(ComposerFocusPolicy.grantsNewChat(isEmpty = null, wide = false, hardwareKeyboard = false), "not known yet keeps it down")
        assertFalse(ComposerFocusPolicy.grantsNewChat(isEmpty = true, wide = true, hardwareKeyboard = false), "a wide screen keeps it down")
        assertTrue(ComposerFocusPolicy.grantsNewChat(isEmpty = false, wide = true, hardwareKeyboard = true))

        val empty = com.specwithcode.sync.ChatState(title = "", subtitle = "", machineLabel = "", machineOnline = true, isLoaded = true)
        assertEquals(true, empty.isEmptyConversation)
        assertEquals(null, empty.copy(isLoaded = false).isEmptyConversation)
        assertEquals(null, empty.copy(loadError = "lost").isEmptyConversation)
        assertEquals(false, empty.copy(historyCursor = "older").isEmptyConversation)
    }

    /**
     * As the iPhone's `ChatView` on `isDrawerOpen`: the drawer opening over the chat withdraws a
     * focus request still on its way, so it cannot raise the keyboard over the list later.
     */
    @Test fun theDrawerOpeningWithdrawsAFocusRequest() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val target = router.newChat(null, model.value)!!
        assertTrue(router.focuses(target))
        router.dismissFocusRequest()
        assertFalse(router.focuses(target))
        assertFalse(router.focusIsFresh(target))
    }

    /** As the iPhone's `besideTheColumnTheCoordinatorComesBackInPlace`: the line only asks. */
    @Test fun aThreadLineAsksTheCoordinatorForFocus() = runTest {
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val coordinator = ChatTarget.Project(ProjectRef("m", "p"))
        router.coordinatorLineOpened(coordinator)
        assertTrue(router.focuses(coordinator))
        assertEquals(com.specwithcode.android.ui.chat.ComposerFocusReason.ThreadLine, router.focusReason(coordinator))
        assertNull(router.focusReason(ChatTarget.Aide(ProjectRef("m", "p"))))
    }

    @Test fun aNewChatGoesToTheSeatThePhoneTalksTo() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        // From a chat that lives on Laptop, a new chat still goes to Studio.
        val chat = model.threads(laptop).first().ref
        val target = router.newChat(ChatTarget.Thread(chat), model.value)
        assertEquals(ChatTarget.Aide(studio), target)
        // Its composer takes focus once; a plain open never does.
        assertTrue(router.focuses(ChatTarget.Aide(studio)))
        router.focusTaken(ChatTarget.Aide(studio))
        assertFalse(router.focuses(ChatTarget.Aide(studio)))
        router.opening(ChatTarget.Aide(laptop), model.value)
        assertNull(router.pendingFocus)

        // The assistant that did not join keeps its new chats.
        assertEquals(ChatTarget.Aide(desktop), router.newChat(ChatTarget.Aide(desktop), model.value))
    }

    @Test fun tappingAMachineChoosesIt() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val nav = router.open(CoordinatorDestination.View(laptop), studio, beside = false, model.value, engine)
        assertEquals(SwitcherNav.Open(ChatTarget.Aide(laptop)), nav)
        // The tap is the choice, kept on this phone.
        assertEquals(laptop, model.value.aideSeatPicks[link])
        assertEquals(laptop, model.value.aide?.ref)
        // Its row and a new chat go there.
        assertEquals(ChatTarget.Aide(laptop), router.opening(ChatTarget.Aide(studio), model.value))
        assertEquals(ChatTarget.Aide(laptop), router.newChat(null, model.value))
    }

    @Test fun automaticClearsTheChoiceAndKeepsTheMachineInUse() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.open(CoordinatorDestination.MakeDefault(laptop), studio, beside = false, model.value, engine)
        // The app reads the model again after the choice, as the iPhone's switcher does.
        val nav = router.open(CoordinatorDestination.Automatic, laptop, beside = false, model.value, engine) { model.value }
        assertTrue(model.value.aideSeatPicks.isEmpty())
        assertNull(router.defaultCoordinator(model.value.aide!!, model.value))
        // Automatic keeps the seat Persi was using: nothing moves.
        assertEquals(laptop, model.value.aide?.ref)
        assertEquals(SwitcherNav.Open(ChatTarget.Aide(laptop)), nav)
    }

    @Test fun automaticWaitsForTheEngineInsteadOfOpeningTheOldSeat() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.open(CoordinatorDestination.MakeDefault(laptop), studio, beside = false, model.value, engine)
        // The live engine keeps the choice and publishes it a moment later.
        var kept: Pair<ProjectRef?, String>? = null
        val later = object : AppEngine by engine {
            override fun chooseAideSeat(seat: ProjectRef?, link: String) {
                kept = seat to link
            }
        }
        val nav = router.open(CoordinatorDestination.Automatic, laptop, beside = false, model.value, later) { model.value }
        assertEquals(SwitcherNav.Stay, nav, "Nothing opens before the row leads with automatic's seat")
        assertEquals(null to link, kept)
        assertNull(router.awaitedSeat(ChatTarget.Aide(laptop), model.value), "Still waiting")
        engine.chooseAideSeat(null, link)
        // Automatic keeps Laptop, which is on screen: the chat is not replaced at all.
        assertEquals(laptop, model.value.aide?.ref)
        assertEquals(SwitcherNav.Stay, router.awaitedSeat(ChatTarget.Aide(laptop), model.value))
        assertNull(router.awaitingSeat)
    }

    @Test fun automaticOpensTheSeatItPicksOnceThePublishArrives() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val later = object : AppEngine by engine {
            override fun chooseAideSeat(seat: ProjectRef?, link: String) {}
        }
        // Laptop's chat is open while Persi has a choice for Studio.
        engine.chooseAideSeat(studio, link)
        router.open(CoordinatorDestination.Automatic, laptop, beside = false, model.value, later) { model.value }
        engine.chooseAideSeat(null, link)
        val seat = model.value.aide!!.ref
        val expected = if (seat == laptop) SwitcherNav.Stay else SwitcherNav.Open(ChatTarget.Aide(seat))
        assertEquals(expected, router.awaitedSeat(ChatTarget.Aide(laptop), model.value))
    }

    @Test fun automaticGivesUpWhenThePersonOpenedSomethingElse() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        engine.chooseAideSeat(studio, link)
        val later = object : AppEngine by engine {
            override fun chooseAideSeat(seat: ProjectRef?, link: String) {}
        }
        router.open(CoordinatorDestination.Automatic, studio, beside = false, model.value, later) { model.value }
        engine.chooseAideSeat(null, link)
        val elsewhere = ChatTarget.Thread(model.threads(studio).first().ref)
        assertEquals(SwitcherNav.Stay, router.awaitedSeat(elsewhere, model.value))
        assertNull(router.awaitingSeat)
    }

    @Test fun oneOfTwoChatsClosingKeepsTheOthersHold() {
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val chat = ChatTarget.Aide(laptop)
        val column = Any()
        val detail = Any()
        router.holdSeat(chat, column, held = true)
        router.holdSeat(chat, detail, held = true)
        // The chat beside the thread closes: the column's draft still holds the seat.
        router.holdSeat(chat, detail, held = false)
        assertTrue(router.chatHolds(chat))
        router.holdSeat(chat, column, held = false)
        assertFalse(router.chatHolds(chat))
    }

    @Test fun sampleChoicesLiveWithTheSessionSoARotationKeepsThem() = runTest {
        val (model, engine) = fixture(FixtureScenario.Default)
        val session = AppSession(model, EngineMode.Sample(FixtureScenario.Default), this)
        val project = model.value.projects.first { it.members.size > 1 && !it.isAutomated }
        val other = project.members.first { it.ref != project.ref }.ref
        val router = RootRouter(session.samplePreferences, live = false)
        router.chooseCoordinator(other, beside = false, model.value, engine)
        // The activity starts over: the router comes back from its saved state, with the
        // session's preferences, which the app's view model kept.
        val saver = RootRouter.saver(session.samplePreferences, live = false)
        val saved = with(saver) { SaverScope { true }.save(router) }!!
        val rotated = saver.restore(saved)!!
        assertEquals(other, rotated.defaultCoordinator(project, model.value))
        assertSame(session.samplePreferences, session.samplePreferences)
    }

    @Test fun onlyACoordinatorOrPersiOverHomeAfterTheLandingIsTheRootChat() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val persi = ChatTarget.Aide(studio)
        assertFalse(router.isRootChat(persi, overHome = true), "Not before the cold start has landed")
        router.coldStart(model.value, onHomeOnly = true)
        assertTrue(router.isRootChat(persi, overHome = true))
        assertFalse(router.isRootChat(persi, overHome = false), "A chat over another chat goes back to it")
        assertFalse(router.isRootChat(ChatTarget.Thread(model.threads(studio).first().ref), overHome = true), "A thread over Home goes back to Home")
        // Sample data starts on Home: Back returns there.
        val sample = RootRouter(MemoryPhonePreferences(), live = false)
        sample.coldStart(model.value, onHomeOnly = true)
        assertFalse(sample.isRootChat(persi, overHome = true))
    }

    @Test fun aSeatViewedBesideAThreadStaysBesideIt() = runTest {
        val (model, engine) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val chat = ChatTarget.Thread(model.threads(studio).first().ref)
        val nav = router.open(CoordinatorDestination.View(laptop), studio, beside = true, model.value, engine)
        // The screen keeps the thread; the column shows the seat.
        assertEquals(SwitcherNav.Stay, nav)
        assertEquals(ChatTarget.Aide(laptop), router.threadCoordinator(chat, null, model.value))
        assertEquals(ChatTarget.Aide(laptop), router.besideCoordinator(chat, null, model.value))
        // "All projects" shows the list instead.
        router.showAllProjects = true
        assertNull(router.besideCoordinator(chat, null, model.value))
    }

    /**
     * As the iPhone's `landingCoordinator`: on a wide screen with no thread open, the root chat's
     * coordinator moves into the column and the screen beside it lists its threads.
     */
    @Test fun withNoThreadOpenTheRootCoordinatorMovesIntoTheColumn() = runTest {
        val (model, _) = fixture()
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.coldStart(model.value, onHomeOnly = true)
        val persi = ChatTarget.Aide(studio)
        assertEquals(persi, router.besideCoordinator(persi, null, model.value, overHome = true))
        assertEquals(model.value.project(studio)!!.ref, router.threadsBeside(persi, null, model.value, overHome = true))
        // Not the root: over another screen the column shows the list.
        assertNull(router.besideCoordinator(persi, null, model.value, overHome = false))
        // A thread open beside it keeps its own coordinator, and the screen shows the thread.
        val thread = ChatTarget.Thread(model.threads(studio).first().ref)
        assertEquals(persi, router.besideCoordinator(thread, persi, model.value))
        assertNull(router.threadsBeside(thread, persi, model.value, overHome = false))
        // "Threads" in the column, or all projects, shows the list again.
        router.showAllProjects = true
        assertNull(router.threadsBeside(persi, null, model.value, overHome = true))
    }

    @Test fun theRootProjectCoordinatorInTheColumnUsesTheCopyViewedThere() = runTest {
        val (model, engine) = fixture(FixtureScenario.Default)
        val project = model.value.projects.first { it.members.size > 1 && !it.isAutomated }
        val other = project.members.first { it.ref != project.ref }.ref
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val root = ChatTarget.Project(project.ref)
        assertEquals(root, router.besideCoordinator(root, null, model.value, overHome = true))
        assertEquals(project.ref, router.threadsBeside(root, null, model.value, overHome = true))
        router.open(CoordinatorDestination.View(other), project.ref, beside = true, model.value, engine)
        assertEquals(ChatTarget.Project(other), router.besideCoordinator(root, null, model.value, overHome = true))
        // Opening a chat at the root ends that view.
        router.opening(root, model.value)
        assertNull(router.chosenBeside)
    }

    /**
     * As the iPhone's project settings: archiving the root chat's project clears the root, so the
     * default landing (Persi) opens; archived from anywhere else, the phone goes back.
     */
    @Test fun archivingTheRootChatsProjectOpensTheDefaultLanding() = runTest {
        val (model, _) = fixture(FixtureScenario.Default)
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.coldStart(model.value, onHomeOnly = true)
        val state = model.value
        val landing = com.specwithcode.sync.PersiRouting.landing(null, null, state)!!
        val landed = (landing as? ChatTarget.Project)?.project ?: (landing as ChatTarget.Aide).project
        val project = state.projects.first { !it.isAutomated && !it.contains(landed) }
        assertEquals(RootRouter.AfterArchive.Land(router.opening(landing, state)), router.afterArchive(project.ref, ChatTarget.Project(project.ref), state))
        // The landing itself archived: Home.
        val landedRow = state.project(landed)!!
        assertEquals(RootRouter.AfterArchive.Land(null), router.afterArchive(landedRow.ref, landing, state))
        // Archived from a screen over another project's chat, or not over a chat: back.
        assertEquals(RootRouter.AfterArchive.Back, router.afterArchive(project.ref, landing, state))
        assertEquals(RootRouter.AfterArchive.Back, router.afterArchive(project.ref, null, state))
        // Sample data never lands: Home.
        val sample = RootRouter(MemoryPhonePreferences(), live = false)
        assertEquals(RootRouter.AfterArchive.Land(null), sample.afterArchive(project.ref, ChatTarget.Project(project.ref), state))
    }

    @Test fun theColumnBesideAThreadUsesThePick() = runTest {
        val (model, engine) = fixture(FixtureScenario.Default)
        val project = model.value.projects.first { it.members.size > 1 && !it.isAutomated }
        val other = project.members.first { it.ref != project.ref }.ref
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        val thread = ChatTarget.Thread(model.threads(project.ref).first().ref)
        router.chooseCoordinator(other, beside = true, model.value, engine)
        assertEquals(ChatTarget.Project(other), router.besideCoordinator(thread, null, model.value))
    }

    @Test fun theCoordinatorBesideThreadsIsOnUntilTurnedOff() = runTest {
        val (model, _) = fixture()
        val preferences = MemoryPhonePreferences()
        assertTrue(CoordinatorBesideSetting.read(preferences))
        val router = RootRouter(preferences, live = true)
        val chat = ChatTarget.Thread(model.threads(studio).first().ref)
        router.keepCoordinatorBeside(false)
        assertNull(router.besideCoordinator(chat, null, model.value))
        // The choice outlives the screen.
        assertFalse(RootRouter(preferences, live = true).coordinatorBeside)
    }

    @Test fun aThreadOverAChatKeepsThatChatAsTheRoot() {
        val thread = ThreadRef(FixtureOnePercy.LAPTOP, "t-flights")
        assertEquals(RootPlace(ChatTarget.Aide(laptop), thread), RootPlace.of(ChatTarget.Thread(thread), ChatTarget.Aide(laptop)))
        assertEquals(RootPlace(ChatTarget.Thread(thread)), RootPlace.of(ChatTarget.Thread(thread), null))
        assertEquals(RootPlace(ChatTarget.Aide(laptop)), RootPlace.of(ChatTarget.Aide(laptop), ChatTarget.Aide(studio)))
    }

    @Test fun theRootShowsLoadingThenOfflineThenTheSetUpOffer() {
        val machine = MachineSummary("env-a", "Studio", MachineStatus.Connected, "macOS", "1.1.0", "https://studio.local:3773", 28)
        assertEquals(RootEmpty.Loading, RootEmpty.of(AppState(isLoading = true)))
        assertEquals(RootEmpty.None, RootEmpty.of(AppState(isLoading = false)))
        assertEquals(RootEmpty.Loading, RootEmpty.of(AppState(isLoading = true, machines = listOf(machine))))
        assertEquals(RootEmpty.Offline, RootEmpty.of(AppState(isLoading = false, machines = listOf(machine.copy(status = MachineStatus.Offline)))))
    }

    @Test fun thePaneChoicePicksOneOrBothPanesOverTheHiddenColumn() {
        // As the iPhone's `thePaneSwitchPicksOneOrBothPanes`.
        val preferences = MemoryPhonePreferences()
        val router = RootRouter(preferences, live = true)
        assertEquals(WidePanes.Both, router.panes)
        assertFalse(router.sidebarCollapsed)

        router.panes = WidePanes.Column
        assertEquals(WidePanes.Column, router.panes)
        assertFalse(router.sidebarCollapsed)

        // "Thread only" is the hidden column.
        router.panes = WidePanes.Detail
        assertTrue(router.sidebarCollapsed)
        router.panes = WidePanes.Both
        assertFalse(router.sidebarCollapsed)

        // Hiding the column ends "Coordinator only"; bringing it back shows both.
        router.panes = WidePanes.Column
        router.collapseSidebar()
        assertEquals(WidePanes.Detail, router.panes)
        router.showSidebar()
        assertEquals(WidePanes.Both, router.panes)
    }

    @Test fun aHiddenColumnIsRememberedAcrossARotationAndARelaunch() {
        val preferences = MemoryPhonePreferences()
        val router = RootRouter(preferences, live = true)
        router.collapseSidebar()
        assertEquals("true", preferences.string(SidebarCollapsedSetting.KEY))

        val saver = RootRouter.saver(preferences, live = true)
        val rotated = saver.restore(with(saver) { SaverScope { true }.save(router) }!!)!!
        assertTrue(rotated.sidebarCollapsed)
        assertEquals(WidePanes.Detail, rotated.panes)

        // A relaunch reads the phone's preference.
        assertTrue(RootRouter(preferences, live = true).sidebarCollapsed)
        rotated.showSidebar()
        assertEquals("false", preferences.string(SidebarCollapsedSetting.KEY))
        assertFalse(RootRouter(preferences, live = true).sidebarCollapsed)
        // Off until the person hides it.
        assertFalse(RootRouter(MemoryPhonePreferences(), live = true).sidebarCollapsed)
    }

    @Test fun coordinatorOnlyOutlivesARotationButNotARelaunch() {
        val preferences = MemoryPhonePreferences()
        val router = RootRouter(preferences, live = true)
        router.panes = WidePanes.Column
        val saver = RootRouter.saver(preferences, live = true)
        val rotated = saver.restore(with(saver) { SaverScope { true }.save(router) }!!)!!
        assertEquals(WidePanes.Column, rotated.panes)
        assertEquals(WidePanes.Both, RootRouter(preferences, live = true).panes)
    }

    @Test fun openingAThreadEndsCoordinatorOnlyButKeepsTheColumnHidden() {
        val router = RootRouter(MemoryPhonePreferences(), live = true)
        router.showAllProjects = true
        router.panes = WidePanes.Column
        router.threadOpened()
        assertEquals(WidePanes.Both, router.panes)
        assertFalse(router.showAllProjects)

        router.collapseSidebar()
        router.threadOpened()
        assertTrue(router.sidebarCollapsed)
        assertEquals(WidePanes.Detail, router.panes)
    }
}
