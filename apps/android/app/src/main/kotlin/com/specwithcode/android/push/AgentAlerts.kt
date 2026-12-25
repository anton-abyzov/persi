package com.specwithcode.android.push

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.core.net.toUri
import com.specwithcode.android.MainActivity
import com.specwithcode.android.R
import com.specwithcode.sync.DeliveredNotifications
import com.specwithcode.sync.ThreadRef

/**
 * The thread on screen while the app is in front, so its own alerts are not shown. A coordinator
 * or Persi chat shows its coordinator thread. Alerts for other threads still show.
 */
object ForegroundThread {
    @Volatile var resumed: Boolean = false
    @Volatile var thread: AlertThread? = null

    /** Sets the thread a chat shows (`AppEngine.shownThread`), or none. */
    fun show(thread: ThreadRef?) {
        val shown = thread?.let { AlertThread(it.environmentId, it.threadId) }
        synchronized(this) { this.thread = shown }
    }

    /** Clears [thread] if a chat still shows it; a chat that opened since keeps its own. */
    fun hide(thread: ThreadRef?) {
        val leaving = thread?.let { AlertThread(it.environmentId, it.threadId) } ?: return
        synchronized(this) { if (this.thread == leaving) this.thread = null }
    }

    fun isShowing(thread: AlertThread?): Boolean = resumed && thread != null && this.thread == thread
}

/** Shows agent alerts in the "Agent alerts" channel; tapping one opens its thread. */
object AgentAlerts {
    const val CHANNEL_ID = "agent-alerts"
    private const val PREFS = "agent_alerts"
    private const val SEEN = "seen"

    /** The last Needs-you count the app worked out, for the launcher badge; absent until known. */
    private const val BADGE = "badge"
    private const val SUMMARY_GROUP = "agent-alerts"
    private const val SUMMARY_ID = 1

