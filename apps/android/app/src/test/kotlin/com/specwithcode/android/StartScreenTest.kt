package com.specwithcode.android

import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.app.AppSessionHolder
import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.ConnectSignInUnavailable
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.InMemorySettingsStore
import com.specwithcode.android.app.StartScreen
import com.specwithcode.sync.AppState
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.LiveEngine
import com.specwithcode.transport.InMemoryCredentialStore
import com.specwithcode.transport.MachineRegistry
import com.specwithcode.transport.MachineRoute
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals

/**
 * The first screen after a full restart, as the screens collect it from [AppViewModel.startScreens]:
 * the real view model over the real live engine, reading saved pairings as a restart does.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class StartScreenTest {
    private val main = Executors.newSingleThreadExecutor()
    private val lane = Executors.newSingleThreadExecutor()
    private val store = ViewModelStore()
    private val apps = mutableListOf<AppViewModel>()
    private val engines = mutableListOf<LiveEngine>()
    /** Holds the engine's lane until a test opens it. */
    private val gate = CountDownLatch(1)

    @Before fun setUp() = Dispatchers.setMain(main.asCoroutineDispatcher())

    @After fun tearDown() {
        // A test that failed early may have left the lane waiting.
        gate.countDown()
        try {
            // A view model's background reads come back to Main even when cancelled, so Main stays
            // until they have ended. A late one would fail whichever test runs next.
            val work = apps.map { it.viewModelScope.coroutineContext.job }
            store.clear()
            runBlocking { withTimeout(10_000) { work.joinAll() } }
            // On the engine's own lane: from here it could clear the machines while a publish reads
            // them, which fails the next test the same way.
            lane.submit { engines.forEach { it.shutdown() } }.get(10, TimeUnit.SECONDS)
        } finally {
            lane.shutdownNow()
            Dispatchers.resetMain()
            main.shutdownNow()
        }
    }

    private fun openApp(holder: AppSessionHolder, settings: InMemorySettingsStore): AppViewModel =
        ViewModelProvider.create(store, viewModelFactory { initializer { AppViewModel(holder, settings, ConnectSignInUnavailable(), io = Dispatchers.IO) } })[AppViewModel::class].also { apps += it }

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
     * Launches the app's view model over a live engine on [registry] and records every start the
     * screens would show, from the first frame until the start is chosen. With [engineFirst] the
     * engine reads the pairings before the screens ask; otherwise the engine's lane waits until
     * the saved sign-in is known, the order in which a paired phone used to see Welcome.
     */
    private fun startsAfterRestart(registry: MachineRegistry, engineFirst: Boolean = false): List<StartScreen> {
        lane.execute { gate.await() }
        if (engineFirst) gate.countDown()
        val settings = InMemorySettingsStore()
        val holder = AppSessionHolder(
            settings,
            liveEngine = { LiveEngine(registry, InMemoryCredentialStore(), "Test phone", engineDispatcher = lane.asCoroutineDispatcher()).also { engines += it } },
            scopeFactory = { CoroutineScope(SupervisorJob() + Dispatchers.Default) },
            fixtureDelays = false,
            initialMode = EngineMode.Live,
        )
        if (engineFirst) runBlocking { withTimeout(10_000) { holder.current.model.state.first { !it.isLoading || it.machines.isNotEmpty() } } }
        val app = openApp(holder, settings)
        val screens = app.startScreens(holder.current)
        return runBlocking {
            withTimeout(10_000) {
                val updates = async(Dispatchers.Default) { screens.updates.toList() }
                app.signIn.first { it.known }
                gate.countDown()
                listOf(screens.first) + updates.await()
            }
        }
    }

    @Test fun aPhonePairedByLinkOpensOnHomeAfterARestartWithoutAWelcomeFirst() {
        val starts = startsAfterRestart(restartedRegistry(pairings = 1))
        // The screens compose before the engine has read the saved pairings off the phone.
        assertEquals(StartScreen.Waiting, starts.first(), "$starts")
        assertEquals(listOf(StartScreen.Waiting, StartScreen.Home), starts.distinct(), "never Welcome on the way: $starts")
    }

    @Test fun pairingsAlreadyReadOpenOnHomeOnceTheSignInIsKnown() {
        val starts = startsAfterRestart(restartedRegistry(pairings = 1), engineFirst = true)
        assertEquals(StartScreen.Home, starts.last(), "$starts")
        assertEquals(false, StartScreen.Welcome in starts, "$starts")
    }

    @Test fun aPhoneWithNothingPairedOpensOnWelcomeOnceTheSavedStateIsRead() {
        val starts = startsAfterRestart(restartedRegistry(pairings = 0))
        assertEquals(listOf(StartScreen.Waiting, StartScreen.Welcome), starts.distinct(), "$starts")
    }

    @Test fun sampleDataStartsOnHomeAtOnceAndAChosenStartIsFinal() {
        val settings = InMemorySettingsStore()
        val holder = AppSessionHolder(settings, scopeFactory = { CoroutineScope(SupervisorJob() + Dispatchers.Default) }, fixtureDelays = false, initialMode = EngineMode.Sample(FixtureScenario.Default))
        val app = openApp(holder, settings)
        val screens = app.startScreens(holder.current)
        assertEquals(StartScreen.Home, screens.first)
        // Nothing after the first frame can send the session back to Welcome.
        assertEquals(emptyList(), runBlocking { withTimeout(10_000) { screens.updates.toList() } })
    }

    @Test fun theRuleWaitsForTheSignInAndTheRestoredMachines() {
        val loading = AppState()
        assertEquals(StartScreen.Home, AppViewModel.startScreen(loading, isSample = true, signedIn = false, signInKnown = false))
        assertEquals(StartScreen.Home, AppViewModel.startScreen(loading, isSample = false, signedIn = true, signInKnown = true))
        assertEquals(StartScreen.Waiting, AppViewModel.startScreen(loading, isSample = false, signedIn = false, signInKnown = true))
        assertEquals(StartScreen.Waiting, AppViewModel.startScreen(AppState(isLoading = false), isSample = false, signedIn = false, signInKnown = false))
    }
}
