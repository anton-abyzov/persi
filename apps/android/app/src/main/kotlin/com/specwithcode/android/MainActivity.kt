package com.specwithcode.android

import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.fillMaxSize
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.core.content.edit
import android.widget.Toast
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalUriHandler
import com.specwithcode.android.ui.components.SafeUriHandler
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.specwithcode.android.app.AppSessionHolder
import com.specwithcode.android.app.AppViewModel
import com.specwithcode.android.app.ComposerDraftStore
import com.specwithcode.android.app.DeviceLabel
import com.specwithcode.android.app.SettingsHandoffJournal
import com.specwithcode.android.app.ConnectSignIn
import com.specwithcode.android.app.ConnectivityWatcher
import com.specwithcode.android.app.EngineConnectSignIn
import com.specwithcode.android.app.connect.ClerkConnectAccount
import com.specwithcode.android.app.connect.ConnectAuthFlow
import com.specwithcode.android.app.secure.DataStoreSealedValueFile
import com.specwithcode.android.app.secure.KeystoreCredentialStore
import com.specwithcode.android.app.secure.KeystoreDpopKeyStore
import com.specwithcode.android.app.secure.KeystoreSecretBox
import com.specwithcode.android.app.secure.SecureValues
import com.specwithcode.android.push.AgentAlerts
import com.specwithcode.android.push.AlertSync
import com.specwithcode.android.push.FirebasePush
import com.specwithcode.android.push.ForegroundThread
import com.specwithcode.sync.ConnectDevice
import com.specwithcode.sync.ConnectRuntime
import com.specwithcode.sync.ConnectSubjectStore
import com.specwithcode.sync.LiveEngine
import com.specwithcode.transport.ConnectConfig
import com.specwithcode.transport.CredentialStore
import com.specwithcode.transport.MachineHttp
import com.specwithcode.transport.MachineRegistry
import com.specwithcode.transport.PhoneUserAgent
import com.specwithcode.transport.phoneIdentityHint
import java.io.File
import java.util.UUID
import com.specwithcode.android.app.EngineMode
import com.specwithcode.android.app.SharedPreferencesSettingsStore
import com.specwithcode.android.app.SettingsStore
import com.specwithcode.android.ui.theme.WeaveTheme
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.FixtureLinkedState
import com.specwithcode.sync.FleetCache

/** App-wide objects: secure storage, the live engine, Connect sign-in and the session holder. */
class AppGraph(context: Context) {
    private val appContext = context.applicationContext
    val settings: SettingsStore = SharedPreferencesSettingsStore(appContext)

    /** Credentials and the Connect session, sealed with a Keystore key, in a file kept out of backups. */
    private val secureValues = SecureValues(DataStoreSealedValueFile(appContext), KeystoreSecretBox("specwithcode_credentials"))
    val credentials: CredentialStore = KeystoreCredentialStore(secureValues)

    /** Opens the sealed values on a background thread, so no screen waits on disk or the Keystore. */
    fun warmUp() {
        Thread({ runCatching { secureValues.warm() } }, "secure-warmup").start()
    }
    val registry = MachineRegistry(File(appContext.filesDir, "machines.json"))

    /** Unsent chat text, kept out of backups as it can hold pasted secrets. */
    val draftStore = ComposerDraftStore(File(appContext.noBackupFilesDir, "composer-drafts.json"))

    val connectConfig: ConnectConfig = ConnectConfig.resolve(
        BuildConfig.CONNECT_PUBLISHABLE_KEY,
        BuildConfig.CONNECT_RELAY_URL,
        BuildConfig.CONNECT_JWT_TEMPLATE,
        BuildConfig.CONNECT_OAUTH_PROVIDERS,
    )

    /** The name computers list this phone by: the one chosen in Settings, else the model. */
    private val clientLabel: String = DeviceLabel.resolve(settings.deviceName, Build.MODEL)

    val account = ClerkConnectAccount(
        config = connectConfig,
        values = secureValues,
        browser = { url -> ConnectAuthFlow.open(appContext, url) },
        redirectUrl = ConnectAuthFlow.redirectUrl(BuildConfig.APPLICATION_ID),
    )

    private val http = MachineHttp()

    /** Persi's seat on this phone, coordinator defaults, the last opened chat and continuations in flight, shared by the engine and the screens. */
    val phonePreferences = com.specwithcode.android.app.SharedPreferencesPhonePreferences(appContext)

