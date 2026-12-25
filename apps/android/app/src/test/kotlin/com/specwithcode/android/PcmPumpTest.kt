package com.specwithcode.android

import com.specwithcode.android.app.voice.PcmPump
import com.specwithcode.android.app.voice.PcmSink
import com.specwithcode.android.app.voice.PcmSource
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PcmPumpTest {
    private val events: MutableList<String> = Collections.synchronizedList(mutableListOf())

    /** A recognizer that stopped reading: the write blocks until the pipe is closed. */
    private inner class StuckSink : PcmSink {
        val writing = CountDownLatch(1)
        private val closed = CountDownLatch(1)
        override fun write(bytes: ByteArray, length: Int): Boolean {
            writing.countDown()
            closed.await()
            return false
        }
        override fun close() {
            events += "sink closed"
            closed.countDown()
        }
    }

    private inner class Microphone : PcmSource {
        private val stopped = CountDownLatch(1)
        val released = CountDownLatch(1)
        @Volatile var releasedOn: Thread? = null
        private var reads = 0
        override fun read(samples: ShortArray, count: Int): Int {
            if (reads++ == 0) return count
            stopped.await()
            return 0
        }
        override fun stop() {
            events += "source stopped"
            stopped.countDown()
        }
        override fun release() {
            events += "source released"
            releasedOn = Thread.currentThread()
            released.countDown()
        }
    }

    /** A recognizer whose close lets the blocked write fail and then takes a moment to return. */
    private inner class SlowClosingSink(private val microphone: Microphone) : PcmSink {
        val writing = CountDownLatch(1)
        private val closed = CountDownLatch(1)
        override fun write(bytes: ByteArray, length: Int): Boolean {
            writing.countDown()
            closed.await()
            return false
        }
        override fun close() {
            events += "sink closed"
            closed.countDown()
            // Time for the pump thread to finish its loop before stop() reaches the source.
            microphone.released.await(300, TimeUnit.MILLISECONDS)
        }
    }

    @Test
    fun thePumpReleasesTheMicrophoneOnlyAfterStopStoppedIt() {
        val microphone = Microphone()
        val sink = SlowClosingSink(microphone)
        val pump = PcmPump(microphone, sink, blockSize = 320) { _, _ -> }
        pump.start()
        assertTrue(sink.writing.await(5, TimeUnit.SECONDS))
        pump.stop()
        assertTrue("the pump never released the microphone", microphone.released.await(5, TimeUnit.SECONDS))
        assertEquals(listOf("sink closed", "source stopped", "source released"), events.toList())
    }

    @Test
    fun stopClosesThePipeFirstAndLeavesReleasingToThePumpThread() {
        val sink = StuckSink()
        val microphone = Microphone()
        val pump = PcmPump(microphone, sink, blockSize = 320) { _, _ -> }
        pump.start()
        assertTrue(sink.writing.await(5, TimeUnit.SECONDS))

        // Called on the main thread in the app: the blocked write must fail at once, not after a wait.
        pump.stop()
        // One snapshot under the list's lock: take(2) alone reads the size and copies apart, so
        // a release landing between them came back as a third element.
        assertEquals(listOf("sink closed", "source stopped"), synchronized(events) { events.toList() }.take(2))

        assertTrue("the pump never released the microphone", microphone.released.await(5, TimeUnit.SECONDS))
        assertNotEquals(Thread.currentThread(), microphone.releasedOn)
        assertEquals(listOf("sink closed", "source stopped", "source released"), events.toList())
    }

    /** A microphone whose read fails at once, as an `AudioRecord` that lost its input does. */
    private inner class FailingMicrophone : PcmSource {
        val released = CountDownLatch(1)
        override fun read(samples: ShortArray, count: Int): Int = -3
        override fun stop() { events += "source stopped" }
        override fun release() {
            events += "source released"
            released.countDown()
        }
    }

    /** A recognizer that closed its pipe first: every write fails. */
    private inner class ClosedSink : PcmSink {
        override fun write(bytes: ByteArray, length: Int) = false
        override fun close() { events += "sink closed" }
    }

    /** S7: the read fails first; the turn's later stop never stops the microphone the pump released. */
    @Test
    fun aFailedReadThenStopStopsAndReleasesTheMicrophoneOnce() {
        val microphone = FailingMicrophone()
        val pump = PcmPump(microphone, ClosedSink(), blockSize = 320) { _, _ -> }
        pump.start()
        assertTrue("the pump never released the microphone", microphone.released.await(5, TimeUnit.SECONDS))
        pump.stop()
        assertEquals(listOf("source stopped", "source released", "sink closed"), events.toList())
    }

    /** S7: the recognizer closed the pipe first; the later stop finds the microphone already let go. */
    @Test
    fun aClosedPipeThenStopStopsAndReleasesTheMicrophoneOnce() {
        val microphone = Microphone()
        val pump = PcmPump(microphone, ClosedSink(), blockSize = 320) { _, _ -> }
        pump.start()
        assertTrue("the pump never released the microphone", microphone.released.await(5, TimeUnit.SECONDS))
        pump.stop()
        assertEquals(listOf("source stopped", "source released", "sink closed"), events.toList())
    }
}
