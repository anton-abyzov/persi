package com.specwithcode.sync

import com.specwithcode.transport.ConnectEnvironmentStatus
import com.specwithcode.transport.ConnectError
import com.specwithcode.transport.MachineConnection
import com.specwithcode.transport.TransportException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.logging.Level
import kotlin.coroutines.cancellation.CancellationException

// Why this phone is signed out, a relay that refuses a session the account service still holds,
// and when the relay last checked each computer. Port of the iPhone's `LiveEngine+Connect.swift`
// (connectHandleRemoval, connectSessionEnded, connectSessionRejected, refreshConnectStatuses).

/** Two flags kept across launches; the app keeps them in its preferences, tests in memory. */
interface ConnectFlagStore {
    /** The relay said this phone was removed from the account; cleared by the next sign-in here. */
    var wasRemoved: Boolean

    /**
     * Signed in last time and not signed out here since. Finding the phone signed out anyway
     * means the session ended elsewhere, perhaps because it was removed from the account.
     */
    var wasSignedIn: Boolean
}

class InMemoryConnectFlagStore(
    @Volatile override var wasRemoved: Boolean = false,
    @Volatile override var wasSignedIn: Boolean = false,
) : ConnectFlagStore

/** The session state behind the account screens, owned by [ConnectRuntime]. */
class ConnectSessionState(internal val flags: ConnectFlagStore) {
    private val removed = MutableStateFlow(flags.wasRemoved)
    private val notice = MutableStateFlow<String?>(null)

    /** This phone was removed from the account and has not signed in again since. */
    val wasRemoved: StateFlow<Boolean> = removed.asStateFlow()

    /** A sentence for the account screens, e.g. [CONNECT_RELAY_REFUSED_MESSAGE]; null when all is well. */
    val lastError: StateFlow<String?> = notice.asStateFlow()

    internal fun setRemoved(value: Boolean) {
        flags.wasRemoved = value
        removed.value = value
    }

    internal fun setNotice(text: String?) {
        notice.value = text
    }

    /** When the relay last checked each computer; offline rows say so. */
    internal val checkedAt = ConcurrentHashMap<String, Instant>()

    @Volatile internal var handlingRemoval = false

    /** Held while the relay is asked whether a session that ended here was a removal ([connectSessionEnded]). */
    internal val endedCheck = Mutex()
    @Volatile internal var sessionEndedElsewhere = false
    @Volatile internal var rejectingSession = false

    /** Goes up with every sign-in and sign-out, so a refusal raised under an earlier session cannot end a newer one. */
    @Volatile internal var signInGeneration = 0
    @Volatile internal var lastRejectionRetry: Long? = null
    @Volatile internal var rejectionRetryJob: Job? = null

    /** When the account service last kept a session the relay refused, and under which sign-in. */
    @Volatile internal var lastUnconfirmed: Pair<Long, Int>? = null

    /** Computers refused for a session the account service still holds are retried at most this often. */
    @Volatile var rejectionRetryMillis: Long = REJECTION_RETRY_MILLIS

    /** A sign-in or sign-out makes pending refusal checks stale. */
    internal fun endRejectionHandling() {
        signInGeneration++
        rejectionRetryJob?.cancel()
        rejectionRetryJob = null
        lastRejectionRetry = null
        lastUnconfirmed = null
    }

    companion object {
        const val REJECTION_RETRY_MILLIS = 30_000L
    }
}

internal fun isConnectUnreachable(error: Throwable): Boolean =
    error is ConnectError.Unreachable || (error is TransportException.Connect && error.error is ConnectError.Unreachable)

/** The relay refused the account session even after a fresh token; not a removal. */
internal fun isSessionRefused(error: Throwable?): Boolean = when (error) {
    is ConnectError.Relay -> error.status == 401 && !error.isDeviceRemoved
    is TransportException.Connect -> isSessionRefused(error.error)
    else -> false
}

/** A sign-in here: forget why the last session ended. */
internal fun ConnectRuntime.noteSignedIn() {
    session.endRejectionHandling()
    session.setRemoved(false)
    session.flags.wasSignedIn = true
    session.sessionEndedElsewhere = false
    session.setNotice(null)
}

