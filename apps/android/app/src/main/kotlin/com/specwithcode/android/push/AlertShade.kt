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

    /**
     * When an alert was delivered: its `when`, set as it was built and kept when it is posted again
     * to change its number. Android gives a post that replaces one a new post time, so that would
     * make a renumbered alert look just delivered: unsettled, and the newest. Falls back to
     * [postTimeMillis] for a notification without `when`.
     */
    fun deliveredAt(whenMillis: Long, postTimeMillis: Long): Long = if (whenMillis > 0) whenMillis else postTimeMillis

    /**
     * The shade as it is once [posted] shows. Android posts asynchronously, so a read right after
     * `notify` may miss it; numbering the others from that read would leave the old newest alert
     * carrying the whole count beside the new one, and launchers that add the numbers over-count.
     */
    fun withPosted(entries: List<Entry>, posted: Entry): List<Entry> =
        entries.filter { key(it.tag, it.id) != key(posted.tag, posted.id) } + posted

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

    /**
     * The launcher badge as Android allows it: launchers add up the alerts' numbers (each counts
     * at least 1) and leave the group summary out, so the newest alert carries what the others do
     * not, and the summary carries the whole count for launchers that read it. [badge]
     * is the iPhone's badge, the Needs-you count; null (not known yet) counts one per alert.
     */
    data class Badge(val alerts: Map<String, Int>, val summary: Int)

    fun badge(badge: Int?, entries: List<Entry>): Badge {
        val alerts = alerts(entries).sortedByDescending { it.postedAtMillis }
        val total = maxOf(badge ?: alerts.size, alerts.size)
        val numbers = alerts.mapIndexed { index, entry ->
            key(entry.tag, entry.id) to if (index == 0) total - (alerts.size - 1) else 1
        }.toMap()
        return Badge(numbers, total)
    }
}
