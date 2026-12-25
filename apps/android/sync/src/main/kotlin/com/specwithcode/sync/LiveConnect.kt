package com.specwithcode.sync

import com.specwithcode.transport.ConnectAuthorizer
import com.specwithcode.transport.ConnectConfig
import com.specwithcode.transport.ConnectEnvironment
import com.specwithcode.transport.ConnectError
import com.specwithcode.transport.CredentialStore
import com.specwithcode.transport.DpopKeyStore
import com.specwithcode.transport.HttpTransport
import com.specwithcode.transport.MachineRecord
import com.specwithcode.transport.MachineHttp
import com.specwithcode.transport.OkHttpTransport
import com.specwithcode.transport.RelayClient
import com.specwithcode.transport.TransportException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.logging.Level
import kotlin.coroutines.cancellation.CancellationException

/**
 * The signed-in Persi account. The app implements it with the hosted sign-in;
 * tests use a fake. [sessionToken] returns the short-lived relay JWT (template `studio-relay`).
 */
interface ConnectAccount {
    /** Whether a session is held. Read without network. */
    fun isSignedIn(): Boolean

    /** The signed-in person's email or name, when known. */
    fun accountLabel(): String? = null

    /** Opens the hosted sign-in. Throws when it fails or is cancelled. */
    suspend fun signIn()

    /** Signs in with one provider (`google`, `github`); accounts with one way in ignore it. */
    suspend fun signIn(provider: String) = signIn()

    /** The signed-in person's name, when the account has one. */
    fun displayName(): String? = null

    /**
     * Asks the account service whether the session is really over, after the relay refused it.
     * True only when it is; it then forgets the session. A failure to ask keeps the session.
     */
    suspend fun confirmSessionEnded(): Boolean = !isSignedIn()

    suspend fun signOut()

    /** A relay JWT for the current session; null when signed out. */
    suspend fun sessionToken(refresh: Boolean): String?
}

/** The pieces the engine needs to reach machines through the relay. */
class ConnectRuntime(
    val config: ConnectConfig,
    val account: ConnectAccount,
    keys: DpopKeyStore,
    credentials: CredentialStore,
    http: MachineHttp,
    /** Stable per install, so the relay can tell this phone apart and refuse it once removed. */
    val deviceId: String,
    clientLabel: String,
    transport: HttpTransport = OkHttpTransport(),
    /** What the relay is told about this phone for "Your phones" and notifications. */
    val device: ConnectDevice = ConnectDevice(label = clientLabel),
    /** The signed-in account's id, kept across restarts for checking pushes. */
    internal val subjects: ConnectSubjectStore = InMemoryConnectSubjectStore(),
    /** Runs after every sign-out, e.g. to clear the account's notifications. */
    private val onSignedOut: () -> Unit = {},
    /** Why the last session ended, kept across launches. */
    flags: ConnectFlagStore = InMemoryConnectFlagStore(),
) {
    /** A removal, a refused session and when each computer was last checked (`LiveConnectSession.kt`). */
    val session = ConnectSessionState(flags)

    internal fun signedOut() = runCatching { onSignedOut() }
    val relay = RelayClient(config, { account.sessionToken(it) }, keys, transport, deviceId = deviceId)
    val authorizer = ConnectAuthorizer(relay, credentials, http, deviceId, clientLabel)

    // Reading the account touches encrypted storage, so it is not done here, where the engine
    // may be built on the main thread. LiveEngine.start reads it first, on the engine lane.
    private val signedIn = MutableStateFlow(false)

    /** Whether Connect is signed in, for the account screen. */
    val isSignedInFlow: StateFlow<Boolean> = signedIn.asStateFlow()

    fun isSignedIn(): Boolean = signedIn.value

    internal fun refreshSignedIn() {
        signedIn.value = account.isSignedIn()
    }

    /** Push registration state (`LivePush.kt`); guarded by [registration]. */
    val push = PushRegistrationState()
}

/** Signs in to Connect, then lists the account's machines and connects to them. */
suspend fun LiveEngine.connectSignIn(provider: String? = null) {
    val runtime = connect ?: throw SyncError.SendBlocked("Persi remote access is not set up in this build.")
    if (provider == null) runtime.account.signIn() else runtime.account.signIn(provider)
    runtime.noteSignedIn()
    // Reading the account touches encrypted storage: never on the caller's (main) thread.
    withContext(Dispatchers.IO) {
        runtime.refreshSignedIn()
        runtime.relay.reset()
        refreshConnect(throwing = true)
    }
}

