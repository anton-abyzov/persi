package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.ui.chat.ChatEvent
import com.specwithcode.android.ui.chat.ChatKindLine
import com.specwithcode.android.ui.chat.ChatRules
import com.specwithcode.android.ui.chat.ChatViewModel
import com.specwithcode.android.ui.chat.ComposerKey
import com.specwithcode.android.ui.chat.ComposerKeyAction
import com.specwithcode.android.ui.chat.ComposerRules
import com.specwithcode.android.ui.chat.followsAfterSend
import com.specwithcode.android.ui.chat.SpeechEngine
import com.specwithcode.android.ui.chat.SpeechEvent
import com.specwithcode.android.ui.chat.tailSignature
import com.specwithcode.android.ui.chat.toolLabel
import com.specwithcode.android.ui.chat.toolShownDetail
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.ProjectKind
import com.specwithcode.sync.ProjectRef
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

    /** As the iPhone's isNearBottom: a small drag up that hides no button still follows the send. */
    @Test fun aSendJustAboveTheEndFollowsAsTheButtonIsHidden() {
        assertTrue(followsAfterSend(following = false, nearBottom = true, composerFocused = true))
        assertFalse(followsAfterSend(following = false, nearBottom = false, composerFocused = true))
        assertTrue(followsAfterSend(following = true, nearBottom = true, composerFocused = true))
    }

    /**
     * The iPhone's hardware Return sends since #1987 (`ComposerBar.onKeyPress(.return)`), so plain
     * Enter now sends where it used to add a line; Ctrl or Meta+Enter still sends.
     */
    @Test fun enterAndCtrlOrMetaEnterSend() {
        fun action(shift: Boolean = false, ctrl: Boolean = false, alt: Boolean = false, meta: Boolean = false) =
            ComposerRules.keyAction(ComposerKey.Enter, shift, ctrl, alt, meta)
        assertEquals(ComposerKeyAction.Send, action(ctrl = true))
        assertEquals(ComposerKeyAction.Send, action(meta = true))
        assertEquals(ComposerKeyAction.Send, action(), "Plain hardware Enter sends")
        assertEquals(ComposerKeyAction.None, action(shift = true), "Shift+Enter adds a line")
        assertEquals(ComposerKeyAction.None, ComposerRules.keyAction(ComposerKey.Other, shift = false, ctrl = true, alt = false, meta = false))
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

    /** As the iPhone's `ToolRow` VoiceOver label: title, shown detail, capitalised state, no category. */
    @Test fun aToolRowReadsItsTitleDetailAndState() {
        val ok = Kind.Tool("Ran ls", "ls\nTool: shell", "terminal", ToolStatus.Completed)
        assertEquals("Ran ls, Done", toolLabel(ok, toolShownDetail(ok, expanded = false)))
        val failed = Kind.Tool("Ran tests", "Exit 1\nTool: shell", "terminal", ToolStatus.Failed)
        assertEquals("Ran tests, Exit 1, Failed", toolLabel(failed, toolShownDetail(failed, expanded = false)))
        val running = Kind.Tool("Searching", null, "magnifyingglass", ToolStatus.Running)
        assertEquals("Searching, Running", toolLabel(running, toolShownDetail(running, expanded = false)))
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

    /** As the iPhone's `ChatKindLine`: a glyph by kind, and a short form that leads with the project. */
    @Test fun theKindLineHasAGlyphAndAShortForm() {
        val project = ProjectRef(studio, "specweave")
        val coordinator = ChatKindLine.make(ChatTarget.Project(project), "M4", null, null, null)!!
        assertEquals(ChatKindLine.Kind.Coordinator, coordinator.kind)
        assertEquals("Coordinator · M4", coordinator.shortText)
        val code = ChatKindLine.make(ChatTarget.Thread(release), "M4", "specweave", project, ProjectKind.Code)!!
        assertEquals(ChatKindLine.Kind.Thread, code.kind)
        assertEquals("Thread in specweave", code.text)
        assertEquals("In specweave", code.shortText)
        val personal = ChatKindLine.make(ChatTarget.Thread(release), "M4", "Persi", project, ProjectKind.Personal)!!
        assertEquals("In Persi · M4", personal.shortText)
        val orphan = ChatKindLine.make(ChatTarget.Thread(release), "M4", null, null, null)!!
        assertEquals(ChatKindLine.Kind.Thread, orphan.kind)
        assertEquals("Thread", orphan.shortText)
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
