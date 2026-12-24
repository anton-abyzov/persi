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
        assertEquals(listOf(second), SessionHub.unconfirmed(listOf(first, second), one))
        val two = one + ReceivedUserMessage("i2", "m2", "ok")
        assertEquals(emptyList(), SessionHub.unconfirmed(listOf(first, second), two))
    }

    @Test
    fun aThreadSendLeavesOnItsOwnMessageId() {
        val sent = SessionHub.PendingMessage("m1", "ok", knownAtSend = null)
        val other = SessionHub.PendingMessage("m2", "ok", knownAtSend = null)
        assertEquals(listOf(other), SessionHub.unconfirmed(listOf(sent, other), listOf(ReceivedUserMessage("i1", "m1", "ok"))))
    }
}