/**
 * Signs out of Connect and drops every Connect route and the session tokens bought through it.
 * Machines also paired directly reconnect over their direct routes. With [forgetMachines] (a
 * sign-out here, this phone removed, the account deleted) machines reached only through Connect
 * go from the phone with their cached projects and threads, as the iPhone's `forgetConnect`
 * does; a session that merely ended elsewhere keeps them listed until the next sign-in, as the
 * iPhone's does. Storage and Keystore work runs on [Dispatchers.IO], so the screen calling it
 * never blocks.
 */
suspend fun LiveEngine.connectSignOut(forgetMachines: Boolean = true) {
    val runtime = connect ?: return
    var connectOnly = emptyList<String>()
    runtime.noteSigningOut()
    val directRecords = try {
        // Stops notifications to this phone while the session can still say so, after any
        // refresh still applying its results; none applies after this.
        connectBeforeSignOut()
        val alsoDirect = withContext(engineDispatcher) {
            val withConnect = machines.values.filter { it.record.connectRoute != null }
            connectOnly = withConnect.filter { it.viaConnect }.map { it.environmentId }
            withConnect.filter { !it.viaConnect }.map { it.environmentId }
        }
        withContext(Dispatchers.IO) {
            runCatching { runtime.account.signOut() }
            runtime.refreshSignedIn()
            runtime.authorizer.forget(connectOnly + alsoDirect)
            runtime.relay.reset()
            runtime.relay.keys.reset()
            // The next sign-in records the Connect route again (refreshConnect).
            alsoDirect.associateWith { id -> runCatching { registry.update(id) { it.copy(connectRoute = null) } }.getOrNull() }
        }
    } finally {
        connectAfterSignOut()
        runtime.signedOut()
    }
    withContext(engineDispatcher) {
        // The proof key is gone; the next sign-in makes a new one with its own short ID.
        thisPhoneShortId = null
        for (id in connectOnly) machines[id]?.connection?.setActive(false)
        for ((id, saved) in directRecords) {
            val entry = machines[id] ?: continue
            entry.record = saved ?: entry.record.copy(connectRoute = null)
            entry.connection.update(entry.record)
            // Drops the Connect socket; the next attempt uses the direct routes only.
            entry.connection.reconnect()
        }
        publish()
    }
    if (forgetMachines) connectForgetAccountMachines()
}

/**
 * Lists the account's machines and adopts each one: the registry keeps its Connect route, and a
 * new machine gets a connection. Signed out, it does nothing. Returns false when the relay did
 * not list the machines, so the next return to the front asks again (the iPhone sets
 * `lastRefresh` only once `environments()` answered).
 */
suspend fun LiveEngine.refreshConnect(throwing: Boolean = false): Boolean {
    val runtime = connect ?: return true
    if (runtime.push.signingOut) return true
    runtime.refreshSignedIn()
    if (!runtime.isSignedIn()) {
        connectFinishEndedSession()
        withContext(engineDispatcher) { publish() }
        return true
    }
    runtime.session.flags.wasSignedIn = true
    val generation = runtime.push.generation
    val environments = try {
        runtime.relay.environments()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        syncLog.log(Level.INFO, "Connect machine list failed: ${e.message}")
        if (e is ConnectError.SignedOut || (e is TransportException.Connect && e.error is ConnectError.SignedOut)) runtime.refreshSignedIn()
        // Removed on another phone, or the session was revoked: finish signing out here.
        connectHandleRemoval(e)
        // Refused though the account may still hold the session: ask it before signing out.
        if (isSessionRefused(e)) connectSessionRejected()
        if (!runtime.isSignedIn()) connectFinishEndedSession()
        if (throwing) throw SyncError.wrap(e)
        return false
    }
    runtime.session.setNotice(null)
    // A sign-out or account deletion since the list was asked for: its machines stay gone.
    runtime.push.applyLock.withLock {
        if (generation != runtime.push.generation || runtime.push.signingOut || !runtime.account.isSignedIn()) return true
        applyConnectEnvironments(environments)
    }
    // A sign-in after a sign-out has a new proof key, so a new short ID.
    val shortId = loadThisPhoneShortId()
    withContext(engineDispatcher) {
        if (generation == runtime.push.generation) thisPhoneShortId = shortId
        publish()
    }
    // Listed in "Your phones" and, with a token, notified.
    connectRegisterThisPhone()
    // Offline rows say when the relay last checked; a computer it sees online connects now.
    refreshConnectStatuses(environments.map { it.environmentId })
    return true
}

/**
 * The session ended without a sign-out here (this phone removed on another one, or the session
 * revoked): finish signing out so nothing of that account stays. Does nothing once done.
 */
