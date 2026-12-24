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
}