/** A sign-out on this phone (or one finishing a removal): nothing ended elsewhere. */
internal fun ConnectRuntime.noteSigningOut() {
    session.endRejectionHandling()
    session.flags.wasSignedIn = false
    session.sessionEndedElsewhere = false
    session.setNotice(null)
    session.checkedAt.clear()
}

/**
 * Found signed out without the person signing out here. A phone removed while it was idle comes
 * back to a session the removal ended, so ask the relay, by this phone's key alone, whether that
 * is why. Must run before the sign-out drops the key. True when removed, false when not or when
 * nothing needed asking, null when the relay could not be reached (asked again next time).
 */
internal suspend fun LiveEngine.connectSessionEnded(): Boolean? {
    val runtime = connect ?: return false
    val session = runtime.session
    if (session.flags.wasRemoved) return true
    if (!session.flags.wasSignedIn) return false
    // Cleared first, so a check cut off midway is not taken for a session still held. Callers
    // come one at a time ([ConnectSessionState.endedCheck]).
    session.flags.wasSignedIn = false
    session.sessionEndedElsewhere = true
    val removed = try {
        withContext(Dispatchers.IO) { runtime.relay.removalStatus() }
    } catch (e: CancellationException) {
        session.flags.wasSignedIn = true
        throw e
    } catch (e: Exception) {
        syncLog.log(Level.INFO, "Removal check failed: ${e.message}")
        if (isConnectUnreachable(e)) {
            session.flags.wasSignedIn = true
            return null
        }
        return false
    }
    if (removed && !session.flags.wasRemoved) {
        syncLog.log(Level.INFO, "This phone was removed from the Connect account while signed out")
        session.setRemoved(true)
    }
    return removed
}

/**
 * The relay refused this phone's session even after a fresh token, from the machine list or from
 * a computer reached through Persi. A refusal is only a guess (a relay key fetch that failed
 * reads the same), so the account service is asked first. Only when it confirms the session is
 * over is this phone signed out; otherwise it stays signed in, says so, and retries.
 */
