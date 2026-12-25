package com.specwithcode.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.core.app.NotificationManagerCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.push.AgentAlertRules
import com.specwithcode.android.push.AgentAlerts
import com.specwithcode.sync.DeliveredNotifications
import com.specwithcode.sync.ThreadRef
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

/**
 * The real notification shade: a thread's newer alert replaces the older one, clearing a thread
 * removes only its alerts (and the summary with the last one), and reconcile leaves an alert
 * until it has settled.
 */
@RunWith(AndroidJUnit4::class)
class AgentAlertShadeTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val device = "test-device"
    private val user = "test-user"
    private val env = "env-shade-test"

    @Before fun allow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        settleEarlierCancels()
        NotificationManagerCompat.from(context).cancelAll()
    }

    /**
     * The orchestrator clears the app's data before each test (`clearPackageData`). Clearing
     * force-stops the app, and the system's `ACTION_PACKAGE_RESTARTED` broadcast then makes the
     * notification service cancel every notification of the app. On a freshly booted emulator
     * that broadcast can reach the service seconds into the test and empty the shade mid-test.
     *
     * So first wait until every broadcast queued before the test has been dispatched. The
     * service receives that broadcast and handles posts on the same thread, and the cancel it
     * schedules runs before a post made after the broadcast was dispatched; once such a post
     * shows, no cancel from before the test is still pending.
     */
    private fun settleEarlierCancels() {
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        val command = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) "am wait-for-broadcast-barrier" else "am wait-for-broadcast-idle"
        // Reading the output to its end waits for the command to finish.
        automation.executeShellCommand(command).use { pipe ->
            ParcelFileDescriptor.AutoCloseInputStream(pipe).use { it.readBytes() }
        }
        manager.createNotificationChannel(NotificationChannel(SETTLE_CHANNEL, "Test settle", NotificationManager.IMPORTANCE_MIN))
        val marker = Notification.Builder(context, SETTLE_CHANNEL).setSmallIcon(R.drawable.ic_stat_notification).setContentTitle("settle").build()
        val deadline = SystemClock.uptimeMillis() + 30_000
        // A cancel still pending can take the marker too; post it again until one shows.
        while (manager.activeNotifications.none { it.tag == SETTLE_TAG }) {
            if (SystemClock.uptimeMillis() > deadline) throw AssertionError("The shade never showed a test post")
            manager.notify(SETTLE_TAG, 0, marker)
            val shown = SystemClock.uptimeMillis() + 2_000
            while (SystemClock.uptimeMillis() < shown && manager.activeNotifications.none { it.tag == SETTLE_TAG }) SystemClock.sleep(20)
        }
        manager.cancel(SETTLE_TAG, 0)
    }

    @After fun tidy() = NotificationManagerCompat.from(context).cancelAll()

    private fun post(thread: String, title: String) = assertNotNull(
        AgentAlerts.handle(
            context,
            mapOf(
                "studio_kind" to AgentAlertRules.KIND,
                "device_id" to device,
                "user_hash" to AgentAlertRules.userHash(user, device),
                "updated_at" to System.currentTimeMillis().toString(),
                "alert_id" to UUID.randomUUID().toString(),
                "alert_title" to title,
                "alert_path" to "/threads/$env/$thread",
            ),
            device,
            user,
        ),
    )

    private fun alerts() = manager.activeNotifications.filter { it.notification.channelId == AgentAlerts.CHANNEL_ID }
    private fun alertTags() = alerts().filter { it.tag != null }.map { it.tag }.sorted()
    private fun ref(thread: String) = ThreadRef(env, thread)

    /** The shade applies posts and cancels a moment later. */
    private fun waitFor(what: String, condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 5_000
        while (!condition()) {
            if (SystemClock.uptimeMillis() > deadline) throw AssertionError("Timed out waiting for $what; shade: ${alerts().map { "${it.tag}/${it.id}" }}")
            SystemClock.sleep(50)
        }
    }

    private companion object {
        const val SETTLE_CHANNEL = "test-settle"
        const val SETTLE_TAG = "test-settle"
    }

    @Test fun aThreadKeepsOneAlertAndClearingItRemovesOnlyThatThread() {
        val one = DeliveredNotifications.tag(ref("1"))
        val two = DeliveredNotifications.tag(ref("2"))
        post("1", "Needs your input")
        waitFor("the first alert") { alertTags() == listOf(one) }
        post("1", "Finished")
        post("2", "Needs your input")
        waitFor("two threads") { alertTags() == listOf(one, two).sorted() }
        assertEquals("Finished", alerts().single { it.tag == one }.notification.extras.getString("android.title"))

        AgentAlerts.clear(context, ref("1"))
        waitFor("thread 1 cleared") { alertTags() == listOf(two) }
        // The summary stays while an alert is left.
        assertTrue(alerts().any { it.tag == null })

        AgentAlerts.clear(context, ref("2"))
        waitFor("the shade empty") { alerts().isEmpty() }
    }

    @Test fun clearingAThreadRenumbersTheAlertsLeft() {
        val one = DeliveredNotifications.tag(ref("4"))
        val two = DeliveredNotifications.tag(ref("5"))
        post("4", "Needs your input")
        waitFor("the older alert") { alertTags() == listOf(one) }
        post("5", "Needs your input")
        waitFor("both alerts") { alertTags() == listOf(one, two).sorted() }
        // Every alert has settled and the Needs-you count is 5: the newest carries 4, the other 1.
        val plan = DeliveredNotifications.Plan(notWaiting = emptySet(), badge = 5)
        assertFalse(AgentAlerts.reconcile(context, plan, System.currentTimeMillis() + DeliveredNotifications.SETTLE_MILLIS + 1_000))
        fun number(tag: String) = alerts().singleOrNull { it.tag == tag }?.notification?.number
        waitFor("the newest alert carrying 4") { number(two) == 4 && number(one) == 1 }

        // Opening the newest thread leaves the older alert as the only one: it carries the whole count.
        AgentAlerts.clear(context, ref("5"))
        waitFor("the older alert renumbered to 5") { alertTags() == listOf(one) && number(one) == 5 }
    }

    @Test fun reconcileWaitsForAnAlertToSettle() {
        post("3", "Finished")
        val tag = DeliveredNotifications.tag(ref("3"))
        waitFor("the alert") { alertTags() == listOf(tag) }
        val plan = DeliveredNotifications.Plan(notWaiting = setOf(ref("3")), badge = 0)
        assertTrue(AgentAlerts.reconcile(context, plan, System.currentTimeMillis()))
        assertEquals(listOf(tag), alertTags())
        assertFalse(AgentAlerts.reconcile(context, plan, System.currentTimeMillis() + DeliveredNotifications.SETTLE_MILLIS + 1_000))
        waitFor("the alert reconciled away") { alerts().isEmpty() }
    }
}
