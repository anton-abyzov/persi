package com.specwithcode.android

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.specwithcode.android.ui.settings.SettingsScreen
import com.specwithcode.android.ui.settings.SettingsUi
import com.specwithcode.android.ui.theme.WeaveTheme
import com.specwithcode.sync.AppearancePreference
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** "Leave sample data" leaves sample data only; a Persi account stays signed in. */
@RunWith(AndroidJUnit4::class)
class LeaveSampleDataTest {
    @get:Rule val compose = createComposeRule()

    @Test fun confirmingLeavesSampleDataWithoutSigningOut() {
        val sampleData = mutableListOf<Boolean>()
        compose.setContent {
            WeaveTheme(appearance = AppearancePreference.System, dynamicColor = false) {
                SettingsScreen(
                    ui = SettingsUi(
                        appearance = AppearancePreference.System, dynamicColor = false, isSample = true, signedIn = true,
                        machines = emptyList(), versionName = "1.0", versionCode = 1,
                    ),
                    onBack = {}, onAppearance = {}, onDynamicColor = {},
                    onSampleData = { sampleData += it },
                    onMachines = {}, onLicenses = {},
                )
            }
        }
        compose.onNodeWithTag("settings.sampleData.leave").performScrollTo().performClick()
        compose.onNodeWithTag("settings.sampleData.leave.confirm").performClick()
        assertEquals(listOf(false), sampleData)
    }
}