internal suspend fun LiveEngine.connectFinishEndedSession() {
    val runtime = connect ?: return
    if (runtime.push.signingOut) return
    // Asked before the sign-out drops this phone's key. Unanswered: finish on a later refresh.
    // One check at a time: a refresh overlapping one still waiting for the relay waits for its
    // answer, rather than reading the cleared flag as "nothing to ask" and signing out without one.
    val removed = runtime.session.endedCheck.withLock { connectSessionEnded() } ?: return
    // One step under the lock, so two refreshes that both see the session end sign out once.
    // There is a session to finish when this phone saved whose it was, or when the check above
    // found one ended (a sign-in whose registration never ran saved no account id).
    val claimed = runtime.push.applyLock.withLock {
        val held = runtime.push.userId != null || runtime.subjects.read() != null || runtime.session.sessionEndedElsewhere
        if (runtime.push.signingOut || !held) return@withLock false
        runtime.push.signingOut = true
        true
    }
    if (!claimed) return
    syncLog.log(Level.INFO, "The Connect session ended; signing out")
    // Claimed: finish even if the caller goes away, or nothing would clear the claim.
    withContext(NonCancellable) {
        // The relay refuses a removed phone's unregistration; it already dropped it.
        if (removed) connectForgetRegistration()
        // Removed from the account: nothing of it stays. A session that ended keeps its computers listed.
        connectSignOut(forgetMachines = removed)
    }
}

/**
 * Adds the account's computers and stops reaching removed ones through Connect (the iPhone's
 * `adoptConnectEnvironments`): a listed computer whose route changed reconnects on the new one,
 * and every saved Connect route the account no longer lists is dropped.
 */
private suspend fun LiveEngine.applyConnectEnvironments(environments: List<ConnectEnvironment>) {
    val listed = environments.map { it.environmentId }.toSet()
    for (environment in environments) {
        val route = ConnectAuthorizer.route(environment.endpoint) ?: continue
        val id = environment.environmentId
        // Under the machine's lock, so a Remove in progress finishes first (and the machine then
        // comes back whole) instead of dropping the live entry after the registry kept it.
        withContext(engineDispatcher) {
            machineLock(id).withLock {
                val changed = machines[id]?.let { it.record.connectRoute != route } ?: false
                val record = runCatching { registry.recordConnect(id, environment.label, route) }.getOrNull() ?: return@withLock
                adoptFromConnect(record, routeChanged = changed)
            }
        }
    }
    val unlisted = runCatching { registry.all() }.getOrDefault(emptyList())
        .filter { it.connectRoute != null && it.environmentId !in listed }
    for (record in unlisted) {
        withContext(engineDispatcher) { machineLock(record.environmentId).withLock { dropConnectRoute(record.environmentId) } }
    }
}

private suspend fun LiveEngine.adoptFromConnect(record: MachineRecord, routeChanged: Boolean) {
    val existing = machines[record.environmentId]
    if (existing == null) {
        addMachine(record)
        // The registry record replaced any removal mark, so the cache keeps its threads again.
        undismiss(record.environmentId)
    } else {
        // Local intent wins, even over a list asked for before a Disconnect here.
        val kept = record.copy(enabled = existing.record.enabled)
        existing.record = kept
        existing.connection.update(kept)
        existing.connection.setActive(isActive && kept.enabled)
        // The tunnel moved: the open socket is on the old one.
        if (routeChanged) existing.connection.reconnect()
    }
}

/**
 * The account no longer lists this computer. Reached only through Connect, it goes from the
 * phone; also paired directly, it keeps its direct routes and reconnects on them.
 */
private suspend fun LiveEngine.dropConnectRoute(environmentId: String) {
    val record = runCatching { registry.all() }.getOrDefault(emptyList()).firstOrNull { it.environmentId == environmentId } ?: return
    if (record.connectRoute == null) return
    if (record.routes.isEmpty()) {
        syncLog.log(Level.INFO, "The Connect account no longer lists $environmentId")
        runCatching { registry.remove(environmentId) }
        dismissFromFleet(environmentId)
        machines.remove(environmentId)?.close()
        runCatching { credentials.remove(environmentId) }
        sessions.machineRemoved(environmentId)
        return
    }
    val updated = runCatching { registry.update(environmentId) { it.copy(connectRoute = null) } }.getOrNull() ?: return
    val entry = machines[environmentId] ?: return
    val kept = updated.copy(enabled = entry.record.enabled)
    entry.record = kept
    entry.connection.update(kept)
    entry.connection.reconnect()
}
