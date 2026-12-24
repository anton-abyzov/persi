package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.ui.chat.ChatEvent
import com.specwithcode.android.ui.chat.ChatKindLine
import com.specwithcode.android.ui.chat.ChatRules
import com.specwithcode.android.ui.chat.ChatTeamRulesNotice
import com.specwithcode.android.ui.chat.ChatViewModel
import com.specwithcode.android.ui.chat.ComposerRules
import com.specwithcode.android.ui.chat.SpeechEngine
import com.specwithcode.android.ui.chat.SpeechEvent
import com.specwithcode.android.ui.chat.tailSignature
import com.specwithcode.android.ui.chat.toolShownDetail
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.RuntimeModeChoice
import com.specwithcode.sync.TeamRulesInfo
import com.specwithcode.sync.ThreadAction
import com.specwithcode.sync.ThreadRef
import com.specwithcode.sync.TodoStep
import com.specwithcode.sync.ToolStatus
import com.specwithcode.sync.TranscriptRow
import com.specwithcode.sync.TranscriptRow.Kind
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The chat composer's and transcript's rules, ported from the iPhone's ChatView, ComposerBar and TranscriptWindow. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatComposerRulesTest {
    private val dispatcher = StandardTestDispatcher()
    private val store = ViewModelStore()
    private val studio = "env-studio-mac"
    private val release = ThreadRef(studio, "t-release")

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() {
        store.clear()
        Dispatchers.resetMain()
    }

    @Test fun composerLineFollowsTheIphoneOrder() {
        fun line(saving: Boolean = false, online: Boolean = true, blocked: String? = null, photos: Boolean = false, settling: Boolean = false, approval: String? = null) =
            ComposerRules.line(saving, online, blocked, photos, settling, approval)
        assertNull(line())
        assertEquals("Saving model…", line(saving = true, blocked = "Paused", online = false))
        assertEquals("Paused", line(blocked = "Paused", photos = true))
        assertEquals("Preparing photos…", line(photos = true))
        assertEquals("Connecting…", line(online = false, settling = true, approval = "M4"))
        assertEquals("Waiting for M4 to allow this phone. Your draft is kept.", line(online = false, approval = "M4"))
        assertEquals("Machine unavailable. Your draft is kept.", line(online = false))
    }

    @Test fun stopShowsOnlyWhenEmptyRunningAndLive() {
        assertTrue(ComposerRules.showsStop(running = true, stale = false, empty = true))
        assertFalse(ComposerRules.showsStop(running = true, stale = false, empty = false), "Typing brings Send back, which queues")
        assertFalse(ComposerRules.showsStop(running = true, stale = true, empty = true), "Cached content never offers Stop")
        assertFalse(ComposerRules.showsStop(running = false, stale = false, empty = true))
    }

    @Test fun sendingWhileReadingEarlierRowsKeepsTheFocusedViewport() {
        assertTrue(ComposerRules.followsSend(nearBottom = true, composerFocused = true))
        assertTrue(ComposerRules.followsSend(nearBottom = true, composerFocused = false))
        assertTrue(ComposerRules.followsSend(nearBottom = false, composerFocused = false))
        assertFalse(ComposerRules.followsSend(nearBottom = false, composerFocused = true))
    }

    @Test fun onlyCtrlOrMetaEnterSends() {
        assertTrue(ComposerRules.sendsOnKey(enter = true, ctrl = true, meta = false))
        assertTrue(ComposerRules.sendsOnKey(enter = true, ctrl = false, meta = true))
        assertFalse(ComposerRules.sendsOnKey(enter = true, ctrl = false, meta = false), "Plain Enter is a new line")
        assertFalse(ComposerRules.sendsOnKey(enter = false, ctrl = true, meta = false))
    }

    @Test fun scrollToLatestHasHysteresis() {
        assertTrue(ChatRules.nearBottom(true, 200f), "Up to 200 dp stays near")
        assertFalse(ChatRules.nearBottom(true, 214f))
        assertFalse(ChatRules.nearBottom(false, 90f), "Away stays away until under 80 dp")
        assertTrue(ChatRules.nearBottom(false, 74f))
    }

    @Test fun theTailChangesWhenAThoughtGrowsOrAChecklistStepCompletes() {
        fun reasoning(text: String) = TranscriptRow("r", Kind.Reasoning(text, streaming = true))
        assertNotEquals(reasoning("Look").tailSignature(), reasoning("Looking at the tests").tailSignature())
        fun plan(done: Int) = TranscriptRow("p", Kind.Plan((1..3).map { TodoStep("$it", "Step $it", if (it <= done) TodoStep.Status.Completed else TodoStep.Status.Pending) }))
        assertNotEquals(plan(1).tailSignature(), plan(2).tailSignature())
    }

    @Test fun aCollapsedToolRowShowsOnlyAFailureReason() {
        val ok = Kind.Tool("Ran tests", "npm test\nTool: shell", "terminal", ToolStatus.Completed)
        assertNull(toolShownDetail(ok, expanded = false))
        assertEquals("npm test\nTool: shell", toolShownDetail(ok, expanded = true))
        val failed = Kind.Tool("Ran tests", "Exit 1\nTool: shell", "terminal", ToolStatus.Failed)
        assertEquals("Exit 1", toolShownDetail(failed, expanded = false))
        val bare = Kind.Tool("Ran tests", "Tool: shell", "terminal", ToolStatus.Failed)
        assertEquals("Tool: shell", toolShownDetail(bare, expanded = false))
    }

    @Test fun earlierMessagesNeedTheMachineOnlyWhenNothingIsHeldHere() {
        assertTrue(ChatRules.earlierEnabled(loading = false, hidden = 3, stale = true), "Held rows show even from the cache")
        assertFalse(ChatRules.earlierEnabled(loading = false, hidden = 0, stale = true))
        assertTrue(ChatRules.earlierEnabled(loading = false, hidden = 0, stale = false))
        assertFalse(ChatRules.earlierEnabled(loading = true, hidden = 3, stale = false))
    }

    @Test fun archiveAndDeleteLeaveTheChat() {
        assertEquals(ChatEvent.Leave, ChatRules.after(ThreadAction.Archive))
        assertEquals(ChatEvent.Leave, ChatRules.after(ThreadAction.Delete))
        assertNull(ChatRules.after(ThreadAction.Pin))
    }

    @Test fun teamRulesNoticePausesOrOffersTheWayDown() {
        val hold = TeamRulesInfo(isHold = true, owner = null, contact = "ops@example.com", ceiling = null, issues = listOf("Line 3 is not valid."), rows = emptyList())
        val paused = ChatTeamRulesNotice.make(hold, RuntimeModeChoice.FullAccess, release)!!
        assertNull(paused.switchTo, "A paused machine has no way down")
        val limited = TeamRulesInfo(isHold = false, owner = "Acme", contact = null, ceiling = RuntimeModeChoice.AutoAcceptEdits, issues = emptyList(), rows = emptyList())
        val over = ChatTeamRulesNotice.make(limited, RuntimeModeChoice.FullAccess, release)!!
        assertEquals(RuntimeModeChoice.AutoAcceptEdits, over.switchTo)
        assertEquals(release, over.thread)
        assertNull(ChatTeamRulesNotice.make(limited, RuntimeModeChoice.AutoAcceptEdits, release), "At the limit: nothing to say")
        assertNull(ChatTeamRulesNotice.make(limited, RuntimeModeChoice.FullAccess, null)?.switchTo, "Without a thread there is nothing to lower")
        assertNull(ChatTeamRulesNotice.make(null, RuntimeModeChoice.FullAccess, release))
    }

    @Test fun aThreadLineGoesBackToItsProjectsCoordinator() {
        val project = ProjectRef(studio, "specweave")
        val code = ChatKindLine.make(ChatTarget.Thread(release), "M4", "specweave", project, ProjectKind.Code)!!
        assertEquals(ChatTarget.Project(project), code.coordinator)
        val personal = ChatKindLine.make(ChatTarget.Thread(release), "M4", "Persi", project, ProjectKind.Personal)!!
        assertEquals(ChatTarget.Aide(project), personal.coordinator)
        val orphan = ChatKindLine.make(ChatTarget.Thread(release), "M4", null, null, null)!!
        assertNull(orphan.coordinator)
        assertNull(ChatKindLine.make(ChatTarget.Aide(project), "M4", null, null, null))
    }

    private class FakeSpeech : SpeechEngine {
        var stopped = false
        override suspend fun start(language: String, onEvent: (SpeechEvent) -> Unit) = Unit
        override fun stop() {
            stopped = true
        }
    }

    private fun TestScope.chat(speech: SpeechEngine = FakeSpeech(), scenario: FixtureScenario = FixtureScenario.Default): ChatViewModel {
        val engine = FixtureEngine(scenario, aideEnabled = true, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val model = AppModel(engine)
        return ViewModelProvider.create(store, viewModelFactory { initializer { ChatViewModel(model, ChatTarget.Thread(release), speech = { speech }) } })[ChatViewModel::class]
    }

    @Test fun theMicStopsWhenTheChatLeavesTheScreen() = runTest(dispatcher) {
        val speech = FakeSpeech()
        val vm = chat(speech)
        advanceUntilIdle()
        vm.toggleDictation(null)
        // Not until idle: the silence timer would end it on its own.
        runCurrent()
        assertTrue(vm.ui.value.isDictating)
        vm.stopDictation()
        runCurrent()
        assertFalse(vm.ui.value.isDictating)
        assertTrue(speech.stopped)
    }

    @Test fun archivingTheThreadLeavesTheChat() = runTest(dispatcher) {
        val vm = chat()
        advanceUntilIdle()
        vm.perform(ThreadAction.Archive)
        advanceUntilIdle()
        assertEquals(ChatEvent.Leave, vm.chatEvents.first())
    }

    @Test fun aSuggestionIsOfferedOnlyWhileTheFieldIsEmptyAndIdle() = runTest(dispatcher) {
        val vm = chat()
        advanceUntilIdle()
        val idle = vm.ui.value.copy(chat = vm.ui.value.chat.copy(promptSuggestion = "Run the tests", isRunning = false, isStale = false))
        assertEquals("Run the tests", idle.suggestion)
        assertNull(idle.copy(draft = "x").suggestion)
        assertNull(idle.copy(chat = idle.chat.copy(isRunning = true)).suggestion)
        assertNull(idle.copy(chat = idle.chat.copy(isStale = true)).suggestion)
        assertNull(idle.copy(savingModel = true).suggestion, "Blocked: no suggestion")
    }
}