    /** One live engine for the app's lifetime; switching to sample data and back reuses it. */
    val liveEngine: LiveEngine by lazy {
        LiveEngine(
            registry = registry,
            credentials = credentials,
            clientLabel = clientLabel,
            http = http,
            fleetCache = FleetCache(File(appContext.noBackupFilesDir, "fleet")),
            handoffJournal = SettingsHandoffJournal(settings),
            connect = ConnectRuntime(
                config = connectConfig,
                account = account,
                keys = KeystoreDpopKeyStore(),
                credentials = credentials,
                http = http,
                deviceId = deviceId(appContext),
                clientLabel = clientLabel,
                device = ConnectDevice(
                    label = clientLabel,
                    androidApiLevel = Build.VERSION.SDK_INT,
                    appVersion = BuildConfig.VERSION_NAME,
                    bundleId = BuildConfig.APPLICATION_ID,
                    model = listOfNotNull(Build.MANUFACTURER?.replaceFirstChar { it.uppercase() }, Build.MODEL)
                        .filter { it.isNotBlank() }.distinct().joinToString(" ").ifBlank { null },
                    canReceivePushes = FirebasePush.configured,
                    phoneIdentity = phoneIdentity(appContext),
                ),
                subjects = PrefsSubjectStore(appContext),
                flags = com.specwithcode.android.app.connect.PrefsConnectFlagStore(appContext),
                onSignedOut = {
                    AgentAlerts.clearAll(appContext)
                    // Also with no screen open (this phone removed while in the background). An open
                    // app hears of it through the store and forgets the drafts in memory, and a save
                    // already on its way is refused.
                    draftStore.forget()
                },
            ),
            preferences = phonePreferences,
        )
    }

    val connect: ConnectSignIn = EngineConnectSignIn(account) { liveEngine }
    val sessions = AppSessionHolder(settings, liveEngine = { liveEngine })

    /** Retries dropped connections when the network changes. */
    val network = ConnectivityWatcher(appContext) { sessions.current.model.engine.networkChanged() }

    /** Clears alerts of threads opened, answered, resolved or no longer waiting. */
    val alerts = AlertSync(appContext, sessions.session)

    /** Talk to Persi: one voice turn at a time, kept going by the microphone service with the screen off. */
    val voice = com.specwithcode.android.app.voice.VoiceTalkHost(
        sessions = sessions.session,
        phonePreferences = phonePreferences,
        scope = kotlinx.coroutines.MainScope(),
        platform = { com.specwithcode.android.app.voice.AndroidVoicePlatform(appContext) },
        holds = sessions.holds,
    )

    /** The recorded memo sheet's recorder and on-device transcriber; instrumented tests swap in fakes. */
    var memoParts = com.specwithcode.android.ui.chat.MemoParts()

    /** The signed-in account's id, in the `connect` preferences that stay out of backups. */
    private class PrefsSubjectStore(context: Context) : ConnectSubjectStore {
        private val prefs = context.getSharedPreferences("connect", Context.MODE_PRIVATE)
        override fun read(): String? = prefs.getString("account_subject", null)
        override fun write(subject: String?) = prefs.edit { if (subject == null) remove("account_subject") else putString("account_subject", subject) }
    }

    private companion object {
        /** A random id for this install, so Connect can tell phones apart. Not a secret; kept out of backups. */
        fun deviceId(context: Context): String {
            val prefs = context.getSharedPreferences("connect", Context.MODE_PRIVATE)
            return prefs.getString("device_id", null) ?: UUID.randomUUID().toString().also {
                prefs.edit { putString("device_id", it) }
            }
        }

        /**
         * A hint shared by every install of this signed build on this phone, so "Your phones" shows a
         * reinstall as the same phone. Hashed from ANDROID_ID, which is scoped to the signing key,
         * user and device; null when it is unavailable. The deviceId above stays random.
         */
        fun phoneIdentity(context: Context): String? = phoneIdentityHint(
            runCatching { Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID) }.getOrNull(),
        )
    }
}

class SpecWithCodeApp : Application() {
    lateinit var graph: AppGraph
        private set

    override fun onCreate() {
        super.onCreate()
        PhoneUserAgent.install(BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE.toString())
        graph = AppGraph(this)
        graph.warmUp()
        graph.network.start()
        AgentAlerts.ensureChannel(this)
        graph.alerts.start()
        graph.voice.start()
        com.specwithcode.android.app.voice.VoiceTurnService.ensureChannel(this)
        // Also when the system starts the app for a push: the engine learns the current token
        // (or that notifications are off) without waiting for a screen.
        if (FirebasePush.configured) FirebasePush.refresh(this, graph.liveEngine)
    }
}

class MainActivity : ComponentActivity() {
    private val graph: AppGraph get() = (application as SpecWithCodeApp).graph

