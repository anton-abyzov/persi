package com.specwithcode.sync

import com.specwithcode.wire.ReplyVoiceEdit
import com.specwithcode.wire.SpokenOrigin
import com.specwithcode.wire.VoiceTranscribeRequest
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The voice link over the app model, and the sample engine's voice calls the app's screens run on. */
class VoiceEngineCallsTest {
    private val studio = "env-studio-mac"

    private fun TestScope.make(aideEnabled: Boolean = true): Pair<AppModel, FixtureEngine> {
        val engine = FixtureEngine(FixtureScenario.Default, aideEnabled, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        return AppModel(engine) to engine
    }

    @Test fun talkSpeaksToPersisSeatWithTheSpokenOrigin() = runTest {
        val (model, engine) = make()
        val link = EnginePersiLink(model, backgroundScope)
        val conversation = assertNotNull(link.open())
        assertTrue(conversation.isLoaded)
        assertEquals(studio, link.replyEnvironmentId)
        val reply = link.say("  What needs me?  ", "u-1")
        assertTrue(reply.ok)
        // The same utterance again is not sent twice.
        link.say("What needs me?", "u-1")
        val sent = engine.spokenSends.single()
        assertEquals("What needs me?", sent.text)
        assertEquals("u-1", sent.utteranceId)
        assertEquals("phone", sent.origin?.surface)
        assertEquals(SpokenOrigin.Reply.Short, sent.origin?.reply)
        assertIs<ChatTarget.Aide>(sent.target)
        // Asked for more: the whole answer.
        link.say("Tell me more", "u-2")
        assertEquals(SpokenOrigin.Reply.Full, engine.spokenSends.last().origin?.reply)
        link.close()
        assertNull(link.replyEnvironmentId)
        advanceUntilIdle()
    }

    @Test fun withoutPersiTalkRefusesInWords() = runTest {
        val (model, engine) = make(aideEnabled = false)
        val link = EnginePersiLink(model, backgroundScope)
        assertNull(link.open())
        val reply = link.say("Hello", "u-1")
        assertFalse(reply.ok)
        assertEquals(EnginePersiLink.TURN_ON_PERSI, reply.message)
        assertTrue(engine.spokenSends.isEmpty())
        val (withPersi, _) = make()
        val open = EnginePersiLink(withPersi, backgroundScope).apply { open() }
        assertEquals(EnginePersiLink.NOTHING_TO_SEND, open.say("   ", "u-2").message)
        open.close()
    }

    @Test fun recognizerHintsCarryPersiAndProjectTitles() = runTest {
        val (model, _) = make()
        val hints = EnginePersiLink(model, backgroundScope).hints()
        assertTrue("Persi" in hints)
        assertTrue("SpecWeave" in hints)
        assertTrue(hints.size <= HeardText.MAX_HINTS)
    }

    @Test fun theSampleEngineAnswersEveryVoiceCall() = runTest {
        val (model, engine) = make()
        assertIs<VoiceStatusAnswer.Answered>(engine.voiceStatus(studio))
        val offline = model.machines.first { !it.status.isOnline }.id
        assertEquals(VoiceStatusAnswer.None, engine.voiceStatus(offline))
        assertNull(engine.synthesizeReply("Done.", studio), "sample computers speak in the phone's voice")
        assertEquals(PersiVoiceController.FIXTURE_WORDS, engine.transcribe(VoiceTranscribeRequest(ByteArray(3_200)), studio))
        assertEquals(FixtureVoice.replyVoice, engine.loadReplyVoice(studio))
        assertEquals("other", engine.saveReplyVoice(ReplyVoiceEdit.Voice("other"), studio).elevenLabsVoiceId)
        assertEquals("other", engine.loadReplyVoice(studio).elevenLabsVoiceId)
        assertFailsWith<Exception> { engine.loadReplyVoice(offline) }
        val target = ChatTarget.Aide(assertNotNull(model.aide).ref)
        assertFailsWith<SyncError> { engine.analyzeRecording(ByteArray(10), RecordedMemo.AUDIO_MIME, target, consent = false) }
        val tooLarge = assertFailsWith<Exception> { engine.analyzeRecording(ByteArray(0), RecordedMemo.AUDIO_MIME, target, consent = true) }
        assertEquals(RecordedMemo.TOO_LARGE, tooLarge.message)
        assertEquals(FixtureVoice.memoAnalysis, engine.analyzeRecording(ByteArray(10), RecordedMemo.AUDIO_MIME, target, consent = true))
    }
}
