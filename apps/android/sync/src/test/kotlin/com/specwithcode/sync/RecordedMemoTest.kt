package com.specwithcode.sync

import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Voice and video memos (1810): the limits, and where the words come from. */
class RecordedMemoTest {
    private val analysis = RecordingAnalysis(answer = "It asks for notes.", request = "Write the notes.")

    @Test fun limitsFollowTheRecordingType() {
        assertEquals(10 * 1024 * 1024, RecordedMemo.limit(RecordedMemo.AUDIO_MIME))
        assertEquals(50 * 1024 * 1024, RecordedMemo.limit(RecordedMemo.VIDEO_MIME))
        assertEquals(50 * 1024 * 1024, RecordedMemo.limit(RecordedMemo.QUICKTIME_MIME))
        assertNull(RecordedMemo.refusal(1, RecordedMemo.AUDIO_MIME))
        assertNull(RecordedMemo.refusal(RecordedMemo.MAX_AUDIO_BYTES, RecordedMemo.AUDIO_MIME))
        assertEquals(RecordedMemo.TOO_LARGE, RecordedMemo.refusal(RecordedMemo.MAX_AUDIO_BYTES + 1, RecordedMemo.AUDIO_MIME))
        assertNull(RecordedMemo.refusal(RecordedMemo.MAX_AUDIO_BYTES + 1, RecordedMemo.VIDEO_MIME))
        assertEquals(RecordedMemo.TOO_LARGE, RecordedMemo.refusal(0, RecordedMemo.VIDEO_MIME))
        assertEquals(RecordedMemo.VIDEO_MIME, RecordedMemo.videoMime(true))
        assertEquals(RecordedMemo.QUICKTIME_MIME, RecordedMemo.videoMime(false))
        assertEquals(360, RecordedMemo.MAX_SECONDS)
    }

    @Test fun sizesReadAsPeopleSayThem() {
        assertEquals("512 bytes", RecordedMemo.sizeLabel(512))
        assertEquals("45 KB", RecordedMemo.sizeLabel(45_000))
        assertEquals("1.2 MB", RecordedMemo.sizeLabel(1_234_567))
    }

    @Test fun theWordsSayThisPhoneAndNeverAnotherDevice() {
        val words = listOf(RecordedMemo.ANALYZE_FOOTER, RecordedMemo.TRANSCRIBE_HERE, RecordedMemo.TRANSCRIBING_HERE, RecordedMemo.SENDING)
        assertTrue(words.none { "iPhone" in it || "Studio" in it })
        assertTrue("this phone" in RecordedMemo.ANALYZE_FOOTER)
    }

    @Test fun theComputersAnalysisIsReviewedFirst() = runTest {
        val statuses = mutableListOf<String>()
        val review = RecordedMemo.analyze(local = false, consent = true, remote = { analysis }, onDevice = { error("not needed") }, status = { statuses += it })
        assertEquals(RecordedMemo.Review(RecordedMemo.REVIEW, "Write the notes.", "It asks for notes."), review)
        assertEquals(listOf(RecordedMemo.SENDING), statuses)
    }

    @Test fun aFailedAnalysisFallsBackToThisPhone() = runTest {
        val statuses = mutableListOf<String>()
        val review = RecordedMemo.analyze(local = false, consent = true, remote = { error("Astra is busy") }, onDevice = { "Write the notes" }, status = { statuses += it })
        assertEquals(RecordedMemo.Review(RecordedMemo.ASTRA_UNAVAILABLE, "Write the notes", ""), review)
        assertEquals(listOf(RecordedMemo.SENDING, RecordedMemo.TRANSCRIBING_HERE), statuses)
    }

    @Test fun onDeviceOnlyNeverSendsAndNothingHeardSaysSo() = runTest {
        var sent = false
        val local = RecordedMemo.analyze(local = true, consent = false, remote = { sent = true; analysis }, onDevice = { "Hello" })
        assertEquals(RecordedMemo.Review(RecordedMemo.ON_DEVICE, "Hello", ""), local)
        assertTrue(!sent)
        val statuses = mutableListOf<String>()
        assertNull(RecordedMemo.analyze(local = true, consent = false, remote = { analysis }, onDevice = { null }, status = { statuses += it }))
        assertEquals(RecordedMemo.NO_TRANSCRIPT, statuses.last())
        // Without consent and not on-device, nothing happens.
        assertNull(RecordedMemo.analyze(local = false, consent = false, remote = { sent = true; analysis }, onDevice = { "x" }))
        assertTrue(!sent)
    }
}
