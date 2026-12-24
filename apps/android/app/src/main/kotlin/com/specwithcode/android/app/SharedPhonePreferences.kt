package com.specwithcode.android.app

import android.content.Context
import androidx.core.content.edit
import com.specwithcode.sync.PhonePreferences

/**
 * [PhonePreferences] on SharedPreferences: which machine Persi opens on, each project's default
 * coordinator, the last opened chat and personal continuations in flight. One file for the app,
 * so the engine and the screens read the same values.
 */
class SharedPhonePreferences(context: Context) : PhonePreferences {
    private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    override fun string(key: String): String? = prefs.getString(key, null)

    override fun setString(key: String, value: String?) = prefs.edit { if (value == null) remove(key) else putString(key, value) }

    companion object {
        const val FILE = "phone"
    }
}
