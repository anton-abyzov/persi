package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.app.ComposerDraftStore
import com.specwithcode.android.app.ComposerDrafts
import com.specwithcode.android.ui.chat.ChatViewModel
import com.specwithcode.android.ui.chat.FieldDraftSync
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.FixtureEngine
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.OutgoingImage
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Unsent composer words: kept across leaving a chat, a coordinator switch and the app ending (iOS ComposerDraftTests). */
@OptIn(ExperimentalCoroutinesApi::class)
class ComposerDraftsTest {
    @get:Rule val folder = TemporaryFolder()

    private val dispatcher = StandardTestDispatcher()
    private val viewModels = ViewModelStore()
    private val release = ChatTarget.Thread(ThreadRef("env-studio-mac", "t-release"))
    private val coordinator = ChatTarget.Project(ProjectRef("env-studio-mac", "specweave"))
    private val otherCoordinator = ChatTarget.Project(ProjectRef("env-travel-laptop", "specweave"))

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() {
        viewModels.clear()
        Dispatchers.resetMain()
    }

    private fun file() = folder.root.resolve("composer-drafts.json")

    /** Saves at once and restores in place: no scope, as a restart reads the file before any chat opens. */
    private fun live(): ComposerDrafts = ComposerDrafts(ComposerDraftStore(file())).also { it.reset(persist = true) }

    private fun photo(id: String) = OutgoingImage(id, "photo-$id.jpg", byteArrayOf(1), byteArrayOf(2))

    @Test fun draftSurvivesARestart() {
        live().update(release) { it.copy(text = "Ship it after the checks") }
        assertEquals("Ship it after the checks", live()[release].text)
    }

    @Test fun clearedDraftIsForgotten() {
        val drafts = live()
        drafts.update(release) { it.copy(text = "Typo") }
        drafts.update(release) { it.copy(text = "") }
        assertFalse(file().exists(), "Nothing left deletes the file")
        assertEquals("", live()[release].text)
    }

    @Test fun sampleDataWritesNothingAndKeepsTheSavedDrafts() {
        live().update(release) { it.copy(text = "Real words") }
        val drafts = live()
        drafts.reset(persist = false)
        assertEquals("", drafts[release].text, "Sample data starts empty")
        drafts.update(release) { it.copy(text = "Sample words") }
        drafts.flush(setOf("env-studio-mac"))
        drafts.reset(persist = true)
        assertEquals("Real words", drafts[release].text)
        val memoryOnly = ComposerDrafts()
        memoryOnly.reset(persist = true)
        memoryOnly.update(release) { it.copy(text = "Only here") }
        assertEquals("Only here", memoryOnly[release].text)
    }

    @Test fun longDraftsAreCapped() {
        live().update(release) { it.copy(text = "a".repeat(25_000)) }
        assertEquals(ComposerDraftStore.CHARACTER_LIMIT, live()[release].text.length)
    }

    @Test fun corruptDataLoadsNothing() {
        file().writeText("{not json")
        assertTrue(ComposerDraftStore(file()).load().drafts.isEmpty())
        assertEquals("", live()[release].text)
    }

    @Test fun restartKeepsTheNewestFiftyNewestFirst() {
        val drafts = live()
        val targets = (1..55).map { ChatTarget.Thread(ThreadRef("env-studio-mac", "t-$it")) }
        for ((index, target) in targets.withIndex()) drafts.update(target) { it.copy(text = "draft $index") }
        // Editing an older draft brings it to the front.
        drafts.update(targets[10]) { it.copy(text = "edited") }
        val saved = ComposerDraftStore(file()).load()
        assertEquals(ComposerDraftStore.CHAT_LIMIT, saved.recent.size)
        assertEquals(targets[10], saved.recent.first())
        assertEquals(targets[54], saved.recent[1])
        assertFalse(targets[0] in saved.drafts, "The oldest drafts drop off")
    }

    @Test fun unpairedMachineDraftsGoOnlyOnceTheListHasLoaded() {
        val drafts = live()
        val away = ChatTarget.Thread(ThreadRef("env-gone", "t-1"))
        drafts.update(release) { it.copy(text = "kept") }
        drafts.update(away) { it.copy(text = "from a removed machine") }
        drafts.flush(null)
        assertEquals("from a removed machine", drafts[away].text, "Machines still loading: everything stays")
        drafts.flush(setOf("env-studio-mac"))
        assertEquals("", drafts[away].text)
        assertEquals("kept", live()[release].text)
        assertEquals("", live()[away].text)
    }

