package com.specwithcode.sync

import kotlin.test.Test
import kotlin.test.assertEquals

/** Optimistic "sending" rows leave only as the machine echoes each message. */
class PendingEchoTest {
    @Test
    fun oneEchoConfirmsOneOfTwoIdenticalCoordinatorSends() {
        val first = SessionHub.PendingMessage("p1", "ok", knownAtSend = emptySet())
        val second = SessionHub.PendingMessage("p2", "ok", knownAtSend = emptySet())
        val one = listOf(ReceivedUserMessage("i1", "m1", "ok"))
        assertEquals(listOf(second), SessionHub.unconfirmed(listOf(first, second), one, mutableSetOf()))
        val two = one + ReceivedUserMessage("i2", "m2", "ok")
        assertEquals(emptyList(), SessionHub.unconfirmed(listOf(first, second), two, mutableSetOf()))
    }

    @Test
    fun aThreadSendLeavesOnItsOwnMessageId() {
        val sent = SessionHub.PendingMessage("m1", "ok", knownAtSend = null)
        val other = SessionHub.PendingMessage("m2", "ok", knownAtSend = null)
        assertEquals(listOf(other), SessionHub.unconfirmed(listOf(sent, other), listOf(ReceivedUserMessage("i1", "m1", "ok")), mutableSetOf()))
    }

    @Test
    fun anEchoIsSpentOnceAcrossRedrawsOfTheSameProjection() {
        val first = SessionHub.PendingMessage("p1", "ok", knownAtSend = emptySet())
        val second = SessionHub.PendingMessage("p2", "ok", knownAtSend = emptySet())
        val echoes = listOf(ReceivedUserMessage("i1", "m1", "ok"))
        val consumed = mutableSetOf<String>()
        val left = SessionHub.unconfirmed(listOf(first, second), echoes, consumed)
        assertEquals(listOf(second), left)
        // A metadata redraw reconciles again with the same projection: the second send still waits.
        assertEquals(listOf(second), SessionHub.unconfirmed(left, echoes, consumed))
    }

    @Test
    fun anEchoRemembersWhichMessageItConfirmed() {
        val sent = SessionHub.PendingMessage("p1", "ok", knownAtSend = setOf("m0"))
        val echoed = mutableMapOf<String, String>()
        SessionHub.unconfirmed(listOf(sent), listOf(ReceivedUserMessage("i0", "m0", "ok"), ReceivedUserMessage("message:m1", "m1", "ok")), mutableSetOf(), echoed)
        assertEquals(mapOf("p1" to "m1"), echoed)
    }

    /**
     * The phone and a laptop ask Persi the same words at once, and the laptop's message is echoed
     * first. A coordinator send's message id comes from its command, so the laptop's echo never
     * confirms the phone's message, and the phone's own echo does.
     */
    @Test
    fun anotherDevicesSameWordsNeverConfirmACoordinatorSend() {
        val sent = SessionHub.PendingMessage("p1", "What needs me right now?", knownAtSend = setOf("m0"), echoId = "coordinator-send:proj:utterance-p1")
        val laptop = ReceivedUserMessage("i1", "coordinator-send:proj:laptop-cmd", "What needs me right now?")
        val echoed = mutableMapOf<String, String>()
        val consumed = mutableSetOf<String>()
        assertEquals(listOf(sent), SessionHub.unconfirmed(listOf(sent), listOf(laptop), consumed, echoed))
        assertEquals(emptyMap(), echoed)
        val phone = ReceivedUserMessage("i2", "coordinator-send:proj:utterance-p1", "What needs me right now?")
        assertEquals(emptyList(), SessionHub.unconfirmed(listOf(sent), listOf(laptop, phone), consumed, echoed))
        assertEquals(mapOf("p1" to "coordinator-send:proj:utterance-p1"), echoed)
    }
}
