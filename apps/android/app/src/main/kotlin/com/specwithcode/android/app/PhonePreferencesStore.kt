package com.specwithcode.android.app

import android.content.Context
import androidx.core.content.edit
import com.specwithcode.sync.PhonePreferences

/**
 * This phone's small choices for the engine and the screens, as the iPhone keeps them in its
 * defaults: which machine a linked Persi opens on (`swc.aideSeats`), each project's default
 * coordinator, the last opened chat and the wide layout's coordinator column. Kept in their own
 * preferences file, never with credentials.
 */
class SharedPreferencesPhonePreferences(context: Context) : PhonePreferences {
    private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    override fun string(key: String): String? = prefs.getString(key, null)

    override fun setString(key: String, value: String?) = prefs.edit { if (value == null) remove(key) else putString(key, value) }

    private companion object {
        const val FILE = "phone"
    }
}

/**
 * Settings > Appearance > "Coordinator beside threads": on a wide window, the open thread's
 * coordinator stays in the column on the left. On until turned off, as on the iPhone.
 */
object CoordinatorBesideSetting {
    const val KEY = "swc.coordinatorBeside"

    fun read(preferences: PhonePreferences): Boolean = preferences.string(KEY)?.toBooleanStrictOrNull() ?: true

    fun write(preferences: PhonePreferences, on: Boolean) = preferences.setString(KEY, on.toString())
}

/**
 * The person hid the wide layout's column ("Hide sidebar", or "Thread only" beside a
 * coordinator). Remembered across launches, as the iPhone's `swc.sidebarCollapsed`; off until set.
 */
object SidebarCollapsedSetting {
    const val KEY = "swc.sidebarCollapsed"

    fun read(preferences: PhonePreferences): Boolean = preferences.string(KEY)?.toBooleanStrictOrNull() ?: false

    fun write(preferences: PhonePreferences, collapsed: Boolean) = preferences.setString(KEY, collapsed.toString())
}