    /** The account dropped the only computer: callers pass null while loading, so an empty list means none is left. */
    @Test fun noComputerLeftForgetsEveryDraft() {
        val drafts = live()
        drafts.update(release) { it.copy(text = "on a computer the account dropped") }
        drafts.flush(emptySet())
        assertEquals("", drafts[release].text)
        assertFalse(file().exists())
    }

    /** A sign-out deletes the file from its own thread: a save the composer queued before it must not write the words back. */
    @Test fun aSaveQueuedBeforeASignOutWritesNothing() = runTest(dispatcher) {
        val store = ComposerDraftStore(file())
        val drafts = ComposerDrafts(store, this, dispatcher).also { it.reset(persist = true) }
        advanceUntilIdle()
        drafts.update(release) { it.copy(text = "token=abc123") }
        drafts.flush()
        store.forget()
        advanceUntilIdle()
        assertFalse(file().exists())
        drafts.update(release) { it.copy(text = "token=abc123 and more") }
        advanceUntilIdle()
        assertFalse(file().exists(), "words from before the sign-out stay unsaved until the screen forgets them")
        drafts.clearAll()
        drafts.update(release) { it.copy(text = "after") }
        advanceUntilIdle()
        assertEquals("after", store.load().drafts[release])
    }

    @Test fun carryJoinsTheTextWithABlankLineAndAppendsThePhotos() {
        val drafts = ComposerDrafts()
        drafts.update(coordinator) { it.copy(text = "Plan the release", photos = listOf(photo("a"))) }
        drafts.update(otherCoordinator) { it.copy(text = "Already here", photos = listOf(photo("b"))) }
        drafts.carry(coordinator, otherCoordinator)
        assertEquals("Already here\n\nPlan the release", drafts[otherCoordinator].text)
        assertEquals(listOf("b", "a"), drafts[otherCoordinator].photos.map { it.id })
        assertEquals("", drafts[coordinator].text)
        assertTrue(drafts[coordinator].photos.isEmpty())
    }

    @Test fun textIsSavedThreeHundredMillisecondsAfterTheLastChange() = runTest(dispatcher) {
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        drafts.reset(persist = true)
        advanceUntilIdle()
        drafts.update(release) { it.copy(text = "S") }
        advanceTimeBy(200)
        drafts.update(release) { it.copy(text = "Ship") }
        advanceTimeBy(299)
        runCurrent()
        assertFalse(file().exists())
        advanceTimeBy(2)
        runCurrent()
        assertEquals("Ship", ComposerDraftStore(file()).load().drafts[release])
    }

    @Test fun stopWritesAPendingDraftAtOnce() = runTest(dispatcher) {
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        drafts.reset(persist = true)
        advanceUntilIdle()
        drafts.update(release) { it.copy(text = "Before the app ends") }
        drafts.flush(null)
        // The write goes to the disk dispatcher at once, not after the 300 ms debounce.
        runCurrent()
        assertEquals("Before the app ends", ComposerDraftStore(file()).load().drafts[release])
    }

