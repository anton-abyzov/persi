package com.specwithcode.android.app

import com.specwithcode.android.ui.newthread.NewThreadDrafts
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.specwithcode.sync.AppState
import com.specwithcode.sync.AppearancePreference
import com.specwithcode.sync.FixtureScenario
import com.specwithcode.sync.TimelineDetail
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.transformWhile
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

data class DisplayPrefs(val appearance: AppearancePreference, val dynamicColor: Boolean)

/** Settings that belong to this phone: its name on computers and the mic's language. */
data class PhonePrefs(val deviceName: String, val dictationLanguage: String)

data class SignInState(
    val signedIn: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
    /** False until the saved sign-in was read from storage, off the main thread. */
    val known: Boolean = true,
    /** The signed-in person's email or name, when known. */
    val accountLabel: String? = null,
    /** The signed-in person's name, when the account has one. */
    val displayName: String? = null,
    /** This phone was removed from the account; cleared by the next sign-in here. */
    val wasRemoved: Boolean = false,
    /** A sentence about the sign-in, e.g. the relay refusing it while it retries. */
    val notice: String? = null,
    /** The providers to offer, one button each; empty in a build without Persi. */
    val methods: List<String> = emptyList(),
    /** The provider whose sign-in is running. */
    val pendingMethod: String? = null,
    /** "Check again" is listing the account's computers. */
    val refreshing: Boolean = false,
)

