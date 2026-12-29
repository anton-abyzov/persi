package com.specwithcode.android.push

import com.specwithcode.sync.AppModel
import com.specwithcode.sync.DeliveredNotifications
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.time.Instant

/**
 * Keeps the shade in step with the Needs-you list, as the iPhone app does: whenever the app
 * comes to the front, and again each time a machine's thread list catches up, alerts of threads
 * that no longer need the person go. Only machines caught up since the app last came back from
 * the background are judged. An alert too recent to judge gets another pass once it has
 * settled, a few times at most.
 *
 * [models] is the live model, or null while sample data is shown; [reconcile] applies a plan to
 * the shade and returns true when an alert was too recent (`AgentAlerts.reconcile`).
 */
class ShadeReconciler(
    private val scope: CoroutineScope,
    private val models: Flow<AppModel?>,
    private val reconcile: (DeliveredNotifications.Plan, judgedAtMillis: Long) -> Boolean,
    private val nowMillis: () -> Long = System::currentTimeMillis,
) {
    private val started = MutableStateFlow(false)

    /** When the app last came back from the background; the first start counts as one. */
    private val since = MutableStateFlow(Instant.ofEpochMilli(nowMillis()))
    private var wasInBackground = true
    private var job: Job? = null

    /** What a pass depends on: a change runs a new one, replacing any pass still waiting. */
    private data class Key(val model: AppModel, val isLoading: Boolean, val unloaded: Set<String>, val caughtUp: List<Instant?>)

    @OptIn(ExperimentalCoroutinesApi::class)
    fun start() {
        if (job != null) return
        val keys = models.flatMapLatest { model ->
            model?.state?.map { Key(model, it.isLoading, it.unloadedShells, it.machines.map { machine -> machine.caughtUpAt }) } ?: flowOf(null)
        }
        job = scope.launch {
            combine(started, since, keys) { started, since, key -> Triple(started, since, key) }
                .distinctUntilChanged()
                .collectLatest { (started, since, key) ->
                    if (started && key != null && !key.isLoading) passes(key.model, since)
                }
        }
    }

    /** The app is in front (an activity started). */
    fun foreground() {
        if (wasInBackground) {
            wasInBackground = false
            since.value = Instant.ofEpochMilli(nowMillis())
        }
        started.value = true
    }

    /**
     * The app left the front. A stop for a configuration change (rotation) is not a trip to the
     * background, so the machines need not catch up again.
     */
    fun background(changingConfigurations: Boolean) {
        started.value = false
        if (!changingConfigurations) wasInBackground = true
    }

    private suspend fun passes(model: AppModel, since: Instant) {
        // A short pause lets a burst of catch-ups settle into one pass.
        delay(DEBOUNCE_MILLIS)
        repeat(PASSES) {
            val judgedAt = nowMillis()
            if (!reconcile(DeliveredNotifications.plan(model.value, since), judgedAt)) return
            delay(DeliveredNotifications.SETTLE_MILLIS + 1_000)
        }
    }

    companion object {
        const val DEBOUNCE_MILLIS = 1_000L
        const val PASSES = 4
    }
}