    @Test fun wordsPhotosAndModelPicksOutliveTheChatScreen() = runTest(dispatcher) {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val model = AppModel(engine)
        val drafts = ComposerDrafts()
        fun open(): ChatViewModel =
            ViewModelProvider.create(viewModels, viewModelFactory { initializer { ChatViewModel(model, release, drafts = drafts) } })[ChatViewModel::class]
        val first = open()
        advanceUntilIdle()
        first.setDraft("Half a thought", edit = 7)
        first.addPhotos(listOf<suspend (Int) -> OutgoingImage>({ photo("a") }))
        advanceUntilIdle()
        // Back pops the screen and clears its view model.
        viewModels.clear()
        val second = open()
        advanceUntilIdle()
        assertEquals("Half a thought", second.ui.value.draft)
        assertEquals(7, second.ui.value.draftEdit, "The new field counts on from the last edit")
        assertEquals(listOf("a"), second.ui.value.photos.map { it.id })
        second.send()
        advanceUntilIdle()
        assertEquals("", drafts[release].text, "A sent draft is gone")
        assertTrue(drafts[release].photos.isEmpty())
    }
    @Test fun editingAChatBeforeTheSavedDraftsAreReadKeepsTheOthersOnDisk() = runTest(dispatcher) {
        val other = ChatTarget.Thread(ThreadRef("env-studio-mac", "t-other"))
        ComposerDraftStore(file()).save(mapOf(coordinator to "Plan the release", other to "Second thought"))
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        // A deep link opens a chat; the person types and leaves before the file is read.
        drafts.reset(persist = true)
        drafts.update(release) { it.copy(text = "hi") }
        drafts.flush(null)
        advanceUntilIdle()
        assertEquals("Plan the release", drafts[coordinator].text)
        assertEquals("hi", drafts[release].text)
        val saved = ComposerDraftStore(file()).load().drafts
        assertEquals(mapOf<ChatTarget, String>(release to "hi", coordinator to "Plan the release", other to "Second thought"), saved)
    }

    @Test fun aDraftClearedBeforeTheSavedDraftsAreReadStaysCleared() = runTest(dispatcher) {
        ComposerDraftStore(file()).save(mapOf(release to "Old words", coordinator to "Kept"))
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        drafts.reset(persist = true)
        drafts.update(release) { it.copy(text = "x") }
        drafts.update(release) { it.copy(text = "") }
        advanceUntilIdle()
        assertEquals("", drafts[release].text)
        assertEquals(mapOf<ChatTarget, String>(coordinator to "Kept"), ComposerDraftStore(file()).load().drafts)
    }

    @Test fun clearAllForgetsEveryDraftEvenOnSampleData() = runTest(dispatcher) {
        ComposerDraftStore(file()).save(mapOf(release to "A pasted secret"))
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        drafts.reset(persist = false)
        drafts.update(release) { it.copy(text = "Sample words") }
        drafts.clearAll()
        advanceUntilIdle()
        assertEquals("", drafts[release].text)
        assertFalse(file().exists())
    }

    /** A chat left open through a sign-out or a removal shows the cleared field, not the old account's words. */
    @Test fun anOpenFieldTakesAClearFromSignOutOrRemoval() = runTest(dispatcher) {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        val model = AppModel(engine)
        val drafts = ComposerDrafts()
        val vm = ViewModelProvider.create(viewModels, viewModelFactory { initializer { ChatViewModel(model, release, drafts = drafts) } })[ChatViewModel::class]
        advanceUntilIdle()
        for (clear in listOf<() -> Unit>({ drafts.clearAll() }, { drafts.removeMachines(setOf("env-studio-mac")) })) {
            // The open field has numbered its edits; the view model has seen the last one.
            val sync = FieldDraftSync(vm.ui.value.draftEdit)
            val edit = sync.nextEdit()
            vm.setDraft("token=abc", edit)
            advanceUntilIdle()
            assertEquals(null, sync.reconcile("token=abc", vm.ui.value.draft, vm.ui.value.draftEdit), "The echo of the typing")
            clear()
            advanceUntilIdle()
            assertEquals("", sync.reconcile("token=abc", vm.ui.value.draft, vm.ui.value.draftEdit))
            // The next keystroke starts a new draft instead of bringing the old words back.
            vm.setDraft("x", sync.nextEdit())
            advanceUntilIdle()
            assertEquals("x", drafts[release].text)
            vm.setDraft("", sync.nextEdit())
            advanceUntilIdle()
        }
    }

    @Test fun removingTheLastMachineForgetsItsDraftsOnDisk() = runTest(dispatcher) {
        val drafts = ComposerDrafts(ComposerDraftStore(file()), this, io = dispatcher)
        drafts.reset(persist = true)
        advanceUntilIdle()
        drafts.update(release) { it.copy(text = "On the only machine") }
        drafts.update(otherCoordinator) { it.copy(text = "Elsewhere") }
        advanceUntilIdle()
        drafts.removeMachines(setOf("env-studio-mac"))
        runCurrent()
        assertEquals("", drafts[release].text)
        assertEquals(mapOf<ChatTarget, String>(otherCoordinator to "Elsewhere"), ComposerDraftStore(file()).load().drafts)
    }
}