internal suspend fun LiveEngine.connectSessionRejected() {
    val runtime = connect ?: return
    val session = runtime.session
    if (runtime.push.signingOut || session.handlingRemoval || session.flags.wasRemoved || session.rejectingSession) return
    if (!runtime.isSignedIn()) return
    session.rejectingSession = true
    try {
        val generation = session.signInGeneration
        val now = System.currentTimeMillis()
        // The account service kept this session moments ago: retry on schedule without asking again.
        val last = session.lastUnconfirmed
        if (last != null && last.second == generation && now - last.first < session.rejectionRetryMillis) {
            retryRejectedMachines()
            return
        }
        val ended = try {
            withContext(Dispatchers.IO) { runtime.account.confirmSessionEnded() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            false
        }
        // A sign-in or sign-out that finished meanwhile is newer than the refusal.
        if (generation != session.signInGeneration || runtime.push.signingOut || session.handlingRemoval || session.flags.wasRemoved) return
        if (!ended) {
            syncLog.log(Level.INFO, "Connect refused a session the account still holds; staying signed in")
            session.lastUnconfirmed = System.currentTimeMillis() to generation
            session.setNotice(CONNECT_RELAY_REFUSED_MESSAGE)
            retryRejectedMachines()
            return
        }
        syncLog.log(Level.INFO, "Connect session ended; showing signed out")
        session.endRejectionHandling()
        session.flags.wasSignedIn = true
        runtime.refreshSignedIn()
    } finally {
        session.rejectingSession = false
    }
    connectFinishEndedSession()
    withContext(engineDispatcher) { publish() }
}

/**
 * Drops the relay tokens and tries again the computers the relay refused, at most once per
 * [ConnectSessionState.rejectionRetryMillis]; a refusal inside the window waits for its end.
 */
internal suspend fun LiveEngine.retryRejectedMachines() {
    val runtime = connect ?: return
    val session = runtime.session
    val last = session.lastRejectionRetry
    if (last != null) {
        val wait = session.rejectionRetryMillis - (System.currentTimeMillis() - last)
        if (wait > 0) {
            if (session.rejectionRetryJob?.isActive == true) return
            session.rejectionRetryJob = scope.launch {
                delay(wait)
                session.rejectionRetryJob = null
                retryRejectedMachines()
            }
            return
        }
    }
    session.lastRejectionRetry = System.currentTimeMillis()
    runtime.relay.reset()
    withContext(engineDispatcher) {
        for (entry in machines.values) {
            val error = entry.status.lastError
            if (isSessionRefused(error) || LiveEngine.isSignedOut(error)) entry.connection.reconnect()
        }
    }
}

/**
 * Asks the relay how each listed computer is doing: an offline row then says when it was
 * checked, and a computer the relay sees online connects now instead of after its backoff.
 */
internal suspend fun LiveEngine.refreshConnectStatuses(ids: List<String>) {
    val runtime = connect ?: return
    if (ids.isEmpty()) return
    val results = coroutineScope {
        ids.map { id ->
            async(Dispatchers.IO) {
                id to try {
                    Result.success(runtime.relay.status(id))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Result.failure<ConnectEnvironmentStatus>(e)
                }
            }
        }.awaitAll()
    }
    results.firstNotNullOfOrNull { (_, result) -> result.exceptionOrNull()?.takeIf(::isRemoval) }?.let {
        connectHandleRemoval(it)
        return
    }
    withContext(engineDispatcher) {
        for ((id, result) in results) {
            val status = result.getOrNull() ?: continue
            runtime.session.checkedAt[id] = runCatching { Instant.parse(status.checkedAt) }.getOrNull() ?: Instant.now()
            val entry = machines[id] ?: continue
            if (status.isOnline && entry.record.enabled && entry.status.state != MachineConnection.State.CONNECTED) entry.connection.reconnect()
        }
        publish()
    }
}

private fun isRemoval(error: Throwable): Boolean = when (error) {
    is ConnectError -> error.isDeviceRemoved
    is TransportException.Connect -> error.error.isDeviceRemoved
    else -> false
}

/**
 * Whether coming back to the front lists the account's computers again: port of the iPhone's
 * `refreshConnectIfStale`. A minute after the last list, or at once the first time the account
 * is found signed out though the phone still shows it signed in (a dropped session).
 */
object ConnectForegroundRefresh {
    /** The iPhone's `refreshInterval`: 60 s. */
    const val INTERVAL_MILLIS = 60_000L

    /**
     * [accountSignedIn] is the account store read now; [shownSignedIn] is what the phone still
     * shows. [sessionDropped] is the iPhone's `connectSessionDropped` (see [sessionDropped]).
     */
    fun shouldRefresh(accountSignedIn: Boolean, shownSignedIn: Boolean, sessionDropped: Boolean, lastRefresh: Long?, now: Long): Boolean {
        val dropped = !accountSignedIn
        if (dropped && !sessionDropped) return false
        val firstNotice = dropped && shownSignedIn
        if (firstNotice) return true
        return lastRefresh == null || now - lastRefresh >= INTERVAL_MILLIS
    }

    /** Signed out of the account though the phone counted as signed in, and nobody signed out here. */
    fun sessionDropped(
        accountSignedIn: Boolean,
        signingOut: Boolean,
        handlingRemoval: Boolean,
        wasRemoved: Boolean,
        wasSignedIn: Boolean,
        shownSignedIn: Boolean,
    ): Boolean = !accountSignedIn && !signingOut && !handlingRemoval && !wasRemoved && (wasSignedIn || shownSignedIn)
}

/** The foreground's Connect check: lists the computers again when [ConnectForegroundRefresh] says so. */
internal fun LiveEngine.connectForegroundRefreshDue(lastRefresh: Long?, now: Long): Boolean {
    val runtime = connect ?: return false
    val accountSignedIn = runtime.account.isSignedIn()
    val shown = runtime.isSignedIn()
    val dropped = ConnectForegroundRefresh.sessionDropped(
        accountSignedIn = accountSignedIn,
        signingOut = runtime.push.signingOut,
        handlingRemoval = runtime.session.handlingRemoval,
        wasRemoved = runtime.session.flags.wasRemoved,
        wasSignedIn = runtime.session.flags.wasSignedIn,
        shownSignedIn = shown,
    )
    return ConnectForegroundRefresh.shouldRefresh(accountSignedIn, shown, dropped, lastRefresh, now)
}
