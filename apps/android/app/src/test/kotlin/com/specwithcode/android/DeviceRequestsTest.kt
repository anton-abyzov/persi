package com.specwithcode.android

import com.specwithcode.android.app.connect.ConnectSignInMethods
import com.specwithcode.android.ui.connect.DeviceRequestDismissals
import com.specwithcode.android.ui.connect.DeviceRequests
import com.specwithcode.android.ui.connect.DeviceRequestsPoller
import com.specwithcode.sync.AllowDeviceListing
import com.specwithcode.sync.MachineStatus
import com.specwithcode.sync.MachineSummary
import com.specwithcode.sync.WaitingDevice
import kotlinx.coroutines.runBlocking
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The Device requests strip on home, and the sign-in buttons offered. */
class DeviceRequestsTest {
    private var now = Instant.parse("2026-12-24T10:00:00Z")
    private val listings = mutableMapOf<String, AllowDeviceListing>()
    private val asked = mutableListOf<String>()
    private val dismissals = DeviceRequestDismissals.inMemory()
    private val poller = DeviceRequestsPoller({ id -> asked += id; listings[id] ?: AllowDeviceListing.Unavailable }, dismissals) { now }

    private fun ready(vararg ids: String, expiresAt: Instant? = null) =
        AllowDeviceListing.Ready(ids.map { WaitingDevice(it, "Pixel $it", expiresAt = expiresAt) })

    @Test fun onlyOnlineMachinesNotWaitingThemselvesAreAskedWhileHomeIsInFront() {
        val online = MachineSummary("a", "Office Mac", MachineStatus.Connected)
        val waiting = online.copy(id = "b", deviceApprovalCode = "ABC-123")
        val offline = online.copy(id = "c", status = MachineStatus.Offline)
        assertEquals(listOf("a"), DeviceRequests.eligible(listOf(online, waiting, offline), active = true))
        assertEquals(emptyList(), DeviceRequests.eligible(listOf(online), active = false))
        assertEquals("macOS", DeviceRequests.platform(online.copy(platform = "macOS · arm64")))
        assertEquals(null, DeviceRequests.platform(online.copy(platform = "unknown · x64")))
    }

    @Test fun eachMachineIsAskedAtMostOnceAMinute() = runBlocking {
        listings["a"] = ready("d1")
        val next = poller.checkDue(listOf("a"))
        assertEquals(now.plusSeconds(60), next)
        now = now.plusSeconds(30)
        poller.checkDue(listOf("a"))
        assertEquals(listOf("a"), asked)
        now = now.plusSeconds(30)
        poller.checkDue(listOf("a"))
        assertEquals(listOf("a", "a"), asked)
    }

    @Test fun expiredRequestsAndMachinesThatStopListingAreDropped() = runBlocking {
        listings["a"] = ready("d1", expiresAt = now.minusSeconds(1))
        listings["b"] = ready("d2")
        poller.checkDue(listOf("a", "b"))
        assertEquals(mapOf("a" to emptySet(), "b" to setOf("d2")), poller.waiting.value)
        listings["b"] = AllowDeviceListing.WaitingHere
        now = now.plusSeconds(60)
        poller.checkDue(listOf("a", "b"))
        assertTrue("b" !in poller.waiting.value)
    }

    @Test fun aDismissalLastsUntilTheMachineListsANewRequest() = runBlocking {
        listings["a"] = ready("d1")
        poller.checkDue(listOf("a"))
        poller.dismiss("a")
        assertEquals(setOf("d1"), dismissals.on("a"))
        now = now.plusSeconds(60)
        poller.checkDue(listOf("a"))
        assertEquals(emptySet(), poller.waiting.value["a"])

        // A new request shows; the dismissed one stays hidden while it is listed.
        listings["a"] = ready("d1", "d2")
        now = now.plusSeconds(60)
        poller.checkDue(listOf("a"))
        assertEquals(setOf("d2"), poller.waiting.value["a"])

        // Once d1 is no longer listed its dismissal is forgotten.
        listings["a"] = ready("d2")
        now = now.plusSeconds(60)
        poller.checkDue(listOf("a"))
        assertEquals(emptySet(), dismissals.on("a"))
    }

    @Test fun signInOffersTheConfiguredProvidersThisAppSupports() {
        assertEquals(listOf("github", "google"), ConnectSignInMethods.offered(listOf("GitHub", "apple", "google", "github")))
        assertEquals(listOf("google"), ConnectSignInMethods.offered(emptyList()))
        assertEquals(listOf("google"), ConnectSignInMethods.offered(listOf("apple")))
    }
}
