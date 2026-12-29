package com.specwithcode.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.ui.chat.showsImeWithHardKeyboard
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The composer gives focus freely only while a physical keyboard keeps the software one away.
 * Android's "Show on-screen keyboard" can keep it up, so the app must be able to read that
 * setting on the Android it targets; a refused read would quietly count it as off.
 */
@RunWith(AndroidJUnit4::class)
class HardwareKeyboardSettingTest {
    @Test fun showOnScreenKeyboardIsReadable() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assertNotNull("Show on-screen keyboard could not be read", showsImeWithHardKeyboard(context))
    }
}
