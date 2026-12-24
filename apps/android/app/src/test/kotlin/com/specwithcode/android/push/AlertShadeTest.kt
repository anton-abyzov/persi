package com.specwithcode.android.push

import com.specwithcode.sync.DeliveredNotifications
import com.specwithcode.sync.ThreadRef
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AlertShadeTest {
    private val a1 = ThreadRef("a", "1")
    private val a2 = ThreadRef("a", "2")

    private fun alert(tag: String?, id: Int = 2) = AlertShade.Entry(tag, id, AgentAlerts.CHANNEL_ID, isGroupSummary = false, postedAtMillis = 0)

    private val shade = listOf(
        alert(DeliveredNotifications.tag(a1)),
        alert(DeliveredNotifications.tag(a2)),
        // An alert about several threads, and one posted untagged by an older version.
        alert("alert:x"),
        alert(null, id = 12345),
        AlertShade.Entry(null, 1, AgentAlerts.CHANNEL_ID, isGroupSummary = true, postedAtMillis = 0),
        AlertShade.Entry("activity", 7, "agent-activity", isGroupSummary = false, postedAtMillis = 0),
    )

    @Test fun clearingAThreadRemovesOnlyItsAlertsAndKeepsTheSummaryWhileOthersRemain() {
        val notices = AlertShade.notices(shade)
        // The summary and the activity card are never judged.
        assertEquals(4, notices.size)
        val keys = DeliveredNotifications.clear(a1, notices)
        val removal = AlertShade.removal(shade, keys)
        assertEquals(listOf(DeliveredNotifications.tag(a1)), removal.cancel.map { it.tag })
        assertTrue(removal.keepsSummary)
    }

    @Test fun theSummaryGoesWithTheLastAlert() {
        val only = listOf(shade[0], shade[4], shade[5])
        val removal = AlertShade.removal(only, DeliveredNotifications.clear(a1, AlertShade.notices(only)))
        assertEquals(1, removal.cancel.size)
        assertFalse(removal.keepsSummary)
    }

    /** The Needs-you count reaches the launcher: the alerts' numbers add up to it, the summary carries it, other channels are left alone. */
    @Test fun theBadgeNumbersAddUpToTheNeedsYouCount() {
        val older = AlertShade.Entry(DeliveredNotifications.tag(a1), 2, AgentAlerts.CHANNEL_ID, false, postedAtMillis = 10)
        val newer = AlertShade.Entry(DeliveredNotifications.tag(a2), 2, AgentAlerts.CHANNEL_ID, false, postedAtMillis = 20)
        val entries = listOf(older, newer, shade[4], shade[5])
        val badge = AlertShade.badge(5, entries)
        assertEquals(mapOf(AlertShade.key(newer.tag, 2) to 4, AlertShade.key(older.tag, 2) to 1), badge.alerts)
        assertEquals(5, badge.summary)
        // Not known yet: one per alert, as before.
        assertEquals(mapOf(AlertShade.key(newer.tag, 2) to 1, AlertShade.key(older.tag, 2) to 1), AlertShade.badge(null, entries).alerts)
        assertEquals(2, AlertShade.badge(null, entries).summary)
        // Never fewer than the alerts shown: each counts at least one on a launcher.
        assertEquals(2, AlertShade.badge(0, entries).summary)
        assertEquals(setOf(1), AlertShade.badge(0, entries).alerts.values.toSet())
        assertEquals(AlertShade.Badge(emptyMap(), 3), AlertShade.badge(3, emptyList()))
    }

    /**
     * Android posts asynchronously, so the shade read right after a post may not show it yet. The
     * new alert still counts as the newest: Needs you 3, B shown, C just posted with 2, so B is
     * renumbered to 1 and the launcher adds up to 3, not 5.
     */
    @Test fun aJustPostedAlertCountsAsTheNewestBeforeTheShadeShowsIt() {
        val b = AlertShade.Entry(DeliveredNotifications.tag(a1), 2, AgentAlerts.CHANNEL_ID, false, postedAtMillis = 10)
        val c = AlertShade.Entry(DeliveredNotifications.tag(a2), 2, AgentAlerts.CHANNEL_ID, false, postedAtMillis = Long.MAX_VALUE)
        val badge = AlertShade.badge(3, AlertShade.withPosted(listOf(b, shade[5]), c))
        assertEquals(mapOf(AlertShade.key(c.tag, 2) to 2, AlertShade.key(b.tag, 2) to 1), badge.alerts)
        assertEquals(3, badge.alerts.values.sum())
        // Already shown: counted once.
        assertEquals(badge, AlertShade.badge(3, AlertShade.withPosted(listOf(b, c.copy(postedAtMillis = 20)), c)))
    }

    /**
     * A renumbered alert is posted again, and Android gives it a new post time. Its delivery time
     * is the `when` it was built with, so it neither looks just delivered (unsettled) nor becomes
     * the newest.
     */
    @Test fun aRenumberedAlertKeepsItsDeliveryTime() {
        assertEquals(1_000L, AlertShade.deliveredAt(whenMillis = 1_000, postTimeMillis = 90_000))
        assertEquals(90_000L, AlertShade.deliveredAt(whenMillis = 0, postTimeMillis = 90_000))
    }
}
