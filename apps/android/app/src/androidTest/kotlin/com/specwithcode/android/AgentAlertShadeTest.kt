package com.specwithcode.android

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.os.Build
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
        NotificationManagerCompat.from(context).cancelAll()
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
