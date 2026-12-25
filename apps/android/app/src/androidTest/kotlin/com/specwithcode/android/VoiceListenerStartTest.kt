package com.specwithcode.android

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.app.voice.AndroidVoiceListener
import com.specwithcode.android.app.voice.MemoStop
import com.specwithcode.android.app.voice.VoiceMemoRecorder
import com.specwithcode.android.app.voice.ScribeCapture
import com.specwithcode.sync.HeardText
import com.specwithcode.sync.UtteranceRecorder
import com.specwithcode.sync.VoiceListenException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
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

    /**
     * Round 3 disposition 6: a stopped memo still holds its recorder after Talk's wait for it.
     * No recognizer opens over it: the phrase is refused with the microphone-busy notice.
     */
    @Test
    fun aMemoThatDoesNotLetGoInTimeOpensNoRecognizer() {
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
                // The memo lets go in the end, also when a check fails, so the test always finishes.
                try {
                    val result = runCatching { withTimeout(4_000) { listener.listen("en-US", emptyList()) } }
                    val refusal = result.exceptionOrNull()
                    assertTrue("the phrase was not refused: $result", refusal is VoiceListenException)
                    assertEquals(VoiceListenException.Reason.MicrophoneBusy, (refusal as VoiceListenException).reason)
                    assertEquals("a recognizer started while the memo held the microphone", 0, starts)
                    assertFalse(listener.isOpen)
                } finally {
                    letGo.countDown()
                    listener.cancel()
                }
            }
        }
    }

    private val personal = listOf("Acme merger plan", "Payroll fix for Dana")

    /** What Talk hands the listener: the product's words, then Persi's seat and the person's titles. */
    private val talkHints = HeardText.listeningHints(listOf("Persi") + personal)

    private fun Intent.biasing(): List<String> = getStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS).orEmpty()

    /**
     * Round 4, R1: on a phone with only the system recognizer, which may use the network, the
     * intent it gets carries the product's words and none of the person's titles.
     */
    @Test
    fun theSystemRecognizerGetsNoPersonalTitles() {
        assumeTrue(Build.VERSION.SDK_INT >= 33)
        InstrumentationRegistry.getInstrumentation().uiAutomation
            .grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val listener = AndroidVoiceListener(context)
        listener.recognitionAvailable = { true }
        listener.onDeviceAvailable = { false }
        val intents = mutableListOf<Intent>()
        listener.startRecognizer = { _, intent -> intents += intent }
        runBlocking {
            withContext(Dispatchers.Main) {
                val phrase = launch(start = CoroutineStart.UNDISPATCHED) { runCatching { listener.listen("en-US", talkHints) } }
                delay(300)
                assertEquals(1, intents.size)
                val biasing = intents.single().biasing()
                assertTrue("the product's words are missing: $biasing", "Persi" in biasing && "SpecWeave" in biasing)
                for (title in personal) assertFalse("$title went to the system recognizer", title in biasing)
                phrase.cancel()
                delay(300)
                assertFalse(listener.isOpen)
            }
        }
    }

    /**
     * R1: the on-device recognizer hears the person's titles; when it lacks the language, the
     * retry with the system recognizer gets the product's words only.
     */
    @Test
    fun theRetryWithTheSystemRecognizerGetsNoPersonalTitles() {
        assumeTrue(Build.VERSION.SDK_INT >= 33)
        InstrumentationRegistry.getInstrumentation().uiAutomation
            .grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val listener = AndroidVoiceListener(context)
        listener.recognitionAvailable = { true }
        listener.onDeviceAvailable = { true }
        val kinds = mutableListOf<Boolean>()
        // The emulator has no on-device recognizer; a system one stands in for its handle.
        listener.createRecognizer = { onDevice -> kinds += onDevice; SpeechRecognizer.createSpeechRecognizer(context) }
        val intents = mutableListOf<Intent>()
        listener.startRecognizer = { _, intent -> intents += intent }
        runBlocking {
            withContext(Dispatchers.Main) {
                val phrase = launch(start = CoroutineStart.UNDISPATCHED) { runCatching { listener.listen("en-US", talkHints) } }
                delay(300)
                assertEquals(listOf(true), kinds)
                for (title in personal) assertTrue("$title did not reach the on-device recognizer", title in intents.single().biasing())
                listener.recognitionListener!!.onError(LANGUAGE_UNAVAILABLE)
                delay(300)
                assertEquals("the retry did not open the system recognizer", listOf(true, false), kinds)
                val retry = intents.last().biasing()
                assertTrue("the product's words are missing on the retry: $retry", "Persi" in retry)
                for (title in personal) assertFalse("$title went to the system recognizer on the retry", title in retry)
                phrase.cancel()
                delay(300)
                assertFalse(listener.isOpen)
            }
        }
    }

    private companion object {
        /** `SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE` (Android 12 and newer). */
        const val LANGUAGE_UNAVAILABLE = 13
    }
}
