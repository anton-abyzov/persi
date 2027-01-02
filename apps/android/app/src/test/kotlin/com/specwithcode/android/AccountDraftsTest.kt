package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.app.AppSessionHolder
import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.ComposerDraftStore
import com.specwithcode.android.app.ConnectSignIn
import com.specwithcode.android.app.InMemorySettingsStore
import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import kotlin.coroutines.CoroutineContext
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Unsent text can hold pasted secrets: it leaves with the account and with its machine. */
@OptIn(ExperimentalCoroutinesApi::class)
class AccountDraftsTest {
    @get:Rule val folder = TemporaryFolder()

    private val dispatcher = StandardTestDispatcher()
    private val store = ViewModelStore()
    private val release = ChatTarget.Thread(ThreadRef("env-studio-mac", "t-release"))
    private val project = com.specwithcode.sync.ProjectRef("env-studio-mac", "proj-specweave")

    @Before fun setUp() = Dispatchers.setMain(dispatcher)

    @After fun tearDown() {
        store.clear()
        Dispatchers.resetMain()
    }

    private fun file() = folder.root.resolve("composer-drafts.json")

    private fun saved() = ComposerDraftStore(file()).load().drafts

    /** A signed-in account; [signedIn] ends elsewhere when set to false. */
    private class Account : ConnectSignIn {
        val signedIn = MutableStateFlow(true)
        var signOuts = 0
        override val isSignedIn: Boolean get() = signedIn.value
        override val accountLabel: String? get() = if (isSignedIn) "person@example.com" else null
        override val displayName: String? get() = if (isSignedIn) "Ada" else null
        override val signedInChanges = signedIn

        override suspend fun signIn(): Result<Unit> = Result.success(Unit).also { signedIn.value = true }

        override suspend fun signOut() {
            signOuts++
            signedIn.value = false
        }

        override suspend fun deleteAccount(): Result<Unit> {
            signedIn.value = false
            return Result.success(Unit)
        }
    }

    private fun TestScope.app(connect: ConnectSignIn): AppViewModel {
        val settings = InMemorySettingsStore()
        val holder = AppSessionHolder(settings, scopeFactory = { CoroutineScope(dispatcher) }, fixtureDelays = false)
        val app = ViewModelProvider.create(
            store,
            viewModelFactory { initializer { AppViewModel(holder, settings, connect, io = dispatcher, draftStore = ComposerDraftStore(file())) } },
        )[AppViewModel::class]
        advanceUntilIdle()
        app.composerDrafts.update(release) { it.copy(text = "token=abc123") }
        advanceUntilIdle()
        assertEquals(mapOf<ChatTarget, String>(release to "token=abc123"), saved(), "Written 300 ms after typing")
        return app
    }

    @Test fun signingOutForgetsEveryDraft() = runTest(dispatcher) {
        val app = app(Account())
        app.signOut()
        advanceUntilIdle()
        assertEquals("", app.composerDrafts[release].text)
        assertFalse(file().exists())
    }

    @Test fun deletingTheAccountForgetsEveryDraftAndTheName() = runTest(dispatcher) {
        val app = app(Account())
        assertEquals("Ada", app.signIn.value.displayName)
        var result: String? = "unset"
        app.deleteAccount { result = it }
        advanceUntilIdle()
        assertNull(result)
        assertNull(app.signIn.value.displayName)
        assertEquals("", app.composerDrafts[release].text)
        assertFalse(file().exists())
    }

    @Test fun beingRemovedElsewhereForgetsEveryDraft() = runTest(dispatcher) {
        val connect = Account()
        val app = app(connect)
        connect.signedIn.value = false
        advanceUntilIdle()
        assertEquals("", app.composerDrafts[release].text)
        assertFalse(file().exists())
    }

    /**
     * The app opens on a session that already ended: the account was never seen signed in, so
     * only the sign-out itself (the app graph's onSignedOut, with or without a screen) says so.
     */
    @Test fun aSessionEndedAtLaunchForgetsTheRestoredDrafts() = runTest(dispatcher) {
        val shared = ComposerDraftStore(file())
        shared.save(mapOf(release to "token=abc123"))
        val connect = Account().apply { signedIn.value = false }
        val app = ViewModelProvider.create(
            store,
            viewModelFactory { initializer { AppViewModel(AppSessionHolder(InMemorySettingsStore(), scopeFactory = { CoroutineScope(dispatcher) }, fixtureDelays = false), InMemorySettingsStore(), connect, io = dispatcher, draftStore = shared) } },
        )[AppViewModel::class]
        advanceUntilIdle()
        assertEquals("token=abc123", app.composerDrafts[release].text, "restored before the session's end is known")
        shared.forget()
        advanceUntilIdle()
        assertEquals("", app.composerDrafts[release].text)
        // Typing after the sign-out writes only the new words.
        val other = ChatTarget.Thread(ThreadRef("env-studio-mac", "t-other"))
        app.composerDrafts.update(other) { it.copy(text = "new words") }
        advanceUntilIdle()
        assertEquals(mapOf<ChatTarget, String>(other to "new words"), saved())
    }

