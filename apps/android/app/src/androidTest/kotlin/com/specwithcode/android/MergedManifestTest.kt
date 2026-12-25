package com.specwithcode.android

import android.content.Context
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** The permissions the installed app actually holds, read from the merged manifest Android installed. */
@RunWith(AndroidJUnit4::class)
class MergedManifestTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun installedAppHoldsTheAudioSettingsPermissionForTheLiveVoicePath() {
        @Suppress("DEPRECATION")
        val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
        val requested = info.requestedPermissions.orEmpty().toList()
        assertTrue(requested.toString(), "android.permission.MODIFY_AUDIO_SETTINGS" in requested)
        // A normal permission: granted at install, never asked.
        assertEquals(
            PackageManager.PERMISSION_GRANTED,
            context.checkSelfPermission(android.Manifest.permission.MODIFY_AUDIO_SETTINGS),
        )
    }
}
