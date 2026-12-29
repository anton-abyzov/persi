package com.specwithcode.sync

import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.ReplyVoiceEdit
import com.specwithcode.wire.ReplyVoiceSettings
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The "Recorded memo" sheet's flow (1810) and the reply voice editor (1886), with fakes for the
 * computer and the on-device recognizer. Port of what the iOS `RecordedMemo` and
 * `ReplyVoiceEditor` views decide.
 */
class RecordedMemoFlowTest {
    private val analysis = RecordingAnalysis(answer = "It asks for notes.", request = "Write the notes.")

    private class Calls {
        val remote = mutableListOf<Triple<Int, String, Boolean>>()
        val onDevice = mutableListOf<String>()
        val sent = mutableListOf<String>()
    }

    private fun flow(
        calls: Calls,
        remote: (() -> RecordingAnalysis)? = null,
        local: String? = null,
        sendFails: Boolean = false,
    ) = RecordedMemoFlow(
        remote = { data, mime, consent ->
            calls.remote += Triple(data.size, mime, consent)
            remote?.invoke() ?: throw SyncError.SendBlocked("Try on-device transcription.")
        },
        onDevice = { _, mime -> calls.onDevice += mime; local },
        send = { words -> if (sendFails) throw SyncError.SendBlocked("lost") else calls.sent += words },
    )

    @Test fun aRecordingIsKeptOnlyAtASendableSize() {
        val memo = flow(Calls())
        memo.select(ByteArray(RecordedMemo.MAX_AUDIO_BYTES + 1), RecordedMemo.AUDIO_MIME)
        assertEquals(MemoSheetState.Stage.Choosing, memo.state.stage)
        assertEquals(RecordedMemo.TOO_LARGE, memo.state.status)
        memo.select(null, RecordedMemo.VIDEO_MIME)
        assertEquals(RecordedMemo.TOO_LARGE, memo.state.status)
        // A video may be larger than a voice memo.
        memo.select(ByteArray(RecordedMemo.MAX_AUDIO_BYTES + 1), RecordedMemo.VIDEO_MIME)
        assertEquals(MemoSheetState.Stage.Picked, memo.state.stage)
        assertEquals("10.5 MB", memo.state.status)
        assertFalse(memo.state.consent)
        assertFalse(memo.state.canAnalyze, "Analyze needs consent first")
    }

    @Test fun analysisNeedsConsentAndTheComputersRequestIsReviewed() = runTest {
        val calls = Calls()
        val memo = flow(calls, remote = { analysis })
        memo.select(ByteArray(2_000), RecordedMemo.AUDIO_MIME)
        memo.analyze()
        assertTrue(calls.remote.isEmpty(), "nothing leaves the phone without consent")
        memo.consent(true)
        assertTrue(memo.state.canAnalyze)
        memo.analyze()
        assertEquals(listOf(Triple(2_000, RecordedMemo.AUDIO_MIME, true)), calls.remote)
        assertEquals(MemoSheetState.Stage.Reviewing, memo.state.stage)
        assertEquals(RecordedMemo.REVIEW, memo.state.status)
        assertEquals("Write the notes.", memo.state.words)
        assertEquals("It asks for notes.", memo.state.readAloud)
        assertNull(memo.recording, "the recording is let go once reviewed")
        assertTrue(memo.state.keepsOpenOnSwipe)
    }

    @Test fun aRefusedAnalysisFallsBackToThisPhoneAndSaysSo() = runTest {
        val calls = Calls()
        val memo = flow(calls, local = "Write the notes")
        memo.select(ByteArray(2_000), RecordedMemo.VIDEO_MIME)
        memo.consent(true)
        val seen = mutableListOf<String>()
        memo.onChange = { seen += it.status }
        memo.analyze()
        assertEquals(listOf(RecordedMemo.VIDEO_MIME), calls.onDevice)
        assertTrue(RecordedMemo.SENDING in seen && RecordedMemo.TRANSCRIBING_HERE in seen)
        assertEquals(RecordedMemo.ASTRA_UNAVAILABLE, memo.state.status)
        assertEquals("", memo.state.reply)
        assertEquals("Write the notes", memo.state.readAloud, "without an answer the request is read")
    }

    @Test fun transcribingHereSendsNothingAndNoWordsKeepTheRecording() = runTest {
        val calls = Calls()
        val memo = flow(calls, local = null)
        memo.select(ByteArray(2_000), RecordedMemo.AUDIO_MIME)
        memo.consent(true)
        memo.analyze(local = true)
        assertTrue(calls.remote.isEmpty())
        assertEquals(MemoSheetState.Stage.Picked, memo.state.stage)
        assertEquals(RecordedMemo.NO_TRANSCRIPT, memo.state.status)
        assertFalse(memo.state.consent, "consent is asked again for the next try")
        assertTrue(memo.recording != null)
        memo.discard()
        assertEquals(MemoSheetState(), memo.state)
        assertNull(memo.recording)
    }

    @Test fun theRequestGoesToTheChatOnceAndAFailureSaysCheckFirst() = runTest {
        val calls = Calls()
        val memo = flow(calls, remote = { analysis })
        memo.select(ByteArray(2_000), RecordedMemo.AUDIO_MIME)
        memo.consent(true)
        memo.analyze()
        memo.editWords("Write the release notes.")
        assertTrue(memo.sendRequest())
        assertEquals(listOf("Write the release notes."), calls.sent)

        val failing = flow(Calls(), remote = { analysis }, sendFails = true)
        failing.select(ByteArray(2_000), RecordedMemo.AUDIO_MIME)
        failing.consent(true)
        failing.analyze()
        assertFalse(failing.sendRequest())
        assertEquals(MemoSheetState.Stage.Reviewing, failing.state.stage)
        assertEquals(RecordedMemo.CHECK_CHAT, failing.state.status)
        assertEquals("Write the notes.", failing.state.words, "the request stays for a retry")
        failing.editWords("  ")
        assertFalse(failing.state.canUseWords)
    }