    /** Every alert's id; its tag ([AgentAlertRules.tag]) tells alerts apart. */
    private const val ALERT_ID = 2

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Agent alerts", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "When an agent needs you or finishes its work."
            },
        )
    }

    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    /**
     * Shows the alert in [data] when the rules accept it. Returns the alert shown, if any.
     * [stillCurrent] is checked right before posting, under the same lock as [clearAll], so an
     * alert never shows after its account signed out.
     */
    @Synchronized
    fun handle(
        context: Context,
        data: Map<String, String>,
        deviceId: String,
        userId: String,
        stillCurrent: () -> Boolean = { true },
        nowMillis: Long = System.currentTimeMillis(),
    ): AgentAlert? {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val seen = prefs.getString(SEEN, null)?.split(',')?.filter { it.isNotEmpty() }.orEmpty()
        val alert = AgentAlertRules.alert(data, deviceId, userId, nowMillis, seen) ?: return null
        prefs.edit { putString(SEEN, AgentAlertRules.remember(seen, alert.id).joinToString(",")) }
        if (ForegroundThread.isShowing(alert.thread) || !allowed(context) || !stillCurrent()) return null
        show(context, alert)
        return alert
    }

    /** Removes every alert, e.g. when the account signs out: they name its threads. */
    @Synchronized
    fun clearAll(context: Context) {
        NotificationManagerCompat.from(context).cancelAll()
        prefs(context).edit { remove(BADGE) }
        AgentActivity.reset(context)
    }

    /**
     * Removes [thread]'s alerts, once it is opened, answered or resolved. Called from the main
     * thread and the engine's, so it takes the same lock as posting.
     */
    @Synchronized
    fun clear(context: Context, thread: ThreadRef) {
        val entries = entries(context)
        val gone = remove(context, entries, DeliveredNotifications.clear(thread, AlertShade.notices(entries)))
        // The newest alert carried what the others did not; the ones left take the count over.
        if (gone.isNotEmpty()) renumber(context, gone = gone)
    }

    /**
     * Removes the alerts of threads the [plan] knows do not need the person, if they were posted
     * at least [DeliveredNotifications.SETTLE_MILLIS] before [judgedAtMillis]. Returns true when
     * an alert was too recent to judge, so the caller runs it again once it has settled.
     */
    @Synchronized
    fun reconcile(context: Context, plan: DeliveredNotifications.Plan, judgedAtMillis: Long): Boolean {
        val entries = entries(context)
        val outcome = DeliveredNotifications.reconcile(plan.notWaiting, plan.badge, judgedAtMillis, AlertShade.notices(entries))
        val gone = remove(context, entries, outcome.remove)
        // Every notice has settled: the badge reads the Needs-you count, as the iPhone's does.
        outcome.badge?.let { badge ->
            prefs(context).edit { putInt(BADGE, badge) }
            renumber(context, gone = gone)
        }
        return outcome.again
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun savedBadge(context: Context): Int? = prefs(context).getInt(BADGE, -1).takeIf { it >= 0 }

    /**
     * Gives the posted alerts and their summary the numbers launchers read for the badge
     * ([AlertShade.badge]). Only a notification whose number changes is posted again, silently.
     */
    private fun renumber(context: Context, posted: AlertShade.Entry? = null, gone: Set<String> = emptySet()) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        // Cancels are asynchronous too: a notification just cancelled may still be listed, and
        // posting it again to renumber it would bring it back.
        val active = runCatching { manager.activeNotifications }.getOrNull()?.filter { AlertShade.key(it.tag, it.id) !in gone } ?: return
        val shown = entries(context).filter { AlertShade.key(it.tag, it.id) !in gone }
        val entries = posted?.let { AlertShade.withPosted(shown, it) } ?: shown
        val badge = AlertShade.badge(savedBadge(context), entries)
        val compat = NotificationManagerCompat.from(context)
        for (posted in active) {
            val notification = posted.notification
            if (notification.channelId != CHANNEL_ID) continue
            val summary = (notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0
            // A summary with no alert left goes with them; it is never posted again.
            if (summary && badge.alerts.isEmpty()) continue
            val number = if (summary) badge.summary else badge.alerts[AlertShade.key(posted.tag, posted.id)] ?: continue
            if (notification.number == number) continue
            notification.number = number
            notification.flags = notification.flags or Notification.FLAG_ONLY_ALERT_ONCE
            try {
                compat.notify(posted.tag, posted.id, notification)
            } catch (_: SecurityException) {
                return
            }
        }
    }

    private fun entries(context: Context): List<AlertShade.Entry> {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return emptyList()
        val active = runCatching { manager.activeNotifications }.getOrNull() ?: return emptyList()
        return active.map {
            AlertShade.Entry(
                tag = it.tag,
                id = it.id,
                channelId = it.notification.channelId,
                isGroupSummary = (it.notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0,
                postedAtMillis = AlertShade.deliveredAt(it.notification.`when`, it.postTime),
            )
        }
    }

    /** Cancels the alerts with [keys] (and the summary with the last one); returns the keys cancelled. */
    private fun remove(context: Context, entries: List<AlertShade.Entry>, keys: List<String>): Set<String> {
        if (keys.isEmpty()) return emptySet()
        val removal = AlertShade.removal(entries, keys)
        val manager = NotificationManagerCompat.from(context)
        removal.cancel.forEach { manager.cancel(it.tag, it.id) }
        val gone = removal.cancel.map { AlertShade.key(it.tag, it.id) }.toMutableSet()
        if (removal.cancel.isNotEmpty() && !removal.keepsSummary) {
            manager.cancel(SUMMARY_ID)
            gone += AlertShade.key(null, SUMMARY_ID)
        }
        return gone
    }

    /** The intent a tap sends: the app's own thread link, or the app's home. */
    fun openIntent(context: Context, thread: AlertThread?): Intent =
        Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = (thread?.let { "specwithcode://thread/${Uri.encode(it.environmentId)}/${Uri.encode(it.threadId)}" } ?: "specwithcode://home").toUri()
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }

    private fun show(context: Context, alert: AgentAlert) {
        ensureChannel(context)
        val tag = AgentAlertRules.tag(alert)
        val tap = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            openIntent(context, alert.thread),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setContentTitle(alert.title)
            .setContentText(alert.body)
            .setStyle(alert.body?.let { NotificationCompat.BigTextStyle().bigText(it) })
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(tap)
            .setGroup(SUMMARY_GROUP)
            .build()
        val summary = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setContentTitle("Agent alerts")
            .setGroup(SUMMARY_GROUP)
            .setGroupSummary(true)
            // Only the alert itself sounds; the summary opens home.
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setContentIntent(
                PendingIntent.getActivity(context, SUMMARY_ID, openIntent(context, null), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE),
            )
            .setAutoCancel(true)
            .build()
        // The newest alert and the summary carry the badge; the others are renumbered after.
        val posted = AlertShade.Entry(tag, ALERT_ID, CHANNEL_ID, false, Long.MAX_VALUE)
        val badge = AlertShade.badge(savedBadge(context), AlertShade.withPosted(entries(context), posted))
        notification.number = badge.alerts[AlertShade.key(tag, ALERT_ID)] ?: 1
        summary.number = badge.summary
        val manager = NotificationManagerCompat.from(context)
        try {
            // Same tag, same thread: the newer alert replaces the older one.
            manager.notify(tag, ALERT_ID, notification)
            manager.notify(SUMMARY_ID, summary)
        } catch (_: SecurityException) {
            // Permission withdrawn between the check and the post.
            return
        }
        // Numbered with the new alert as the newest, whether or not the shade shows it yet.
        renumber(context, posted)
    }
}
