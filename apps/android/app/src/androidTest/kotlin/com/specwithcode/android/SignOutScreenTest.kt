package com.specwithcode.android

import android.content.Context
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.AppSessionHolder
import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.ConnectSignIn
import com.specwithcode.android.app.InMemorySettingsStore
import com.specwithcode.android.app.PendingLiveEngine
import com.specwithcode.android.ui.theme.WeaveTheme
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.AppModel
import com.specwithcode.sync.AppearancePreference
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The app's own navigation when the account goes: [WelcomeReturn] as [AppNavHost] asks it. */
@RunWith(AndroidJUnit4::class)
class SignOutScreenTest {
    @get:Rule val compose = createComposeRule()

    private class Account : ConnectSignIn {
        val signedIn = MutableStateFlow(true)
        override val isSignedIn: Boolean get() = signedIn.value
        override val signedInChanges = signedIn
        override val methods = listOf("google")
        override suspend fun signIn(): Result<Unit> = Result.success(Unit).also { signedIn.value = true }
        override suspend fun signOut() {
            signedIn.value = false
        }
    }

    private class Engine(private val machines: List<MachineSummary>) : AppEngine by PendingLiveEngine() {
        override fun start(model: AppModel) = model.update { it.copy(isLoading = false, machines = machines) }
    }

    private val viaAccount = MachineSummary("env-mini", "Mini", MachineStatus.Connected, viaConnect = true)
    private val paired = MachineSummary("env-office", "Office", MachineStatus.Connected)
    private val account = Account()
    private lateinit var app: AppViewModel

    /** The notification question is a system dialog that would cover the screens. */
    @Before fun notificationsAlreadyAsked() {
        InstrumentationRegistry.getInstrumentation().targetContext
            .getSharedPreferences("agent_alerts", Context.MODE_PRIVATE).edit().putBoolean("permission_asked", true).commit()
    }

    private fun show(vararg machines: MachineSummary): AppModel {
        val settings = InMemorySettingsStore()
        val holder = AppSessionHolder(settings, liveEngine = { Engine(machines.toList()) })
        app = AppViewModel(holder, settings, account)
        compose.setContent {
            WeaveTheme(appearance = AppearancePreference.System, dynamicColor = false) { AppNavHost(app, "1.0", 1) }
        }
        waitFor("home.settings")
        // The app listens to the account on its own: a change before that would never be heard.
        compose.waitUntil(15_000) { account.signedIn.subscriptionCount.value > 0 }
        return holder.current.model
    }

    private fun waitFor(tag: String) =
        compose.waitUntil(15_000) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }

    /** Ends the session and waits until the screens know it: the app reads the sign-in off the main thread. */
    private fun endElsewhere() {
        account.signedIn.value = false
        compose.waitUntil(15_000) { !app.signIn.value.signedIn }
        compose.waitForIdle()
    }

    private fun signOutInSettings() {
        compose.onNodeWithTag("home.settings").performClick()
        waitFor("settings.signOut")
        compose.onNodeWithTag("settings.signOut").performScrollTo().performClick()
        compose.onNodeWithTag("settings.signOut.confirm").performClick()
        compose.waitUntil(15_000) { compose.onAllNodesWithTag("settings.signOut").fetchSemanticsNodes().isEmpty() }
    }

    @Test fun signingOutInSettingsShowsWelcomeOnceTheComputersGo() {
        val model = show(viaAccount)
        signOutInSettings()
        compose.onNodeWithTag("welcome.screen").assertDoesNotExist()
        model.update { it.copy(machines = emptyList()) }
        waitFor("welcome.screen")
    }

    @Test fun anAccountThatEndsElsewhereShowsWelcomeOnceTheComputersGo() {
        val model = show(viaAccount)
        endElsewhere()
        compose.onNodeWithTag("welcome.screen").assertDoesNotExist()
        model.update { it.copy(machines = emptyList()) }
        waitFor("welcome.screen")
    }

    @Test fun computersThatGoBeforeTheSignOutShowWelcomeToo() {
        val model = show(viaAccount)
        model.update { it.copy(machines = emptyList()) }
        compose.waitForIdle()
        compose.onNodeWithTag("welcome.screen").assertDoesNotExist()
        endElsewhere()
        waitFor("welcome.screen")
    }

    @Test fun aComputerPairedWithALinkKeepsHomeAfterTheSignOut() {
        val model = show(viaAccount, paired)
        endElsewhere()
        model.update { it.copy(machines = listOf(paired)) }
        compose.waitForIdle()
        compose.onNodeWithTag("home.settings").assertExists()
        compose.onNodeWithTag("welcome.screen").assertDoesNotExist()
    }
}