/** App-wide state and actions: engine choice, appearance, Connect sign-in and deep links. */
class AppViewModel(
    private val holder: AppSessionHolder,
    private val settings: SettingsStore,
    private val connect: ConnectSignIn,
    /** Where sign-in state is read: it touches encrypted storage, so never the main thread. */
    private val io: CoroutineDispatcher = Dispatchers.IO,
    /** Where unsent chat text is saved; null keeps drafts in memory only. */
    draftStore: ComposerDraftStore? = null,
    /** This phone's Persi seat, coordinator defaults and last chat; null keeps them in memory. */
    phonePreferences: com.specwithcode.sync.PhonePreferences? = null,
) : ViewModel() {
    /** Where the live engine's screens keep this phone's choices; sample data uses its own, in memory. */
    val phonePreferences: com.specwithcode.sync.PhonePreferences = phonePreferences ?: com.specwithcode.sync.MemoryPhonePreferences()

    val session: StateFlow<AppSession> = holder.session

    private val mutablePrefs = MutableStateFlow(DisplayPrefs(settings.appearance, settings.dynamicColor))
    val prefs: StateFlow<DisplayPrefs> = mutablePrefs.asStateFlow()

    private val mutablePhone = MutableStateFlow(PhonePrefs(settings.deviceName, settings.dictationLanguage))
    val phone: StateFlow<PhonePrefs> = mutablePhone.asStateFlow()

    /** Saves the name computers list this phone by. It applies the next time the app opens. */
    fun setDeviceName(name: String) {
        val trimmed = name.take(DeviceLabel.MAXIMUM_LENGTH)
        settings.deviceName = trimmed.trim()
        mutablePhone.update { it.copy(deviceName = trimmed) }
    }

    fun setDictationLanguage(language: String) {
        settings.dictationLanguage = language
        mutablePhone.update { it.copy(dictationLanguage = language) }
    }

    /** The Show levels: the default here and in Settings, each thread's own from its chat menu. */
    val timelineDetail = TimelineDetailPrefs(settings)

    /** Models picked on this phone, for the model picker's Recent section. */
    val recentModels = RecentModels(settings)
    val newThreadDrafts = NewThreadDrafts()

    /** Every chat's unsent composer. Text is saved for real machines, never for sample data. */
    val composerDrafts = ComposerDrafts(draftStore, viewModelScope, io)

    /** Sends still going out of each chat, for Persi's seat watcher. */
    val sendsInFlight = SendsInFlight()

    private val mutableSignIn = MutableStateFlow(SignInState(known = false))
    val signIn: StateFlow<SignInState> = mutableSignIn.asStateFlow()

    init {
        // Read before the drafts below start over and note the count themselves: a sign-out that
        // lands in between is then still heard as one. Read after, it was missed, the drafts kept
        // the older count and every later save was refused.
        val forgetsSeen = draftStore?.forgets?.value
        // Drafts belong to the data they were written against: a new session starts them over.
        viewModelScope.launch { holder.session.collect { composerDrafts.reset(persist = !it.isSample) } }
        viewModelScope.launch {
            val signedIn = readSignedIn()
            mutableSignIn.update { it.copy(signedIn = signedIn, known = true, accountLabel = readAccountLabel(signedIn), displayName = readDisplayName(signedIn)) }
        }
        viewModelScope.launch {
            val methods = withContext(io) { runCatching { connect.methods }.getOrDefault(emptyList()) }
            mutableSignIn.update { it.copy(methods = methods) }
        }
        viewModelScope.launch {
            val changes = withContext(io) { connect.wasRemovedChanges } ?: return@launch
            changes.collect { removed -> mutableSignIn.update { it.copy(wasRemoved = removed) } }
        }
        viewModelScope.launch {
            val changes = withContext(io) { connect.noticeChanges } ?: return@launch
            changes.collect { notice -> mutableSignIn.update { it.copy(notice = notice) } }
        }
        // Every sign-out deletes the saved drafts (the app graph's onSignedOut), also one at launch
        // whose session ended before this screen saw it signed in: the drafts in memory go with them.
        draftStore?.let { store ->
            viewModelScope.launch { store.forgets.collect { if (it != forgetsSeen) forgetAccountDrafts() } }
        }
        // A session that ends elsewhere (this phone removed on another one) updates the screens.
        viewModelScope.launch {
            val changes = withContext(io) { connect.signedInChanges } ?: return@launch
            changes.drop(1).distinctUntilChanged().collect { signedIn ->
                // Signed out here or elsewhere (this phone removed): unsent text goes with the account.
                if (!signedIn) forgetAccountDrafts()
                if (!mutableSignIn.value.busy) refreshSignIn()
            }
        }
    }

    /**
     * Unsent text can hold pasted secrets, so every way out of an account (Sign out, account
     * deletion, a session that ended elsewhere) forgets all of it: every chat's composer and New
     * thread's words, and a failing start can no longer put its words back.
     */
    private fun forgetAccountDrafts() {
        newThreadDrafts.clear()
        composerDrafts.clearAll()
    }

    private suspend fun readAccountLabel(signedIn: Boolean): String? =
        if (signedIn) withContext(io) { runCatching { connect.accountLabel }.getOrNull() } else null

    private suspend fun readDisplayName(signedIn: Boolean): String? =
        if (signedIn) withContext(io) { runCatching { connect.displayName }.getOrNull() } else null

    /** Reads the sign-in again, e.g. after this phone was removed from the account. */
    fun refreshSignIn() {
        viewModelScope.launch {
            val signedIn = readSignedIn()
            mutableSignIn.update { it.copy(signedIn = signedIn, known = true, accountLabel = readAccountLabel(signedIn), displayName = readDisplayName(signedIn)) }
        }
    }

    /**
     * Lists the account's computers again ("Check again", and the account card on screen), so a
     * session that ended elsewhere turns into Sign in.
     */
    fun refreshAccount() {
        if (mutableSignIn.value.refreshing) return
        mutableSignIn.update { it.copy(refreshing = true) }
        viewModelScope.launch {
            runCatching { withContext(io) { connect.refresh() } }
            val signedIn = readSignedIn()
            mutableSignIn.update {
                it.copy(refreshing = false, signedIn = signedIn, accountLabel = readAccountLabel(signedIn), displayName = readDisplayName(signedIn))
            }
        }
    }

    /**
     * Deletes the Connect account, then signs out. [onResult] gets null on success, else the
     * reason to show; the person stays signed in when it fails.
     */
    fun deleteAccount(onResult: (String?) -> Unit) {
        if (mutableSignIn.value.busy) return
        mutableSignIn.update { it.copy(busy = true) }
        viewModelScope.launch {
            val result = connect.deleteAccount()
            if (result.isSuccess) forgetAccountDrafts()
            val signedIn = readSignedIn()
            mutableSignIn.update {
                it.copy(busy = false, signedIn = signedIn, accountLabel = readAccountLabel(signedIn), displayName = readDisplayName(signedIn))
            }
            onResult(result.exceptionOrNull()?.let { it.message ?: "The account could not be deleted. Try again." })
        }
    }

    private suspend fun readSignedIn(): Boolean = withContext(io) {
        // The screens read this phone's choices (Persi's machine, coordinator defaults, the last
        // chat) as they compose, and wait for sign-in first: load that file here, off the main thread.
        phonePreferences.string(com.specwithcode.sync.AideSeatStore.KEY)
        connect.isSignedIn
    }

    private val mutableDeepLink = MutableStateFlow<DeepLink?>(null)

    /** A link the app was opened with, waiting for navigation to handle it. */
    val pendingDeepLink: StateFlow<DeepLink?> = mutableDeepLink.asStateFlow()

    fun handleDeepLink(raw: String?, fromShortcut: Boolean = false, fromBrowser: Boolean = false, fromHistory: Boolean = false) {
        DeepLink.parse(raw)?.let { DeepLink.arrival(it, fromShortcut, fromBrowser, fromHistory) }?.let { mutableDeepLink.value = it }
    }

    fun consumeDeepLink() {
        mutableDeepLink.value = null
    }

    fun setAppearance(appearance: AppearancePreference) {
        settings.appearance = appearance
        holder.current.model.setAppearance(appearance)
        mutablePrefs.update { it.copy(appearance = appearance) }
    }

    fun setTimelineDetail(detail: TimelineDetail) = timelineDetail.setDefault(detail)

    fun setDynamicColor(enabled: Boolean) {
        settings.dynamicColor = enabled
        mutablePrefs.update { it.copy(dynamicColor = enabled) }
    }

    // Drafts belong to the data they were written against; switching drops them.
    fun useSampleData(scenario: FixtureScenario = FixtureScenario.Default) {
        newThreadDrafts.clear()
        holder.switchTo(EngineMode.Sample(scenario))
    }

    fun exitSampleData() {
        newThreadDrafts.clear()
        holder.switchTo(EngineMode.Live)
    }

    fun signIn() = signIn(null)

    /** Signs in with [provider], or the first offered one. */
    fun signIn(provider: String?) {
        if (mutableSignIn.value.busy) return
        mutableSignIn.update { it.copy(busy = true, error = null, pendingMethod = provider ?: it.methods.firstOrNull()) }
        viewModelScope.launch {
            val result = if (provider == null) connect.signIn() else connect.signIn(provider)
            val signedIn = readSignedIn()
            mutableSignIn.update {
                it.copy(
                    busy = false, signedIn = signedIn, error = result.exceptionOrNull()?.message, known = true,
                    accountLabel = readAccountLabel(signedIn), displayName = readDisplayName(signedIn), pendingMethod = null,
                )
            }
            // Signed in from sample data: show the account's real computers.
            if (result.isSuccess && holder.current.isSample) exitSampleData()
        }
    }

    fun clearSignInError() = mutableSignIn.update { it.copy(error = null) }

    /** Signs out of Connect and leaves sample data, back to the welcome screen. */
    fun signOut() {
        forgetAccountDrafts()
        viewModelScope.launch {
            connect.signOut()
            mutableSignIn.update { SignInState(signedIn = readSignedIn(), methods = it.methods, wasRemoved = it.wasRemoved) }
            if (holder.current.isSample) exitSampleData()
        }
    }

    /** Writes unsent chat text now, as the app leaves the foreground; drafts of machines no longer paired go. */
    fun flushDrafts() {
        composerDrafts.flush(holder.current.model.value.pairedMachineIds)
    }

    /** Unpairs a machine; its unsent drafts go too, even when it was the last one. */
    fun removeMachine(id: String) {
        holder.current.model.engine.removeMachine(id)
        composerDrafts.removeMachines(setOf(id))
    }

    /** Pauses this phone on each machine waiting to approve it, so each one offers Reconnect. */
    fun stopAsking(machineIds: List<String>) {
        val engine = holder.current.model.engine
        viewModelScope.launch {
            for (id in machineIds) runCatching { engine.setConnectionEnabled(false, id) }
        }
    }

    /**
     * The first screen of [session], chosen once: [StartScreens.first] for the first frame, then
     * [StartScreens.updates] until the saved sign-in and the saved pairings are read. Once it is
     * Home or Welcome it stays for the session's life, whatever the sign-in or machines do next.
     */
    fun startScreens(session: AppSession): StartScreens {
        val first = startScreen(session.model.value, session.isSample, signIn.value.signedIn, signIn.value.known)
        if (first != StartScreen.Waiting) return StartScreens(first, emptyFlow())
        val updates = combine(session.model.state, signIn) { state, sign -> startScreen(state, session.isSample, sign.signedIn, sign.known) }
            .transformWhile { start ->
                emit(start)
                start == StartScreen.Waiting
            }
        return StartScreens(first, updates)
    }

    companion object {
        /** Whether the app opens on the home screen rather than welcome. */
        fun startsAtHome(state: AppState, isSample: Boolean, signedIn: Boolean): Boolean =
            isSample || signedIn || state.machines.isNotEmpty()

        /**
         * The first screen of a session. The saved sign-in and the saved pairings are both read
         * off the main thread after the screens compose, so the start waits for them: until the
         * engine has published the machines it restored ([AppState.isLoading] with none listed),
         * an empty list says nothing yet. As on the iPhone, Welcome only shows once it is known
         * that nothing is paired.
         */
        fun startScreen(state: AppState, isSample: Boolean, signedIn: Boolean, signInKnown: Boolean): StartScreen = when {
            isSample -> StartScreen.Home
            !signInKnown -> StartScreen.Waiting
            startsAtHome(state, isSample = false, signedIn) -> StartScreen.Home
            state.isLoading -> StartScreen.Waiting
            else -> StartScreen.Welcome
        }
    }
}

/** What [AppViewModel.startScreen] opens with; [Waiting] shows the background alone. */
enum class StartScreen { Waiting, Welcome, Home }

/** A session's start: [first] until [updates] says otherwise; [updates] ends with Home or Welcome. */
class StartScreens(val first: StartScreen, val updates: Flow<StartScreen>)
