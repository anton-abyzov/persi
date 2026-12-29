package com.specwithcode.sync

import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Ports of the iPhone's ConnectStateTests (status labels) and ApprovalBlockTests. */
class MachineRecoveryTest {
    private val now = Instant.parse("2026-12-24T12:00:00Z")
    private val base = MachineSummary("m", "Office Mac", MachineStatus.Offline, viaConnect = true, displayName = "Office Mac")

    @Test
    fun statusLabelPutsPauseApprovalAndTeamRulesBeforeTheConnection() {
        val waiting = base.copy(deviceApprovalCode = "BWQ35F", teamRulesRefusal = "Phones are off.", needsSignIn = true)
        assertEquals("Disconnected on this phone", waiting.copy(isDisconnected = true).statusLabel(now))
        assertEquals("Waiting for approval", waiting.statusLabel(now))
        assertEquals("Turned off by team rules", waiting.copy(deviceApprovalCode = null).statusLabel(now))
        assertEquals("Sign in again", waiting.copy(deviceApprovalCode = null, teamRulesRefusal = null).statusLabel(now))
        assertEquals("Catching up", base.copy(status = MachineStatus.Connected, isStale = true).statusLabel(now))
        assertEquals("Online", base.copy(status = MachineStatus.Connected).statusLabel(now))
        // A machine paired directly says Offline with no time.
        assertEquals("Offline", base.copy(viaConnect = false, checkedAt = now).statusLabel(now))
    }

    @Test
    fun anOfflineComputerSaysWhenPersiCheckedIt() {
        assertEquals("Offline", base.connectStatusLabel(now))
        assertEquals("Offline · checked just now", base.copy(checkedAt = now.minusSeconds(59)).connectStatusLabel(now))
        assertEquals("Offline · checked 5 min. ago", base.copy(checkedAt = now.minusSeconds(300)).connectStatusLabel(now))
        assertEquals("Offline · checked 2 hr. ago", base.copy(checkedAt = now.minus(Duration.ofHours(2))).connectStatusLabel(now))
        assertNull(base.copy(status = MachineStatus.Connected).connectStatusLabel(now))
        assertNull(base.copy(isStale = true).connectStatusLabel(now))
    }

    @Test
    fun recoveryTitleFollowsTheIphoneOrder() {
        assertEquals("Office Mac is unavailable", base.copy(displayName = "Office Mac").recoveryTitle)
        assertEquals("Office Mac is refusing sign-ins for now", base.copy(isRefusingSignIns = true, status = MachineStatus.Unsupported).recoveryTitle)
        assertEquals("Update needed", base.copy(status = MachineStatus.Unsupported).recoveryTitle)
        assertEquals("Waiting for approval on Office Mac", base.copy(deviceApprovalCode = "BWQ35F").recoveryTitle)
        assertTrue(base.copy(viaConnect = false).recoveryMessage.startsWith("Use Persi to reach this computer."))
        assertTrue(base.recoveryMessage.contains("Persi remote access is on"))
        // No banner while the first attempt is still inside the connecting grace.
        assertFalse(base.copy(status = MachineStatus.Connecting, isSettling = true).showsRecovery)
        assertTrue(base.copy(status = MachineStatus.Connected, isDisconnected = true).showsRecovery)
    }

    @Test
    fun theMachineRowNamesTheAccountOnlyWhenSignedIn() {
        assertEquals("Primary connection · sign in to reach your computers", connectMachineRowSubtitle(false, "me@example.com", null))
        assertEquals("Primary connection · signed in as me@example.com", connectMachineRowSubtitle(true, "me@example.com", "Me"))
        assertEquals("Primary connection · signed in as Me", connectMachineRowSubtitle(true, null, "Me"))
        assertEquals("Primary connection · signed in", connectMachineRowSubtitle(true, null, null))
    }

    @Test
    fun opensByItselfUntilHidden() {
        assertFalse(ApprovalBlock.isCollapsed(listOf("a"), null, now))
        val hide = ApprovalBlock.hide(listOf("a"), null, now)
        assertTrue(ApprovalBlock.isCollapsed(listOf("a"), hide, now.plusSeconds(60)))
    }

    @Test
    fun onlyANewMachineOrThirtyDaysOpenItAgain() {
        val hide = ApprovalBlock.hide(listOf("a"), null, now)
        assertFalse(ApprovalBlock.isCollapsed(listOf("a", "b"), hide, now))
        assertTrue(ApprovalBlock.isCollapsed(listOf("a"), hide, now.plus(Duration.ofDays(29))))
        assertFalse(ApprovalBlock.isCollapsed(listOf("a"), hide, now.plus(Duration.ofDays(30))))
    }

    @Test
    fun hidingAgainNeverStretchesAnEarlierMachinesThirtyDays() {
        val first = ApprovalBlock.hide(listOf("a"), null, now)
        val later = now.plus(Duration.ofDays(10))
        val second = ApprovalBlock.hide(listOf("a", "b"), first, later)
        assertEquals(now, second.hiddenAt["a"])
        assertEquals(later, second.hiddenAt["b"])
        // An expired entry is dropped and stamped again.
        val third = ApprovalBlock.hide(listOf("a"), second, now.plus(Duration.ofDays(31)))
        assertEquals(now.plus(Duration.ofDays(31)), third.hiddenAt["a"])
    }

    @Test
    fun theHideIsKeptPerPhoneAndHoldsNoCode() {
        val values = mutableMapOf<String, String>()
        val store = ApprovalBlockHideStore({ values[it] }, { key, value -> if (value == null) values.remove(key) else values[key] = value })
        val hide = ApprovalBlock.hide(listOf("m1"), null, now)
        store.save(hide, null)
        // Before the short ID was known, the Hide counts for it too.
        assertEquals(hide, store.load("7KQ2"))
        store.save(hide, "7KQ2")
        assertEquals(setOf("approvalBlock.hidden.7KQ2"), values.keys)
        assertNull(store.load("9ZZZ"))
        assertEquals("m1=${now.toEpochMilli()}", values.getValue("approvalBlock.hidden.7KQ2"))
    }

    @Test
    fun aPhoneThatCanOnlySayIphoneShowsItsModelLater() {
        val phone = ConnectPhone("p", "iPhone", platform = "ios", iosMajorVersion = 26, appVersion = "1.0", isThisPhone = true)
        assertEquals("Model shows after the app updates · iOS 26 · App 1.0", phone.settingsSubtitle(now))
        assertEquals("iPhone 16 · iOS 26 · App 1.0", phone.copy(label = "Anton's", model = "iPhone 16").settingsSubtitle(now))
    }
}
