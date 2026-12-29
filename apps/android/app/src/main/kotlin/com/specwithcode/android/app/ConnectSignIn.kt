package com.specwithcode.android.app

import com.specwithcode.sync.ConnectAccount
import com.specwithcode.sync.LiveEngine
import com.specwithcode.sync.SyncError
import com.specwithcode.sync.connectSignIn
import com.specwithcode.sync.connectSignOut
import com.specwithcode.android.app.connect.ConnectSignInMethods
import com.specwithcode.sync.refreshConnect
import kotlinx.coroutines.flow.Flow
import kotlin.coroutines.cancellation.CancellationException

/**
 * Signs in to Persi. Screens only see this interface, injected through
 * [com.specwithcode.android.AppGraph]: [EngineConnectSignIn] in the app, fakes in tests.
 */
interface ConnectSignIn {
    /** Whether an account is signed in on this phone. */
    val isSignedIn: Boolean

    /** Runs the sign-in flow. Fails with a message the UI shows as is. */
    suspend fun signIn(): Result<Unit>

    suspend fun signOut()

    /** The signed-in person's email or name, when known. Touches encrypted storage. */
    val accountLabel: String? get() = null

    /** Changes when the session starts or ends, including when it ends elsewhere. */
    val signedInChanges: Flow<Boolean>? get() = null

    /** Deletes the Connect account, then signs out. Fails with a message the UI shows as is. */
    suspend fun deleteAccount(): Result<Unit> =
        Result.failure(IllegalStateException("Persi remote access is not set up in this build."))

    /** Signs in with one provider from [methods]. */
    suspend fun signIn(provider: String): Result<Unit> = signIn()

    /** The providers to offer, one button each; empty in a build without Persi. */
    val methods: List<String> get() = emptyList()

    /** The signed-in person's name, when the account has one. Touches encrypted storage. */
    val displayName: String? get() = null

    /** This phone was removed from the account and has not signed in again since. */
    val wasRemovedChanges: Flow<Boolean>? get() = null

    /** A sentence about the sign-in for the account screens, e.g. the relay refusing it. */
    val noticeChanges: Flow<String?>? get() = null

    /** Lists the account's computers again, so a session that ended elsewhere shows as signed out. */
    suspend fun refresh() = Unit
}

/** Signs in with the account service, then lists the account's computers and connects to them. */
class EngineConnectSignIn(private val account: ConnectAccount, private val engine: () -> LiveEngine) : ConnectSignIn {
    override val isSignedIn: Boolean get() = account.isSignedIn()

    override suspend fun signIn(): Result<Unit> =
        methods.firstOrNull()?.let { signIn(it) } ?: Result.failure(SyncError.SendBlocked("Persi remote access is not set up in this build."))

    override suspend fun signIn(provider: String): Result<Unit> = try {
        engine().connectSignIn(provider)
        Result.success(Unit)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Result.failure(SyncError.wrap(e))
    }

    override suspend fun signOut() = engine().connectSignOut()

    override val accountLabel: String? get() = account.accountLabel()

    override val signedInChanges: Flow<Boolean>? get() = engine().connect?.isSignedInFlow

    override val methods: List<String> get() = engine().connect?.let { ConnectSignInMethods.offered(it.config.oauthProviders) }.orEmpty()

    override val displayName: String? get() = account.displayName()

    override val wasRemovedChanges: Flow<Boolean>? get() = engine().connect?.session?.wasRemoved

    override val noticeChanges: Flow<String?>? get() = engine().connect?.session?.lastError

    override suspend fun refresh() {
        engine().refreshConnect()
    }

    override suspend fun deleteAccount(): Result<Unit> = try {
        engine().connectDeleteAccount()
        Result.success(Unit)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Result.failure(SyncError.wrap(e))
    }
}

/** For builds and tests without Persi. */
class ConnectSignInUnavailable : ConnectSignIn {
    override val isSignedIn: Boolean = false

    override suspend fun signIn(): Result<Unit> = Result.failure(
        IllegalStateException("Signing in with Persi isn't available yet. Connect with a QR code or link instead."),
    )

    override suspend fun signOut() = Unit
}
