package com.specwithcode.android

import com.specwithcode.android.app.voice.AudioRelease
import com.specwithcode.android.app.voice.MemoStop
import com.specwithcode.android.app.voice.VoiceMemoRecorder
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * Stopping the microphone never waits on the main thread (review round 2, R9): a memo lets the
 * recorder go at once and reads its file elsewhere, and live audio releases run on their own
 * worker, in order.
 */
class MemoStopTest {
    private class SlowRecorder : VoiceMemoRecorder {
        var recording = true
        var slowOn: Thread? = null

        override fun start(onLimit: () -> Unit): Boolean = true
        override fun stop(): ByteArray? = fail("the whole stop, file read included, ran on the calling thread")
        override fun stopLater(): () -> ByteArray? {
            recording = false
            return {
                slowOn = Thread.currentThread()
                ByteArray(48_000)
            }
        }

        override fun discard() {}
    }

    @Test fun aMemoLetsTheMicrophoneGoAtOnceAndReadsItsFileOffTheMainThread() = runTest {
        val main = Thread.currentThread()
        val recorder = SlowRecorder()
        val io = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        var selected: ByteArray? = null
        MemoStop.finish(recorder, this, io) { selected = it }
        assertFalse(recorder.recording, "the recorder was not let go at once")
        assertNull(recorder.slowOn, "the slow part ran before the stop returned")
        var waited = 0
        while (selected == null && waited < 2_000) {
            Thread.sleep(5)
            runCurrent()
            waited += 5
        }
        assertEquals(48_000, selected?.size)
        assertNotNull(recorder.slowOn)
        assertNotEquals(main, recorder.slowOn, "the file was read on the main thread")
        io.close()
    }

    /**
     * A rotation or theme change stops the recording and disposes the sheet in one main-thread
     * message, so the sheet's scope is cancelled before anything it launched starts. The recorder
     * must still be stopped, released and its file deleted.
     */
    @Test fun aMemoStopsTheRecorderEvenWhenTheSheetGoesAwayFirst() {
        val recorder = SlowRecorder()
        val io = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
        val gone = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Job().apply { cancel() })
        var selected = false
        MemoStop.finish(recorder, gone, io) { selected = true }
        var waited = 0
        while (recorder.slowOn == null && waited < 2_000) {
            Thread.sleep(5)
            waited += 5
        }
        assertNotNull(recorder.slowOn, "the recorder was never stopped after the sheet went away")
        assertFalse(selected, "a closed sheet was handed the recording")
        io.close()
    }

    @Test fun liveAudioReleasesRunOffTheCallingThreadInOrder() {
        val caller = Thread.currentThread()
        val order = mutableListOf<Int>()
        val threads = mutableListOf<Thread>()
        val gate = CountDownLatch(1)
        AudioRelease.later {
            gate.await(1, TimeUnit.SECONDS)
            synchronized(order) { order += 1; threads += Thread.currentThread() }
        }
        AudioRelease.later { synchronized(order) { order += 2; threads += Thread.currentThread() } }
        // The caller went on while the first release still waits.
        assertTrue(synchronized(order) { order.isEmpty() })
        gate.countDown()
        AudioRelease.await(1_000)
        assertEquals(listOf(1, 2), synchronized(order) { order.toList() })
        assertTrue(threads.none { it == caller })
    }
}
