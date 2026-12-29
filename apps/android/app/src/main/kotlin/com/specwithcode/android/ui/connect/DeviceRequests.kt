package com.specwithcode.android.ui.connect

import android.content.Context
import androidx.core.content.edit
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.DesktopWindows
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.machines.MachineSwatch
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AllowDeviceListing
import com.specwithcode.sync.MachineSummary
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.time.Duration
import java.time.Instant

/** Which machines the Device requests strip asks, and what one row says. Port of the iPhone's `WaitingDeviceLinks`. */
object DeviceRequests {
    /** Each machine is asked again this long after its last check. */
    val CHECK_INTERVAL: Duration = Duration.ofSeconds(60)

    /** Online machines that are not waiting to let this phone in, while home is on screen. */
    fun eligible(machines: List<MachineSummary>, active: Boolean): List<String> =
        if (!active) emptyList() else machines.filter { it.status.isOnline && it.deviceApprovalCode == null }.map { it.id }

    /** "macOS" from "macOS · arm64"; null when unknown. */
    fun platform(machine: MachineSummary): String? =
        machine.platform?.split(" · ")?.firstOrNull()?.takeIf { it.isNotEmpty() && it != "unknown" }
}

/** The request ids dismissed on each machine, kept per machine like the iPhone's defaults. */
class DeviceRequestDismissals(
    private val read: (String) -> Set<String>,
    private val write: (String, Set<String>) -> Unit,
) {
    fun on(machineId: String): Set<String> = read(KEY_PREFIX + machineId)

    fun save(ids: Set<String>, machineId: String) = write(KEY_PREFIX + machineId, ids)

    companion object {
        const val KEY_PREFIX = "swc.waitingDevice.dismissed."

        fun inMemory(): DeviceRequestDismissals {
            val saved = mutableMapOf<String, Set<String>>()
            return DeviceRequestDismissals({ saved[it].orEmpty() }, { key, ids -> if (ids.isEmpty()) saved.remove(key) else saved[key] = ids })
        }

        fun prefs(context: Context): DeviceRequestDismissals {
            val prefs = context.applicationContext.getSharedPreferences("device_requests", Context.MODE_PRIVATE)
            return DeviceRequestDismissals(
                read = { prefs.getStringSet(it, null)?.toSet().orEmpty() },
                write = { key, ids -> prefs.edit { if (ids.isEmpty()) remove(key) else putStringSet(key, ids) } },
            )
        }
    }
}

/**
 * Asks each eligible machine for devices waiting for its approval, at most once a minute per
 * machine, and keeps the ones not dismissed. A dismissal lasts while that request is still listed.
 */
class DeviceRequestsPoller(
    private val listing: suspend (String) -> AllowDeviceListing,
    private val dismissals: DeviceRequestDismissals,
    private val now: () -> Instant = Instant::now,
) {
    private val nextCheck = mutableMapOf<String, Instant>()
    private val _waiting = MutableStateFlow<Map<String, Set<String>>>(emptyMap())

    /** Request ids still shown, by machine. */
    val waiting: StateFlow<Map<String, Set<String>>> = _waiting.asStateFlow()

    /** The machines among [ids] with requests to show, in that order. */
    fun shown(ids: List<String>, machines: List<MachineSummary>): List<MachineSummary> {
        val current = _waiting.value
        return ids.filter { current[it]?.isNotEmpty() == true }.mapNotNull { id -> machines.firstOrNull { it.id == id } }
    }

    /** Asks every machine in [ids] whose check is due. Returns when the next one is due, or null with nothing to ask. */
    suspend fun checkDue(ids: List<String>): Instant? {
        for (id in ids) {
            val deadline = nextCheck[id]
            if (deadline != null && deadline.isAfter(now())) continue
            nextCheck[id] = now().plus(DeviceRequests.CHECK_INTERVAL)
            val result = listing(id)
            if (result is AllowDeviceListing.Ready) {
                val current = result.devices.filter { !it.isExpired(now()) }.map { it.id }.toSet()
                val hidden = dismissals.on(id)
                val remaining = hidden intersect current
                if (remaining != hidden) dismissals.save(remaining, id)
                _waiting.update { it + (id to (current - remaining)) }
            } else {
                _waiting.update { it - id }
            }
        }
        return ids.mapNotNull { nextCheck[it] }.minOrNull()
    }

    /** Asks until cancelled. */
    suspend fun run(ids: List<String>) {
        if (ids.isEmpty()) return
        while (true) {
            val next = checkDue(ids) ?: return
            delay(Duration.between(now(), next).toMillis().coerceAtLeast(0))
        }
    }

    /** Hides [machineId]'s current requests until it lists a new one. */
    fun dismiss(machineId: String) {
        val listed = _waiting.value[machineId].orEmpty()
        _waiting.update { it - machineId }
        dismissals.save(dismissals.on(machineId) + listed, machineId)
    }
}

