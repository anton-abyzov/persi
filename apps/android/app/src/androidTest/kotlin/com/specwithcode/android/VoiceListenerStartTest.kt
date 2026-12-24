package com.specwithcode.android

import android.Manifest
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.voice.AndroidVoiceListener
import com.specwithcode.android.app.voice.ScribeCapture
import com.specwithcode.sync.UtteranceRecorder
import com.specwithcode.sync.VoiceListenException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/** A recognizer that throws as it starts closes everything the phrase opened. */
@RunWith(AndroidJUnit4::class)
class VoiceListenerStartTest {
    private val context: Context = ApplicationProvider.getApplicationContext()

    @Test
    fun aRecognizerThatThrowsAsItStartsLeavesNothingOpen() {
        InstrumentationRegistry.getInstrumentation().uiAutomation
            .grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        // With Scribe wanted the app opens its own capture first, where the phone has a microphone.
        val listener = AndroidVoiceListener(context, ScribeCapture(UtteranceRecorder()) { true })
        listener.recognitionAvailable = { true }
        listener.startRecognizer = { _, _ -> throw IllegalStateException("no recognition service") }
        runBlocking {
            withContext(Dispatchers.Main) {
                try {
                    listener.listen("en-US", emptyList())
                    fail("the phrase should be refused")
                } catch (e: VoiceListenException) {
                    assertEquals(VoiceListenException.Reason.Unavailable, e.reason)
                }
                assertFalse("the recognizer or the microphone capture stayed open", listener.isOpen)
            }
        }
    }
}
