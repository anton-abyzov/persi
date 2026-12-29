package com.specwithcode.android.app.connect

import android.content.Context
import androidx.core.content.edit
import com.specwithcode.sync.ConnectFlagStore

/** The ways to sign in to Persi a build offers, one button each. Port of the iPhone's `ConnectSignInMethod`, without Apple. */
object ConnectSignInMethods {
    private val known = listOf("google", "github")

    /** The configured providers this app can use, in their order; never empty, so the screen always has a button. */
    fun offered(oauthProviders: List<String>): List<String> =
        oauthProviders.map { it.lowercase() }.filter { it in known }.distinct().ifEmpty { listOf("google") }

    fun title(provider: String): String = when (provider) {
        "github" -> "Continue with GitHub"
        else -> "Continue with Google"
    }
}

/** [ConnectFlagStore] in the `connect` preferences, which stay out of backups. */
class PrefsConnectFlagStore(context: Context) : ConnectFlagStore {
    private val prefs = context.getSharedPreferences("connect", Context.MODE_PRIVATE)

    override var wasRemoved: Boolean
        get() = prefs.getBoolean("phone_removed", false)
        set(value) = prefs.edit { putBoolean("phone_removed", value) }

    override var wasSignedIn: Boolean
        get() = prefs.getBoolean("was_signed_in", false)
        set(value) = prefs.edit { putBoolean("was_signed_in", value) }
}