    @Test fun aVideoIsSentAsMpeg4OnlyWhenItsFileSaysSo() {
        fun header(brand: String) = byteArrayOf(0, 0, 0, 24) + "ftyp$brand".toByteArray(Charsets.US_ASCII)
        assertEquals(RecordedMemo.VIDEO_MIME, RecordedMemo.videoMime(header("isom")))
        assertEquals(RecordedMemo.VIDEO_MIME, RecordedMemo.videoMime(header("mp42")))
        assertEquals(RecordedMemo.QUICKTIME_MIME, RecordedMemo.videoMime(header("qt  ")))
        assertEquals(RecordedMemo.QUICKTIME_MIME, RecordedMemo.videoMime(byteArrayOf(0x1A, 0x45, 0xDF.toByte(), 0xA3.toByte())))
        assertEquals(".m4a", RecordedMemo.fileExtension(RecordedMemo.AUDIO_MIME))
        assertEquals(".mov", RecordedMemo.fileExtension(RecordedMemo.QUICKTIME_MIME))
    }

    @Test fun stereoBecomesOneChannelOfLittleEndianSamples() {
        assertContentEquals(shortArrayOf(150, -50), PcmMix.mono(shortArrayOf(100, 200, -100, 0), channels = 2))
        assertContentEquals(shortArrayOf(7, 8), PcmMix.mono(shortArrayOf(7, 8, 9), channels = 1, length = 2))
        assertContentEquals(byteArrayOf(0x01, 0x02, 0xFF.toByte(), 0xFF.toByte()), PcmMix.bytes(shortArrayOf(0x0201, -1)))
        assertEquals("one two", PcmMix.joined(listOf(" one", "", "two ")))
    }

    private val sarah = LiveVoice("elevenlabs:sarah", "Sarah", LiveVoice.Provider.ElevenLabs)
    private val marin = LiveVoice("gpt:marin", "Marin", LiveVoice.Provider.GptLive)

    @Test fun replyVoiceEditsSendOnlyTheirOwnFieldAndListAccountVoices() = runTest {
        var saved = ReplyVoiceSettings("local", "", hasKey = false)
        val edits = mutableListOf<ReplyVoiceEdit>()
        var voiceReads = 0
        val editor = ReplyVoiceEditor(
            machineName = "Desk Mac",
            load = { saved },
            save = { edit ->
                edits += edit
                saved = when (edit) {
                    is ReplyVoiceEdit.Provider -> saved.copy(provider = edit.provider)
                    is ReplyVoiceEdit.Voice -> saved.copy(elevenLabsVoiceId = edit.elevenLabsVoiceId)
                    is ReplyVoiceEdit.Key -> saved.copy(hasKey = edit.elevenLabsApiKey.isNotEmpty())
                }
                saved
            },
            voices = { voiceReads += 1; listOf(marin, sarah) },
        )
        editor.load()
        assertEquals(0, voiceReads, "no key, no voice list")
        assertTrue(editor.state.choices.isEmpty())
        editor.submit(ReplyVoiceEdit.Provider("elevenlabs"))
        editor.submit(ReplyVoiceEdit.Key("sk-test"))
        assertEquals(1, voiceReads)
        assertEquals(listOf(sarah), editor.state.choices, "GPT-Live voices are not reply voices")
        editor.submit(ReplyVoiceEdit.Voice("sarah"))
        assertEquals(
            listOf(ReplyVoiceEdit.Provider("elevenlabs"), ReplyVoiceEdit.Key("sk-test"), ReplyVoiceEdit.Voice("sarah")),
            edits,
        )
        assertEquals(listOf("Default", "Sarah"), editor.state.voiceOptions.map { it.label })
        assertEquals("Sarah", editor.state.voiceLabel)
        // A removed key is an empty key, and the account voices go.
        editor.submit(ReplyVoiceEdit.Key(""))
        assertEquals(ReplyVoiceEdit.Key(""), edits.last())
        assertTrue(editor.state.choices.isEmpty())
    }

    @Test fun aSavedVoiceMissingFromTheAccountReadsCurrentVoice() {
        val state = ReplyVoiceEditorState(saved = ReplyVoiceSettings("elevenlabs", "old-id", hasKey = true), choices = listOf(sarah))
        assertEquals(listOf("Default", "Current voice", "Sarah"), state.voiceOptions.map { it.label })
        assertEquals("Current voice", state.voiceLabel)
    }

    @Test fun replyVoiceFailuresNameTheComputer() = runTest {
        val editor = ReplyVoiceEditor(
            machineName = "Build box",
            load = { throw SyncError.UnknownMachine },
            save = { throw SyncError.UnknownMachine },
            voices = { emptyList() },
        )
        editor.load()
        assertEquals("Could not read voice settings on Build box.", editor.state.error)
        assertFalse(editor.state.busy)
        editor.submit(ReplyVoiceEdit.Provider("local"))
        assertEquals("Could not update voice settings on Build box. Reload to check what was saved.", editor.state.error)
    }
}