    /**
     * The session ended before launch, and its sign-out (the app graph's onSignedOut, on the
     * engine's thread) lands while the view model is being built: after the drafts started over,
     * before the view model looked at the sign-out count. Here it runs at that very point, inside
     * the first read of the saved sign-in, with the main thread starting coroutines in place as
     * the phone's does.
     */
    @Test fun aSignOutThatFinishesWhileTheAppStartsNeverStopsLaterDraftsFromBeingSaved() = runTest(dispatcher) {
        Dispatchers.setMain(UnconfinedTestDispatcher(testScheduler))
        val inPlace = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) = block.run()
        }
        val shared = ComposerDraftStore(file())
        shared.save(mapOf(release to "token=abc123"))
        val connect = object : ConnectSignIn {
            var signedOut = false
            override val isSignedIn: Boolean
                get() {
                    if (!signedOut) shared.forget()
                    signedOut = true
                    return false
                }

            override suspend fun signIn(): Result<Unit> = Result.success(Unit)

            override suspend fun signOut() = Unit
        }
        val app = ViewModelProvider.create(
            store,
            viewModelFactory { initializer { AppViewModel(AppSessionHolder(InMemorySettingsStore(), scopeFactory = { CoroutineScope(dispatcher) }, fixtureDelays = false), InMemorySettingsStore(), connect, io = inPlace, draftStore = shared) } },
        )[AppViewModel::class]
        advanceUntilIdle()
        assertEquals(1, shared.forgets.value, "the sign-out ran while the view model was built")
        val other = ChatTarget.Thread(ThreadRef("env-studio-mac", "t-other"))
        app.composerDrafts.update(other) { it.copy(text = "new words") }
        advanceUntilIdle()
        assertEquals(mapOf<ChatTarget, String>(other to "new words"), saved(), "words typed after the sign-out are saved, and nothing from before it")
        assertEquals("", app.composerDrafts[release].text, "nothing from before the sign-out comes back")
    }

    @Test fun removingTheLastMachineForgetsItsDrafts() = runTest(dispatcher) {
        val app = app(Account())
        app.removeMachine("env-studio-mac")
        app.flushDrafts()
        advanceUntilIdle()
        assertEquals("", app.composerDrafts[release].text)
        assertFalse(file().exists())
    }

    @Test fun leavingSampleDataKeepsTheAccountSignedIn() = runTest(dispatcher) {
        val connect = Account()
        val app = app(connect)
        app.useSampleData()
        advanceUntilIdle()
        // What Settings' "Leave sample data" confirm runs (its onSampleData(false)).
        app.exitSampleData()
        advanceUntilIdle()
        assertEquals(0, connect.signOuts)
        assertTrue(app.signIn.value.signedIn)
        assertFalse(app.session.value.isSample)
        assertEquals(mapOf<ChatTarget, String>(release to "token=abc123"), saved(), "Real drafts survive a visit to sample data")
    }

    /** Words typed into New thread from Home, and words a failing start would put back, leave with the account however it ends. */
    @Test fun newThreadTextLeavesWithTheAccountOnEveryExit() = runTest(dispatcher) {
        fun check(exit: (AppViewModel, Account) -> Unit) {
            val connect = Account()
            val app = app(connect)
            app.newThreadDrafts.set(null, "password=hunter2")
            // A start sent before the exit, whose failure arrives after it.
            app.newThreadDrafts.set(project, "token=abc123")
            val pending = app.newThreadDrafts.send(project)
            exit(app, connect)
            advanceUntilIdle()
            app.newThreadDrafts.restore(project, "token=abc123", "Not sent", pending)
            assertEquals("", app.newThreadDrafts.text(null), "Home's New thread draft is gone")
            assertEquals("", app.newThreadDrafts.text(project), "a late failure puts nothing back")
            store.clear()
        }
        check { app, _ -> app.deleteAccount {} }
        check { _, connect -> connect.signedIn.value = false }
        check { app, _ -> app.signOut() }
    }
}
