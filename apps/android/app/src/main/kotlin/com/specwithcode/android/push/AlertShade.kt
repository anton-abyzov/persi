package com.specwithcode.android.push

import com.specwithcode.sync.DeliveredNotice
import com.specwithcode.sync.DeliveredNotifications

/**
 * Which posted notifications are agent alerts, and what removing some of them leaves. Pure, so
 * the rules are tested on the JVM; [AgentAlerts] reads the shade and cancels.
 */
object AlertShade {
    /** One posted notification as the shade reports it ([android.service.notification.StatusBarNotification]). */
    data class Entry(val tag: String?, val id: Int, val channelId: String?, val isGroupSummary: Boolean, val postedAtMillis: Long)

    /** A notification is cancelled by its tag and id together. Tags may hold slashes, ids do not. */
    fun key(tag: String?, id: Int): String = "$id/${tag.orEmpty()}"

    /** The agent alerts in the shade, the group summary and other channels left out. */
    fun alerts(entries: List<Entry>): List<Entry> =
        entries.filter { it.channelId == AgentAlerts.CHANNEL_ID && !it.isGroupSummary }

    /** The alerts as [DeliveredNotice]s, each with the thread its tag names, if any. */
    fun notices(entries: List<Entry>): List<DeliveredNotice> =
        alerts(entries).map { DeliveredNotice(key(it.tag, it.id), DeliveredNotifications.thread(it.tag), it.postedAtMillis) }

    /** What removing the alerts with [keys] does: the alerts to cancel, and whether any alert is left for the summary. */
    data class Removal(val cancel: List<Entry>, val keepsSummary: Boolean)

    fun removal(entries: List<Entry>, keys: Collection<String>): Removal {
        val wanted = keys.toSet()
        val alerts = alerts(entries)
        val cancel = alerts.filter { key(it.tag, it.id) in wanted }
        return Removal(cancel, alerts.size > cancel.size)
    }
}
