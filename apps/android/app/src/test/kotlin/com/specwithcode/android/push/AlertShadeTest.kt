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
}
