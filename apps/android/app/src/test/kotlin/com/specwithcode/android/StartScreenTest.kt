package com.specwithcode.android

import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.StartScreen
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppState
import com.specwithcode.sync.LiveEngine
import com.specwithcode.transport.InMemoryCredentialStore
import com.specwithcode.transport.MachineRegistry
import com.specwithcode.transport.MachineRoute
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Test
import kotlin.test.assertEquals

/** The first screen after a full restart, decided from the state the live engine restores. */
class StartScreenTest {
    /** The saved pairings file after [pairings] pairings by link, read again as a restart does. */
    private fun restartedRegistry(pairings: Int): MachineRegistry {
        val dir = kotlin.io.path.createTempDirectory("start-screen").toFile().apply { deleteOnExit() }
        val file = File(dir, "machines.json")
        runBlocking {
            val before = MachineRegistry(file)
            repeat(pairings) { before.recordPairing("env-$it", "Mac $it", MachineRoute("http://127.0.0.1:9/", "ws://127.0.0.1:9/")) }
        }
        return MachineRegistry(file)
    }

    /**
     * Builds the live engine over [registry] as the app does at launch, and checks the start the
     * screens would pick on their first pass, before the engine's lane has run, then once the
     * engine has published what it restored.
     */
    private fun startScreens(registry: MachineRegistry, signedIn: Boolean = false): Pair<StartScreen, StartScreen> {
        val lane = Executors.newSingleThreadExecutor()
        val gate = CountDownLatch(1)
        lane.execute { gate.await() }
        val engine = LiveEngine(registry, InMemoryCredentialStore(), "Test phone", engineDispatcher = lane.asCoroutineDispatcher())
        try {
            val model = AppModel(engine)
            val first = AppViewModel.startScreen(model.value, isSample = false, signedIn = signedIn, signInKnown = true)
            gate.countDown()
            val restored = runBlocking { withTimeout(10_000) { model.state.first { !it.isLoading || it.machines.isNotEmpty() } } }
            return first to AppViewModel.startScreen(restored, isSample = false, signedIn = signedIn, signInKnown = true)
        } finally {
            gate.countDown()
            engine.shutdown()
            lane.shutdownNow()
        }
    }

    @Test fun aPhonePairedByLinkOpensOnHomeAfterARestartWithoutAWelcomeFirst() {
        // The screens compose before the engine has read the saved pairings off the phone.
        assertEquals(StartScreen.Waiting to StartScreen.Home, startScreens(restartedRegistry(pairings = 1)))
    }

    @Test fun aPhoneWithNothingPairedOpensOnWelcomeOnceTheSavedStateIsRead() {
        assertEquals(StartScreen.Waiting to StartScreen.Welcome, startScreens(restartedRegistry(pairings = 0)))
    }

    @Test fun sampleDataAndASavedSignInOpenOnHomeAndAnUnreadSignInWaits() {
        val loading = AppState()
        assertEquals(StartScreen.Home, AppViewModel.startScreen(loading, isSample = true, signedIn = false, signInKnown = false))
        assertEquals(StartScreen.Home, AppViewModel.startScreen(loading, isSample = false, signedIn = true, signInKnown = true))
        assertEquals(StartScreen.Waiting, AppViewModel.startScreen(AppState(isLoading = false), isSample = false, signedIn = false, signInKnown = false))
    }
}