    private val app: AppViewModel by viewModels {
        viewModelFactory {
            initializer {
                AppViewModel(graph.sessions, graph.settings, graph.connect, draftStore = graph.draftStore, phonePreferences = graph.phonePreferences)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Screenshot and UI test runs (debug builds) start on sample data without changing the saved choice:
        // adb shell am start -n com.specwithcode.android/.MainActivity --es fixture default
        // Without the extra the app uses the live engine (or the sample data the person chose).
        // Debug builds only: any app can start this exported activity with extras.
        if (BuildConfig.DEBUG) {
            intent.getStringExtra(EXTRA_FIXTURE)?.let { raw ->
                val linked = FixtureLinkedState.fromRaw(intent.getStringExtra(EXTRA_LINKED))
                graph.sessions.switchTo(EngineMode.Sample(FixtureScenario.fromRaw(raw), linked), persist = false)
            }
        }
        if (savedInstanceState == null) handleLink(intent)
        setContent {
            val prefs by app.prefs.collectAsStateWithLifecycle()
            val system = LocalUriHandler.current
            val links = remember(system) {
                SafeUriHandler(system) { Toast.makeText(applicationContext, SafeUriHandler.FAILURE_MESSAGE, Toast.LENGTH_SHORT).show() }
            }
            val fixedKeyboard = remember { if (BuildConfig.DEBUG) com.specwithcode.android.ui.chat.ComposerFocusPolicy.fixedHardwareKeyboard(intent.getStringExtra(EXTRA_HARDWARE_KEYBOARD)) else null }
            CompositionLocalProvider(
                LocalUriHandler provides links,
                com.specwithcode.android.ui.voice.LocalTalk provides graph.voice,
                com.specwithcode.android.ui.chat.LocalMemoParts provides graph.memoParts,
                com.specwithcode.android.ui.chat.LocalFixedHardwareKeyboard provides fixedKeyboard,
            ) {
                WeaveTheme(appearance = prefs.appearance, dynamicColor = prefs.dynamicColor) {
                    androidx.compose.foundation.layout.Box(androidx.compose.ui.Modifier.fillMaxSize()) {
                        AppNavHost(app, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE, onPushPermission = ::refreshPush)
                        // A GPT-Live turn shows its panel over every screen.
                        com.specwithcode.android.ui.voice.LiveTalkPanel(
                            androidx.compose.ui.Modifier.align(androidx.compose.ui.Alignment.BottomCenter).navigationBarsPadding().imePadding(),
                        )
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleLink(intent)
    }

    /** A link, with where it came from: the launcher shortcut, a web page, or Recents reopening the app. */
    private fun handleLink(intent: Intent) {
        app.handleDeepLink(
            intent.dataString,
            fromShortcut = intent.component?.className == com.specwithcode.android.app.DeepLink.SHORTCUT_ACTIVITY,
            fromBrowser = intent.hasCategory(Intent.CATEGORY_BROWSABLE),
            fromHistory = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0,
        )
    }

    override fun onStart() {
        super.onStart()
        // Foreground: connect now, or cut a reconnect backoff short.
        graph.sessions.setActive(true)
        graph.alerts.foreground()
    }

    override fun onResume() {
        super.onResume()
        ConnectAuthFlow.appResumed()
        ForegroundThread.resumed = true
        // Notifications may have been switched on or off in system settings meanwhile.
        refreshPush()
    }

    override fun onPause() {
        ForegroundThread.resumed = false
        super.onPause()
    }

    private fun refreshPush() {
        if (FirebasePush.configured) FirebasePush.refresh(this, graph.liveEngine)
    }

    override fun onStop() {
        app.flushDrafts()
        graph.sessions.setActive(false)
        // A typed question has no Talk notification with Stop, so it ends when Persi leaves the screen.
        if (!isChangingConfigurations) graph.voice.leftFront()
        graph.alerts.background(isChangingConfigurations)
        super.onStop()
    }

    companion object {
        /** Starts the app on a sample scenario: `default`, `empty`, `running` or `long`. */
        const val EXTRA_FIXTURE = "fixture"

        /** With [EXTRA_FIXTURE]: how the sample linked project's machines look (`live`, `coordinator-away`, `auto-takeover`, `switched-off`). */
        const val EXTRA_LINKED = "linked"

        /**
         * `yes` or `no` fixes whether a hardware keyboard counts as attached, as the iPhone's
         * `-SWCHardwareKeyboard`: the composer takes focus by itself with one, and an emulator
         * reports its host keyboard as one, so a UI test says which case it means. Debug builds only.
         */
        const val EXTRA_HARDWARE_KEYBOARD = "hardwareKeyboard"
    }
}
