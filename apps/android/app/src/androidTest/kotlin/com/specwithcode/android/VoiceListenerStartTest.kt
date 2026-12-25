package com.specwithcode.android

import android.Manifest
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.voice.AndroidVoiceListener
import com.specwithcode.android.app.voice.MemoStop
import com.specwithcode.android.app.voice.VoiceMemoRecorder
import com.specwithcode.android.app.voice.ScribeCapture
import com.specwithcode.sync.UtteranceRecorder
import com.specwithcode.sync.VoiceListenException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch

/** A phrase lets go of only what it opened: a refused start, or a cancel before a new turn listens. */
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

    /**
     * A Talk tap ends a turn and starts the next in one main-thread step: the cancelled phrase
     * lets its recognizer go then, and never the recognizer the next phrase just opened.
     */
    @Test
    fun aCancelledPhraseNeverClosesTheNextPhrasesRecognizer() {
        InstrumentationRegistry.getInstrumentation().uiAutomation
            .grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val listener = AndroidVoiceListener(context)
        listener.recognitionAvailable = { true }
        // The recognizer listens until it is cancelled.
        listener.startRecognizer = { _, _ -> }
        runBlocking {
            withContext(Dispatchers.Main) {
                val first = launch(start = CoroutineStart.UNDISPATCHED) { runCatching { listener.listen("en-US", emptyList()) } }
                first.cancel()
                val next = launch(start = CoroutineStart.UNDISPATCHED) { runCatching { listener.listen("en-US", emptyList()) } }
                delay(300)
                assertTrue("the next phrase's recognizer was closed by the cancelled one", listener.isOpen)
                next.cancel()
                delay(300)
                assertFalse("the cancelled phrase left its recognizer open", listener.isOpen)
            }
        }
    }

    /**
     * A Talk tap stops a voice memo, and the phrase waits for the memo's recorder to let go. A
     * cancel during that wait ends the phrase empty: no recognizer opens once the recorder is free.
     */
    @Test
    fun aCancelWhileAMemoLetsGoOpensNoRecognizer() {
        InstrumentationRegistry.getInstrumentation().uiAutomation
            .grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val listener = AndroidVoiceListener(context)
        listener.recognitionAvailable = { true }
        var starts = 0
        listener.startRecognizer = { _, _ -> starts += 1 }
        val letGo = CountDownLatch(1)
        val memo = object : VoiceMemoRecorder {
            override fun start(onLimit: () -> Unit): Boolean = true
            override fun stop(): ByteArray? = null
            override fun stopLater(): () -> ByteArray? = { letGo.await(); null }
            override fun discard() {}
        }
        runBlocking {
            withContext(Dispatchers.Main) {
                MemoStop.finish(memo, this@runBlocking, Dispatchers.IO) {}
                var heard: String? = null
                val phrase = launch(start = CoroutineStart.UNDISPATCHED) { heard = listener.listen("en-US", emptyList()) }
                listener.cancel()
                letGo.countDown()
                phrase.join()
                delay(300)
                assertEquals("", heard)
                assertEquals("a recognizer started for a cancelled phrase", 0, starts)
                assertFalse("the cancelled phrase left a recognizer open", listener.isOpen)
            }
        }
    }
}