/** Polls while [active] (home on screen) and the app is in front. */
@Composable
fun rememberDeviceRequestIds(poller: DeviceRequestsPoller, machines: List<MachineSummary>, active: Boolean): List<String> {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val ids = DeviceRequests.eligible(machines, active && lifecycle.isAtLeast(Lifecycle.State.RESUMED))
    LaunchedEffect(ids) { poller.run(ids) }
    return ids
}

/** "Device requests": one row per machine with devices waiting for its approval. */
@Composable
fun DeviceRequestsStrip(
    poller: DeviceRequestsPoller,
    ids: List<String>,
    machines: List<MachineSummary>,
    onReview: (MachineSummary) -> Unit,
) {
    val waiting by poller.waiting.collectAsStateWithLifecycle()
    val shown = remember(waiting, ids, machines) { poller.shown(ids, machines) }
    if (shown.isEmpty()) return
    val colors = Weave.colors
    Column(
        Modifier
            .padding(horizontal = WeaveSpacing.s3, vertical = WeaveSpacing.s1)
            .fillMaxWidth()
            .clip(RoundedCornerShape(WeaveRadius.lg))
            .background(colors.panel)
            .testTag("deviceRequests"),
    ) {
        Row(
            Modifier.padding(start = WeaveSpacing.s3, top = WeaveSpacing.s2).semantics { heading() },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s1),
        ) {
            Icon(Icons.Filled.DesktopWindows, contentDescription = null, tint = colors.muted, modifier = Modifier.size(14.dp))
            Text("Device requests", style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold), color = colors.muted)
        }
        val rows = @Composable {
            shown.forEachIndexed { index, machine ->
                if (index > 0) RowDivider()
                DeviceRequestRow(machine, onReview = { onReview(machine) }, onDismiss = { poller.dismiss(machine.id) })
            }
        }
        if (shown.size > 2) {
            Column(Modifier.heightIn(max = 136.dp).verticalScroll(rememberScrollState())) { rows() }
        } else {
            rows()
        }
    }
}

@Composable
private fun DeviceRequestRow(machine: MachineSummary, onReview: () -> Unit, onDismiss: () -> Unit) {
    val colors = Weave.colors
    val platform = DeviceRequests.platform(machine)
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier
                .weight(1f)
                .heightIn(min = WeaveSize.minTap)
                .clickable(onClick = onReview)
                .padding(start = WeaveSpacing.s3)
                .semantics {
                    contentDescription = "Review device requests on ${machine.displayName}"
                    platform?.let { stateDescription = it }
                }
                .testTag("deviceRequests.review.${machine.id}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            machine.color?.let { MachineSwatch(it) }
            Text(
                machine.displayName,
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            platform?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted, maxLines = 1) }
            Spacer(Modifier.weight(1f))
            Text("Review", style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium), color = colors.irisStrong)
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = colors.irisStrong, modifier = Modifier.size(16.dp))
        }
        IconButton(
            onClick = onDismiss,
            modifier = Modifier.size(WeaveSize.minTap).testTag("deviceRequests.dismiss.${machine.id}"),
        ) {
            Icon(Icons.Filled.Cancel, contentDescription = "Dismiss device requests on ${machine.displayName}", tint = colors.muted)
        }
    }
}

/** One poller per session: dismissals in this phone's preferences, or memory with sample data. */
@Composable
fun rememberDeviceRequestsPoller(engine: com.specwithcode.sync.AppEngine, isSample: Boolean): DeviceRequestsPoller {
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    return remember(engine, isSample) {
        val dismissals = if (isSample) DeviceRequestDismissals.inMemory() else DeviceRequestDismissals.prefs(context)
        DeviceRequestsPoller({ engine.allowDeviceListing(it) }, dismissals)
    }
}
