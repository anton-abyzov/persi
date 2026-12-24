package com.specwithcode.android.push

import android.content.Context
import com.specwithcode.android.app.AppSession
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * Ties the shade to the live model: a thread's alerts go when it is opened, answered or
 * resolved ([com.specwithcode.sync.AppModel.onThreadSeen]), and the rest follow the Needs-you
 * list ([ShadeReconciler]). Sample data never touches the shade.
 */
class AlertSync(context: Context, private val sessions: StateFlow<AppSession>) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val shade = ShadeReconciler(
        scope = scope,
        models = sessions.map { if (it.isSample) null else it.model },
        reconcile = { plan, judgedAt -> AgentAlerts.reconcile(appContext, plan, judgedAt) },
    )

    fun start() {
        // The first session at once, so a chat opened from a cold-start tap already clears.
        watch(sessions.value)
        scope.launch { sessions.collect(::watch) }
        shade.start()
    }

    private fun watch(session: AppSession) {
        // Called from the main thread and the engine's; AgentAlerts.clear takes a lock.
        if (!session.isSample) session.model.onThreadSeen = { AgentAlerts.clear(appContext, it) }
    }

    /** The app came to the front. */
    fun foreground() = shade.foreground()

    /** The app left the front; [changingConfigurations] for a rotation and the like. */
    fun background(changingConfigurations: Boolean) = shade.background(changingConfigurations)
}
