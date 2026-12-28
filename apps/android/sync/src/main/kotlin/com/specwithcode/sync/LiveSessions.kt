package com.specwithcode.sync

import com.specwithcode.transport.MachineConnection
import com.specwithcode.transport.RpcSocket
import com.specwithcode.transport.TransportException
import com.specwithcode.transport.call
import com.specwithcode.wire.AccessAnswerRequestInput
import com.specwithcode.wire.AccessRequestAnswer
import com.specwithcode.wire.AccessRequestScope
import com.specwithcode.wire.ChatAttachment
import com.specwithcode.wire.CoordinatorResult
import com.specwithcode.wire.CoordinatorSendInput
import com.specwithcode.wire.CoordinatorStartInput
import com.specwithcode.wire.DeliveryIntent
import com.specwithcode.wire.DispatchMode
import com.specwithcode.wire.InitialMessage
import com.specwithcode.wire.MessageDispatchCommand
import com.specwithcode.wire.ModelSelection
import com.specwithcode.wire.OrchestrationCommand
import com.specwithcode.wire.OrchestrationCommandSerializer
import com.specwithcode.wire.ProviderApprovalDecision
import com.specwithcode.wire.RpcMethod
import com.specwithcode.wire.RunInterruptCommand
import com.specwithcode.wire.RuntimeMode
import com.specwithcode.wire.RuntimeRequestRespondCommand
import com.specwithcode.wire.ServerError
import com.specwithcode.wire.SubscribeThreadInput
import com.specwithcode.wire.SubscribeThreadInputSerializer
import com.specwithcode.wire.ThreadLaunchInput
import com.specwithcode.wire.ThreadLaunchResult
import com.specwithcode.wire.ThreadProjection
import com.specwithcode.wire.ThreadShell
import com.specwithcode.wire.ThreadMetadataUpdateCommand
import com.specwithcode.wire.SearchThreadsInput
import com.specwithcode.wire.SearchThreadsResult
import com.specwithcode.wire.UserInputAnswer
import com.specwithcode.wire.WireJson
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.util.logging.Level
import kotlin.coroutines.cancellation.CancellationException

/** Open conversations: one live thread stream each, plus every command a chat sends. */
internal class SessionHub(private val engine: LiveEngine) {
    /** What [send] reads from engine state before it dispatches. */
    private data class Prepared(
        val controller: Controller?,
        val running: Boolean,
        val threadId: String?,
        val serverResolves: Boolean,
        /** What the machine stores: the words, with the written voice note when it reads one. */
        val text: String,
        val origin: com.specwithcode.wire.SpokenOrigin?,
        /** The chat whose suggestion this send hides, open or closed. */
        val session: ChatSession?,
    )

    /** A message on its way, shown until the machine echoes it. */
    internal class PendingMessage(
        val messageId: String,
        val text: String,
        /** For a coordinator send, which has no message id: the user messages already held at send time. */
        val knownAtSend: Set<String>?,
        /** The photos' local previews, shown until the machine's copy arrives. */
        val attachments: List<TranscriptAttachment> = emptyList(),
        /**
         * For a coordinator send: the id the machine derives for its message from the project and
         * the command (`coordinator-send:<project>:<command>`, a photo send adds `:<fingerprint>`).
         */
        val echoId: String? = null,
    )

    private inner class Controller(val session: ChatSession, val sync: ThreadSync = ThreadSync()) {
        val target: ChatTarget = session.id
        val environmentId: String = target.environmentId
        var threadId: String? = (target as? ChatTarget.Thread)?.thread?.threadId
        val restart = MutableStateFlow(0)
        var job: Job? = null
        val pending = mutableListOf<PendingMessage>()

        /** Echoes that already confirmed a pending message, so a redraw of the same projection never spends them again. */
        val consumedEchoes = mutableSetOf<String>()

        /** This phone's message id to the machine's id of the echo that confirmed it, newest last ([ChatState.sentEchoes]). */
        val echoed = LinkedHashMap<String, String>()
        var loadError: String? = null

        /** The coordinator does not exist yet and opening the chat must not create it. */
        var waitingForFirstSend = false

        /** The `coordinatorStart` id, reused when the call is retried. */
        val startCommandId: String = engine.newId()

        /** Whether a visit was sent, and the `latestRunCompletedAt` it was for, so each finished run is visited once. */
        var visitedRunKnown = false
        var visitedRun: Instant? = null

        /** The coordinator thread the project named when last read, so the chat follows a change of that name. */
        var namedCoordinator: String? = null

        /** A coordinator thread the machine did not have when subscribed; subscribed again once the shell shows it. */
        var missingThread: String? = null

        /**
         * A thread stream is open right now. Synchronization alone is not enough: without the
         * marker, `begin` reads a resumed thread as synchronized before any stream is open.
         */
        var streaming = false

        /** The stream stopped for a reason a resubscribe on this socket cannot fix; only a new socket retries it. */
        var heldOn: RpcSocket? = null

        /** When the current subscription started, by [LiveTiming.now], to throttle catch-ups on reopen. */
        var subscribedAt: Long? = null

        /** The thread list's `updatedAt` this chat last subscribed again to catch up with. */
        var caughtUpTo: Instant? = null

        /** Waits out the stale-thread grace before deciding the chat trails the list. */
        var lagJob: Job? = null

        /** What the machine's state looked like when last rendered, so a publish redraws only on a change. */
        var renderedMeta: Any? = null

        /** Persi or a project: the chat shows a coordinator thread. */
        val isCoordinator: Boolean get() = target !is ChatTarget.Thread

        /** The project the chat belongs to, once known. */
        val projectId: String?
            get() = when (val target = target) {
                is ChatTarget.Aide -> target.project.projectId
                is ChatTarget.Project -> target.project.projectId
                is ChatTarget.Thread -> sync.projection?.thread?.projectId
            }

        /**
         * Its computer was removed. Work that still holds the controller (a send in flight, a page
         * loading) draws nothing more into the forgotten chat.
         */
        var removed = false

        fun cancel() {
            job?.cancel()
            job = null
            lagJob?.cancel()
            lagJob = null
        }

        /** The shell row last rendered, so a shell change elsewhere on the machine skips this chat. */
        var renderedShellThread: ThreadShell? = null
        var renderedShellKnown = false

        /** The coordinator model a coordinator or Persi chat last showed, from its project's settings. */
        var renderedCoordinatorSelection: ModelSelection? = null

        /** What [render] derived from the projection last time, reused while it is the same object. */
        var derived: Derived? = null
    }

    /** Projection-derived chat state; rebuilding it maps the whole transcript. */
    private class Derived(
        val projection: ThreadProjection,
        val environmentId: String,
        val mode: String,
        val rows: List<TranscriptRow>,
        val isRunning: Boolean,
        val queuedCount: Int,
        val promptSuggestion: String?,
        val plan: PlanProgress?,
        val labels: Map<String, String>,
        val fleet: Map<String, String>,
        val nicknames: Map<String, String>,
    )

    private val controllers = HashMap<ChatTarget, Controller>()

    /** Thread state of recently closed chats, least recently closed first, so reopening one resumes from its sequence. */
    private val retained = LinkedHashMap<ChatTarget, ThreadSync>()

    // Following

    fun open(session: ChatSession) {
        engine.scope.launch {
            val existing = controllers[session.id]
            if (existing != null && existing.session === session) {
                // Opening a chat again catches it up, in case its stream stalled; not while its
                // subscription is still loading or has only just started.
                val started = existing.subscribedAt
                if (existing.sync.isSynchronized && (started == null || engine.timing.now() - started >= engine.timing.resyncIntervalMillis)) {
                    resync(existing)
                }
                return@launch
            }
            existing?.cancel()
            val controller = Controller(session, retained.remove(session.id) ?: ThreadSync())
            controllers[session.id] = controller
            controller.job = launch { follow(controller) }
        }
    }

    fun close(session: ChatSession) {
        engine.scope.launch {
            val controller = controllers[session.id] ?: return@launch
            if (controller.session !== session) return@launch
            controllers.remove(session.id)
            controller.cancel()
            // Kept so reopening resumes with `afterSequence` instead of downloading the thread again.
            if (engine.machines[controller.environmentId] == null) return@launch
            retained.remove(session.id)
            retained[session.id] = controller.sync
            while (retained.size > RETAINED_THREAD_LIMIT) retained.remove(retained.keys.first())
        }
    }

    /** Subscribes an open chat again on its machine's socket, resuming from the last sequence it applied. */
    private fun resync(controller: Controller) {
        val threadId = controller.threadId ?: return
        if (controllers[controller.target] !== controller || isHeld(controller, threadId)) return
        controller.heldOn = null
        controller.restart.value += 1
    }

    /** Every open chat catches up, as when the app returns to the front with sockets that stayed open. */
    fun resyncAll() {
        for (controller in controllers.values.toList()) resync(controller)
    }

    /**
     * Moves a chat to [threadId]: a coordinator the project now names, or the thread a send
     * started. Clears every stop, then subscribes.
     */
    private fun bind(controller: Controller, threadId: String) {
        val stopped = controller.missingThread != null || controller.heldOn != null
        controller.missingThread = null
        controller.heldOn = null
        controller.loadError = null
        if (controller.threadId == threadId) {
            // A stopped subscription of the same thread (a coordinator a send just created) starts again.
            if (stopped) controller.restart.value += 1
            return
        }
        controller.threadId = threadId
        controller.caughtUpTo = null
        controller.lagJob?.cancel()
        controller.lagJob = null
        controller.restart.value += 1
    }

    /** A stop that only a new socket, or the shell listing the thread, may lift. */
    private fun isHeld(controller: Controller, threadId: String): Boolean {
        if (controller.missingThread == threadId) return true
        val held = controller.heldOn ?: return false
        return held === engine.machines[controller.environmentId]?.connection?.socket?.value
    }

    /** A thread the shell no longer lists is gone; the chat does not loop on it. */
    private fun isGone(controller: Controller, threadId: String): Boolean {
        val entry = engine.machines[controller.environmentId] ?: return false
        if (entry.snapshot == null) return false
        return entry.thread(threadId) == null
    }

    /** A typed failure of the thread stream worth subscribing again for on the same socket. */
    private fun isRetryable(error: ServerError, controller: Controller, threadId: String): Boolean {
        when (error.kind) {
            is ServerError.Kind.Authorization, ServerError.Kind.Defect, ServerError.Kind.Interrupted -> return false
            else -> Unit
        }
        if (controller.missingThread == threadId) return false
        return !isGone(controller, threadId)
    }

    /**
     * A project's chat follows the coordinator thread the project names now, for example after the
     * coordinator moved to a fresh thread. Only a change of the name counts: a send can bind to a
     * new thread before the project names it, and must not be pulled back to the old one.
     */
    private fun followCoordinator(controller: Controller) {
        if (!controller.isCoordinator) return
        val current = controller.threadId ?: return
        val entry = engine.machines[controller.environmentId] ?: return
        val project = controller.projectId?.let { entry.project(it) } ?: return
        val id = (CoordinatorRouting.resolve(project) as? CoordinatorRouting.Resolution.Known)?.threadId ?: return
        if (id == controller.namedCoordinator) return
        val previous = controller.namedCoordinator
        controller.namedCoordinator = id
        if (previous == null || id == current) return
        bind(controller, id)
    }

    /** Subscribes again to a coordinator thread that was missing, once the shell shows it. */
    private fun retryMissingCoordinator(controller: Controller) {
        val missing = controller.missingThread ?: return
        val entry = engine.machines[controller.environmentId] ?: return
        val project = controller.projectId?.let { entry.project(it) } ?: return
        val named = project.workspaceSettings?.coordinatorThreadId?.ifEmpty { null }
        val target = named ?: missing
        // The same missing thread is tried again only once the shell lists it.
        if (target == missing && entry.thread(missing) == null) return
        controller.missingThread = null
        controller.heldOn = null
        if (controller.threadId == target) controller.restart.value += 1 else bind(controller, target)
    }

    /**
     * The thread list says the thread changed after what the open chat shows. Events can trail
     * the list briefly, so after the stale-thread grace a chat still behind subscribes again,
     * once per list value. This heals a stream that stalled on an open socket.
     */
    private fun checkBehind(controller: Controller) {
        if (controller.lagJob != null || !isBehind(controller)) return
        controller.lagJob = engine.scope.launch {
            delay(engine.timing.staleThreadGraceMillis)
            controller.lagJob = null
            if (controllers[controller.target] !== controller || !isBehind(controller)) return@launch
            val threadId = controller.threadId ?: return@launch
            val listed = engine.machines[controller.environmentId]?.thread(threadId)?.updatedAt ?: return@launch
            controller.caughtUpTo = listed
            syncLog.log(Level.INFO, "Chat trails the thread list; subscribing again")
            resync(controller)
        }
    }

    private fun isBehind(controller: Controller): Boolean {
        val threadId = controller.threadId ?: return false
        val projection = controller.sync.projection ?: return false
        val entry = engine.machines[controller.environmentId] ?: return false
        if (!entry.online || !entry.shell.isSynchronized || isHeld(controller, threadId)) return false
        val listed = entry.thread(threadId)?.updatedAt ?: return false
        controller.caughtUpTo?.let { if (listed <= it) return false }
        // A visit moves the thread's own `updatedAt` but not the projection's.
        return listed > maxOf(projection.updatedAt, projection.thread.updatedAt)
    }

    /** After every publish: coordinator moves, missing coordinators, stalled streams, visits and machine state. */
    fun published() {
        for (controller in controllers.values.toList()) {
            if (controller.threadId != null) {
                retryMissingCoordinator(controller)
                followCoordinator(controller)
                checkBehind(controller)
            }
            if (controller.renderedMeta != metaKey(controller)) render(controller)
        }
    }

    /** The machine state a chat's header and composer read. */
    private fun metaKey(controller: Controller): Any {
        val entry = engine.machines[controller.environmentId] ?: return "unknown"
        return listOf(
            entry.online, entry.isSettling(engine.timing.now()), engine.displayName(entry), entry.lastSeenAt, entry.record.enabled, entry.status.state, engine.canOperate(entry),
            // Rows, the suggestion, model names and the project header read these too.
            entry.settings?.promptSuggestions, machineLabels(), entry.config?.providers, projectOf(controller, entry),
            // Routed messages name machines the phone knows only from a roster too.
            engine.fleetNames, engine.fleetNicknames,
        )
    }

    private suspend fun follow(controller: Controller) {
        val entry = engine.machines[controller.environmentId]
        if (entry == null) {
            controller.loadError = SyncError.UnknownMachine.message
            render(controller)
            return
        }
        render(controller)
        combine(entry.connection.socket, controller.restart) { socket, _ -> socket }.collectLatest { socket ->
            if (socket == null) {
                render(controller)
                return@collectLatest
            }
            val threadId = controller.threadId ?: resolveCoordinator(controller, entry, socket)
            if (threadId == null) {
                render(controller)
                return@collectLatest
            }
            controller.threadId = threadId
            // Stopped for good on this socket (authorization, a defect, a gone thread): wait for the next.
            if (isHeld(controller, threadId)) {
                render(controller)
                return@collectLatest
            }
            followThread(controller, entry, socket, threadId)
        }
    }

    /** The coordinator thread of a project or Persi chat; null until it is known or a send creates it. */
    private suspend fun resolveCoordinator(controller: Controller, entry: LiveEngine.MachineEntry, socket: RpcSocket): String? {
        val ref = when (val target = controller.target) {
            is ChatTarget.Aide -> target.project
            is ChatTarget.Project -> target.project
            is ChatTarget.Thread -> return target.thread.threadId
        }
        // The shell names the coordinator; wait for it (shellChanged restarts this).
        val project = entry.project(ref.projectId)
        if (project == null) {
            if (entry.snapshot != null) controller.loadError = SyncError.ProjectNotFound.message
            return null
        }
        controller.loadError = null
        return when (val resolution = CoordinatorRouting.resolve(project)) {
            is CoordinatorRouting.Resolution.Known -> resolution.threadId.also { controller.namedCoordinator = it }
            is CoordinatorRouting.Resolution.NeedsStart -> {
                // Without starting it here (not asked to, or a pairing that may only read), the
                // default thread is followed, so a coordinator another device creates appears, as on iPhone.
                if (!controller.session.startsCoordinator || !engine.canOperate(entry)) return resolution.fallback
                try {
                    socket.call(
                        RpcMethod.CoordinatorStart,
                        CoordinatorStartInput(ref.projectId, controller.startCommandId),
                        CoordinatorStartInput.serializer(),
                        CoordinatorResult.serializer(),
                    ).threadId
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // The default id still subscribes; a send creates it.
                    syncLog.log(Level.INFO, "Coordinator start failed: ${e.message}")
                    resolution.fallback
                }
            }
        }
    }

    /** HTTP snapshot, then `subscribeThread` from its sequence; resubscribes with backoff on the same socket. */
    private suspend fun followThread(controller: Controller, entry: LiveEngine.MachineEntry, socket: RpcSocket, threadId: String) {
        controller.waitingForFirstSend = false
        controller.streaming = false
        controller.subscribedAt = engine.timing.now()
        // Without the server's completion marker a resumed stream never says `synchronized`. Read
        // again per subscription: the config may land after the socket does.
        var marker = entry.config?.threadResumeCompletionMarker == true
        // A held projection of this thread (a reopened chat, a resync) resumes from its sequence
        // instead of downloading the thread again.
        val held = controller.sync.threadId == threadId && controller.sync.hasProjection
        controller.sync.begin(threadId, awaitsMarker = marker)
        render(controller)
        if (!held) seedThread(controller, entry, threadId)
        // The config may have landed while the snapshot loaded.
        val latest = entry.config?.threadResumeCompletionMarker == true
        if (latest != marker) {
            marker = latest
            if (!marker) controller.sync.begin(threadId, awaitsMarker = false)
        }
        var failures = 0
        // Streams that ended without a typed failure; reset only once a stream synchronizes, so a
        // server that keeps ending it at once backs off, as on iPhone.
        var ends = 0
        while (true) {
            var ended = false
            try {
                // A bounded snapshot is fine: older history is paged with loadEarlier.
                val input = SubscribeThreadInput(
                    threadId,
                    afterSequence = controller.sync.resumeSequence,
                    requestCompletionMarker = marker.takeIf { it },
                    acceptBoundedSnapshot = true,
                    // One long turn is windowed too, as on the web; older rows page in below its start.
                    boundLongTurns = true,
                )
                // A snapshot seeded over HTTP waits for the marker on a server that sends one, so
                // that frame redraws the chat; without the marker the open stream is live at once.
                if (marker && controller.sync.isSynchronized) controller.sync.begin(threadId, awaitsMarker = true)
                controller.streaming = true
                render(controller)
                socket.stream(RpcMethod.SubscribeThread.tag, WireJson.encodeToJsonElement(SubscribeThreadInputSerializer, input)).collect { values ->
                    val update = controller.sync.apply(values)
                    if (update != null) {
                        failures = 0
                        if (update.isSynchronized) ends = 0
                        controller.loadError = null
                        render(controller)
                    }
                }
                controller.streaming = false
                ended = true
            } catch (e: CancellationException) {
                controller.streaming = false
                throw e
            } catch (e: Exception) {
                // Every end of the stream, typed or not, leaves the chat stale until it is open again.
                controller.streaming = false
                if (e !is ServerError) ended = true
                syncLog.log(Level.INFO, "Thread stream ended for $threadId: ${e.message}")
                // A revoked pairing leaves the socket open: check the token before resubscribing.
                engine.verifyAfterFailure(entry, e)
                if (e is ServerError) {
                    // A coordinator that does not exist yet appears once a message starts it.
                    if (controller.isCoordinator && entry.thread(threadId) == null && controller.threadId == threadId) {
                        controller.missingThread = threadId
                        // An empty conversation, not a lost one: drop what the snapshot said.
                        controller.loadError = null
                    }
                    // A coordinator that does not exist yet is an empty conversation; any other
                    // thread that never loaded says so.
                    if (!controller.sync.hasProjection && controller.missingThread != threadId) controller.loadError = e.message
                    render(controller)
                    if (!isRetryable(e, controller, threadId)) {
                        controller.heldOn = socket
                        render(controller)
                        return
                    }
                }
            }
            if (entry.connection.socket.value !== socket) return
            // A thread the shell no longer lists is not subscribed again on this socket.
            if (isGone(controller, threadId)) {
                controller.heldOn = socket
                render(controller)
                return
            }
            // The stream is down while it waits: the chat reads stale until it catches up again.
            marker = entry.config?.threadResumeCompletionMarker == true
            controller.sync.begin(threadId, awaitsMarker = marker)
            render(controller)
            if (ended) ends += 1
            delay(engine.timing.resubscribeDelay(maxOf(failures, ends)))
            failures += 1
            if (entry.connection.socket.value !== socket) return
        }
    }

    private suspend fun seedThread(controller: Controller, entry: LiveEngine.MachineEntry, threadId: String) {
        try {
            withTimeoutOrNull(5_000) { entry.connection.status.first { it.state == MachineConnection.State.CONNECTED } } ?: return
            val (route, auth) = entry.connection.currentAuth()
            // The recent window first, with a cursor for older pages; an older machine without
            // the route sends the whole thread.
            val snapshot = when (val bounded = engine.http.threadBoundedSnapshot(auth, route.httpBase, threadId)) {
                is com.specwithcode.transport.MachineHttp.BoundedThread.Present -> bounded.snapshot
                com.specwithcode.transport.MachineHttp.BoundedThread.Missing -> null
                com.specwithcode.transport.MachineHttp.BoundedThread.Unsupported -> engine.http.threadSnapshot(auth, route.httpBase, threadId)
            }
            if (snapshot != null) {
                controller.sync.seed(snapshot)
                controller.loadError = null
            } else if (!controller.sync.hasProjection && !(controller.isCoordinator && entry.thread(threadId) == null)) {
                // A coordinator the shell does not list yet is not lost: a message starts it.
                controller.loadError = "This conversation is no longer on ${entry.label}."
            }
            render(controller)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // The stream sends its own snapshot.
            syncLog.log(Level.INFO, "Thread snapshot failed for $threadId: ${e.message}")
        }
    }

    /** Fetches the open chat's next older page, once at a time, and merges it into what is held. */
    fun loadEarlier(session: ChatSession) {
        engine.scope.launch {
            val controller = controllers[session.id]?.takeIf { it.session === session } ?: return@launch
            val threadId = controller.threadId ?: return@launch
            val entry = engine.machines[controller.environmentId] ?: return@launch
            val cursor = controller.sync.history.historyCursor ?: return@launch
            val request = controller.sync.beginHistoryPage(threadId, cursor) ?: return@launch
            render(controller)
            try {
                val (route, auth) = entry.connection.currentAuth()
                val page = engine.http.threadHistoryPage(auth, route.httpBase, threadId, cursor)
                controller.sync.applyHistoryPage(threadId, request, page)
            } catch (e: CancellationException) {
                controller.sync.failHistoryPage(threadId, request, "Earlier messages did not load.")
                throw e
            } catch (e: Exception) {
                syncLog.log(Level.INFO, "History page failed for $threadId: ${e.message}")
                controller.sync.failHistoryPage(threadId, request, "Earlier messages did not load. ${SyncError.wrap(e).message}".trim())
            } finally {
                if (controllers[session.id] === controller) render(controller)
            }
        }
    }

    /** Each online machine's archived threads, for links the live lists do not hold. */
    suspend fun archivedThreadLinkMachines(): List<ThreadLinkResolver.Machine> {
        // Only machines whose live shell has loaded, so their live list has already said missing.
        val online = withContext(engine.engineDispatcher) { engine.machines.values.filter { it.online && it.snapshot != null }.map { it.environmentId } }
        // Asked side by side with a time limit each, so one stalled machine cannot hold the link.
        return coroutineScope {
            online.map { environmentId ->
                async {
                    val archived = try {
                        withTimeoutOrNull(ARCHIVED_LOOKUP_MILLIS) {
                            withRetry(environmentId) { socket ->
                                socket.call(
                                    RpcMethod.OrchestrationGetArchivedShellSnapshot,
                                    com.specwithcode.wire.EmptyInput(),
                                    com.specwithcode.wire.EmptyInput.serializer(),
                                    com.specwithcode.wire.ArchivedShellSnapshot.serializer(),
                                )
                            }
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        syncLog.log(Level.INFO, "Archived threads unavailable on $environmentId: ${e.message}")
                        null
                    }
                    if (archived == null) syncLog.log(Level.INFO, "Archived threads on $environmentId: no answer in time")
                    archived?.let { snapshot ->
                        ThreadLinkResolver.Machine(
                            environmentId,
                            snapshot.threads.map { ThreadLinkResolver.Thread(it.id, it.title, isDeleted = it.deletedAt != null) },
                        )
                    }
                }
            }.awaitAll().filterNotNull()
        }
    }

    fun shellChanged(environmentId: String) {
        val entry = engine.machines[environmentId]
        for (controller in controllers.values.toList()) {
            if (controller.environmentId != environmentId) continue
            if (controller.threadId == null && !controller.waitingForFirstSend) controller.restart.value += 1
            if (controller.threadId != null) {
                retryMissingCoordinator(controller)
                followCoordinator(controller)
            }
            // A chat reads only its own thread's shell row; other threads' changes leave it as is.
            val threadId = controller.threadId
            if (threadId != null && controller.renderedShellKnown && entry?.thread(threadId) === controller.renderedShellThread &&
                coordinatorSelection(controller, entry) == controller.renderedCoordinatorSelection &&
                controller.renderedMeta == metaKey(controller)
            ) {
                continue
            }
            render(controller)
        }
    }

    fun machineChanged(environmentId: String) {
        controllers.values.filter { it.environmentId == environmentId }.forEach(::render)
    }

    /**
     * The computer was removed from this phone: its chats stop following it and forget what they
     * showed (transcript, title, pending messages), in memory and in the sessions the model keeps.
     * A screen still showing one sees that the computer is no longer paired, never its rows.
     */
    fun machineRemoved(environmentId: String) {
        retained.keys.removeAll { it.environmentId == environmentId }
        for (controller in controllers.values.filter { it.environmentId == environmentId }) {
            controllers.remove(controller.target)
            controller.removed = true
            controller.cancel()
            controller.pending.clear()
            controller.echoed.clear()
            controller.loadError = SyncError.UnknownMachine.message
            controller.session.update { ChatSession.forgotten() }
        }
        engine.model.forgetMachineSessions(environmentId)
    }

    // Rendering

    /** A coordinator or Persi chat's saved coordinator model, from its project's settings. */
    private fun coordinatorSelection(controller: Controller, entry: LiveEngine.MachineEntry?): ModelSelection? {
        if (entry == null) return null
        val projectId = (controller.target as? ChatTarget.Aide)?.project?.projectId
            ?: (controller.target as? ChatTarget.Project)?.project?.projectId
            ?: return null
        return entry.project(projectId)?.workspaceSettings?.coordinatorModelSelection
    }

    /** The project a chat's header and composer read: its own, or its thread's. */
    private fun projectOf(controller: Controller, entry: LiveEngine.MachineEntry): com.specwithcode.wire.ProjectShell? {
        val id = controller.projectId ?: controller.threadId?.let { entry.thread(it) }?.projectId ?: return null
        return entry.project(id)
    }

    private fun render(controller: Controller) {
        if (controller.removed) return
        val entry = engine.machines[controller.environmentId]
        val projection = controller.sync.projection
        if (projection != null) reconcilePending(controller)
        val online = entry?.online == true
        val mode = entry?.settings?.promptSuggestions ?: "all"
        val derived = projection?.let { derive(controller, it, mode) }
        controller.renderedMeta = metaKey(controller)
        // A new run's suggestion replaces the last; a sent one stays hidden until the next run.
        if (projection != null) controller.session.suggestion.update(projection.latestRun?.id, derived?.promptSuggestion)
        val name = entry?.let { engine.displayName(it) }
        val project = entry?.let { projectOf(controller, it) }
        val projectTitle = project?.displayTitle?.trim()?.ifEmpty { null }
        val rows = (derived?.rows ?: emptyList()) +
            controller.pending.map { TranscriptRow("pending:${it.messageId}", TranscriptRow.Kind.User(it.text, UserMessageState.Sending, it.attachments), messageId = it.messageId) }
        val shellThread = controller.threadId?.let { entry?.thread(it) }
        controller.renderedShellThread = shellThread
        controller.renderedShellKnown = controller.threadId != null
        val loaded = projection != null || controller.waitingForFirstSend || controller.loadError != null || controller.missingThread != null
        val history = controller.sync.history
        // A coordinator's model: the project's saved choice, else the model its thread runs.
        val projectSelection = coordinatorSelection(controller, entry)
        controller.renderedCoordinatorSelection = projectSelection
        val coordinatorModel = if (controller.target is ChatTarget.Thread || entry == null) {
            null
        } else {
            (projectSelection ?: shellThread?.modelSelection ?: project?.let { engine.inheritedCoordinatorModel(entry, it) })
                ?.let { engine.modelName(it, entry) }
        }
        controller.session.update { state ->
            state.copy(
                title = if (controller.target is ChatTarget.Thread) {
                    (projection?.thread?.title ?: shellThread?.title)?.trim()?.ifEmpty { null }?.let(ThreadTitle::shown) ?: state.title
                } else {
                    // A coordinator chat keeps its project's title, renamed or not.
                    projectTitle ?: state.title
                },
                subtitle = when {
                    name == null -> state.subtitle
                    controller.target !is ChatTarget.Thread -> "Coordinator · $name"
                    projectTitle != null -> ChatSession.threadSubtitle(projectTitle, name, project?.isPersonal == true)
                    else -> state.subtitle
                },
                projectTitle = if (controller.target is ChatTarget.Thread) projectTitle ?: state.projectTitle else state.projectTitle,
                machineLastSeenAt = entry?.lastSeenAt,
                machineSettling = entry?.isSettling(engine.timing.now()) == true,
                rows = rows,
                isLoaded = state.isLoaded || loaded,
                isStale = !online || (projection != null && (!controller.sync.isSynchronized || !controller.streaming)),
                isRunning = derived?.isRunning ?: false,
                queuedCount = derived?.queuedCount ?: 0,
                sentEchoes = controller.echoed.toMap(),
                promptSuggestion = controller.session.suggestion.visible,
                plan = derived?.plan,
                machineLabel = name ?: state.machineLabel,
                machineOnline = online,
                sendBlockedReason = blockedReason(controller.target),
                teamRulesNotice = TeamRulesNotice.make(
                    entry?.teamRules?.let(TeamRulesInfo::from),
                    shellThread?.origin?.carried,
                    shellThread?.let { RuntimeModeChoice.fromRaw(it.runtimeMode.rawValue) },
                    shellThread?.let { ThreadRef(controller.target.environmentId, it.id) },
                ),
                loadError = if (projection != null) null else controller.loadError,
                hasMoreHistory = projection != null && history.canLoadEarlier,
                historyGeneration = history.generation,
                historyCursor = history.historyCursor,
                historyPin = projection?.visibleTurnItems?.firstOrNull()?.takeIf { ThreadHistory.key(it) == history.windowTurnStartKey }?.id,
                loadingEarlier = history.loading,
                earlierError = history.error,
                coordinatorModel = coordinatorModel,
                canEditCoordinatorModel = controller.target !is ChatTarget.Thread && entry != null && online && engine.canOperate(entry),
            )
        }
        markVisited(controller, entry)
    }

    private fun derive(controller: Controller, projection: ThreadProjection, mode: String): Derived {
        val labels = machineLabels()
        val fleet = engine.fleetNames
        val nicknames = engine.fleetNicknames
        controller.derived?.let {
            if (it.projection === projection && it.environmentId == controller.environmentId && it.mode == mode && it.labels == labels &&
                it.fleet == fleet && it.nicknames == nicknames
            ) return it
        }
        val resolver: (String) -> String = { id -> labels[id] ?: MachineNickname.resolve(id, fleet[id].orEmpty(), nicknames) }
        return Derived(
            projection = projection,
            environmentId = controller.environmentId,
            mode = mode,
            labels = labels,
            fleet = fleet,
            nicknames = nicknames,
            rows = TranscriptMapper.rows(projection, controller.environmentId, resolver),
            isRunning = TranscriptMapper.isRunning(projection),
            queuedCount = TranscriptMapper.queuedCount(projection),
            promptSuggestion = TranscriptMapper.promptSuggestion(projection, mode),
            plan = TranscriptMapper.planProgress(projection),
        ).also { controller.derived = it }
    }

    /** Each paired machine's display name by environment id, for routed messages. */
    private fun machineLabels(): Map<String, String> {
        val nicknames = engine.fleetNicknames
        return engine.machines.mapValues { (_, entry) -> engine.displayName(entry, nicknames) }
    }

    /** Marks an open thread read once per finished run, like the web app does on view. */
    private fun markVisited(controller: Controller, entry: LiveEngine.MachineEntry?) {
        val threadId = controller.threadId ?: return
        val thread = entry?.thread(threadId) ?: return
        if (!entry.online || !engine.canOperate(entry) || !thread.isUnread) return
        val run = thread.latestRunCompletedAt
        if (controller.visitedRunKnown && controller.visitedRun == run) return
        controller.visitedRunKnown = true
        controller.visitedRun = run
        // A server-clock watermark, never the phone's clock, which may run ahead of the machine.
        val visitedAt = maxOf(thread.updatedAt, run ?: thread.updatedAt)
        engine.scope.launch {
            runCatching { dispatch(OrchestrationCommand.visit(engine.newId(), threadId, visitedAt), controller.environmentId) }
        }
    }

    private fun reconcilePending(controller: Controller) {
        val projection = controller.sync.projection ?: return
        if (controller.pending.isEmpty()) return
        val unconfirmed = unconfirmed(controller.pending, TranscriptMapper.receivedUserMessages(projection), controller.consumedEchoes, controller.echoed)
        controller.pending.retainAll { it in unconfirmed }
        while (controller.echoed.size > ECHOES_KEPT) controller.echoed.remove(controller.echoed.keys.first())
    }

    /** Why nothing can be sent to the machine at all: switched off, paired again or too old. */
    private fun machineBlock(entry: LiveEngine.MachineEntry): String? {
        val name = engine.displayName(entry)
        if (!entry.record.enabled) return "Turn on the connection to $name to send messages."
        return when (entry.status.state) {
            MachineConnection.State.NEEDS_REPAIR -> "Connect to $name again to send messages."
            MachineConnection.State.UNSUPPORTED -> "Update Persi to send messages to $name."
            else -> null
        }
    }

    /**
     * Why the composer is off, when it is. Port of the iOS `blockedReason`, in its order, after
     * the machine's own blocks. [offline] false leaves the machine being offline to the send,
     * which waits a moment for it.
     */
    private fun blockedReason(target: ChatTarget, offline: Boolean = true): String? {
        val entry = engine.machines[target.environmentId] ?: return SyncError.UnknownMachine.message
        machineBlock(entry)?.let { return it }
        val controller = controllers[target]
        val projection = controller?.sync?.projection
        val threadId = (target as? ChatTarget.Thread)?.thread?.threadId
        val shell = (controller?.threadId ?: threadId)?.let { entry.thread(it) }
        if (threadId != null) {
            // The shell drops a deleted thread at once, so the projection is what still knows.
            if (projection?.thread?.deletedAt != null) return DELETED_REASON
            if (projection?.thread?.movedTo?.isHandoff == true) return HANDED_OFF_REASON
            handoffBlock(entry.thread(threadId))?.let { return it }
        }
        if (offline && !entry.online) return SyncError.MachineOffline(engine.displayName(entry)).message
        if (!engine.canOperate(entry)) return COMPOSER_READ_ONLY_REASON
        val project = (controller?.projectId ?: (target as? ChatTarget.Aide)?.project?.projectId ?: (target as? ChatTarget.Project)?.project?.projectId
            ?: shell?.projectId)?.let { entry.project(it) }
        if (project != null) {
            if (project.isArchived) return "This project is archived."
            if (threadId == null && project.isPaused) return "This project is paused. Resume it to send messages."
        }
        if (threadId != null) {
            val archived = shell?.isArchived ?: (projection?.thread?.archivedAt != null)
            if (archived) return "This thread is archived."
        }
        return null
    }

    // Commands

    /**
     * The ids a send carries to the machine. An utterance keeps its own, so a second delivery of
     * it is the same command there and runs once.
     */
    internal fun sendIds(utteranceId: String?): Pair<String, String> {
        val key = utteranceMessageId(utteranceId) ?: return engine.newId() to engine.newId()
        return "utterance-$key" to key
    }

    suspend fun send(
        text: String,
        images: List<OutgoingImage>,
        target: ChatTarget,
        modelSelection: ModelSelection? = null,
        utteranceId: String? = null,
        spoken: SpokenSend? = null,
    ) {
        val words = text.trim()
        if (words.isEmpty() && images.isEmpty()) throw SyncError.EmptyMessage
        PhotoLimits.check(images)
        val (commandId, messageId) = sendIds(utteranceId)
        val sendId = engine.newId()
        // What preparing already changed, for the cleanup: a cancel can land as the preparation
        // hands back, after it added the row and hid the suggestion but before its result arrives.
        var began = false
        var beganSession: ChatSession? = null
        var beganController: Controller? = null
        try {
            val prepared = withContext(engine.engineDispatcher) {
                blockedReason(target, offline = false)?.let { throw SyncError.SendBlocked(it) }
                began = true
                // Said again, an utterance shows no second "sending" row: the machine may hold the first.
                // Keyed as its message id is, so one utterance in another letter case is the same.
                val again = utteranceId?.let { !engine.attemptedUtterances.add(if (commandId == "utterance-$messageId") messageId else it) } ?: false
                val entry = engine.machines[target.environmentId]
                val descriptor = entry?.status?.descriptor ?: entry?.config?.environment
                // Words said aloud go alone, with where they were said beside them, only to a
                // coordinator on a machine that knows it; anything else carries the written note (1886).
                val origin = if (target !is ChatTarget.Thread && SpokenSend.understood(descriptor?.capabilities)) spoken?.origin else null
                val body = if (origin == null) spoken?.written(words) ?: words else words
                val controller = controllers[target]
                val projection = controller?.sync?.projection
                val known = if (target is ChatTarget.Thread) null else {
                    projection?.let { TranscriptMapper.receivedUserMessages(it).map { m -> m.messageId }.toSet() } ?: emptySet()
                }
                val session = controller?.session ?: engine.model.cachedSession(target)
                beganSession = session
                beganController = controller
                session?.suggestion?.begin(sendId)
                session?.update { state -> state.copy(lastError = null, promptSuggestion = session.suggestion.visible) }
                controller?.let {
                    if (!again) it.pending += PendingMessage(messageId, body, known, images.map { image -> image.transcriptAttachment }, coordinatorEchoId(target, commandId))
                    render(it)
                }
                Prepared(
                    controller,
                    projection?.activeRun != null,
                    (target as? ChatTarget.Thread)?.thread?.threadId,
                    descriptor?.capabilities?.serverResolvedCommandContext == true,
                    body,
                    origin,
                    session,
                )
            }
            // Staged once, before the send's own retries, so a retried send reuses the same ids.
            val attachments = upload(images, target.environmentId)
            val threadId = prepared.threadId
            if (threadId != null) {
                val command = MessageDispatchCommand(
                    commandId = commandId,
                    threadId = threadId,
                    messageId = messageId,
                    text = prepared.text,
                    // A server that resolves command context picks the mode from its own state
                    // (client-runtime commands.ts); older servers get the local guess.
                    dispatchMode = if (prepared.running && !prepared.serverResolves) DispatchMode.QueueAfterActive else DispatchMode.StartImmediately,
                    deliveryIntent = if (prepared.serverResolves) DeliveryIntent.Auto else null,
                    modelSelection = modelSelection,
                    attachments = attachments,
                )
                dispatch(OrchestrationCommand.MessageDispatch(command), target.environmentId)
            } else {
                val projectId = (target as? ChatTarget.Aide)?.project?.projectId ?: (target as ChatTarget.Project).project.projectId
                val result = withRetry(target.environmentId) { socket ->
                    socket.call(
                        RpcMethod.CoordinatorSend,
                        CoordinatorSendInput(projectId, commandId, prepared.text, attachments = attachments.ifEmpty { null }, spoken = prepared.origin),
                        CoordinatorSendInput.serializer(),
                        CoordinatorResult.serializer(),
                    )
                }
                // The chat follows the thread the send went to, also when the project still names another.
                withContext(engine.engineDispatcher) { controllers[target]?.let { bind(it, result.threadId) } }
            }
            withContext(engine.engineDispatcher) {
                prepared.session?.let { session ->
                    session.suggestion.finish(sendId, accepted = true)
                    session.update { it.copy(promptSuggestion = session.suggestion.visible) }
                }
            }
        } catch (e: Exception) {
            // Refused before anything changed: nothing to undo, and the refusal is the caller's to show.
            if (!began) throw e
            val error = SyncError.wrap(e)
            // A cancelled send is not a failure to show: only its row and suggestion are undone.
            val shown = if (e is CancellationException) null else error.message
            val controller = beganController
            withContext(NonCancellable + engine.engineDispatcher) {
                beganSession?.let { session ->
                    session.suggestion.finish(sendId, accepted = false)
                    session.update { it.copy(promptSuggestion = session.suggestion.visible, lastError = shown ?: it.lastError) }
                }
                (controllers[target] ?: controller?.takeUnless { it.removed })?.let {
                    it.pending.removeAll { p -> p.messageId == messageId }
                    if (shown != null) it.session.update { state -> state.copy(lastError = shown) }
                    render(it)
                }
            }
            throw error
        }
    }

    /**
     * Sends a recorded voice or video memo for the machine to answer (1810). With the person's
     * consent, `attachments.createUploadUrl` names it, the bytes go to the signed URL, and the
     * upload's reply carries the machine's answer and the request it heard.
     */
    suspend fun analyzeRecording(data: ByteArray, mime: String, target: ChatTarget, consent: Boolean): RecordingAnalysis {
        if (!consent) throw SyncError.SendBlocked("Allow the recording to be sent first.")
        val entry = withContext(engine.engineDispatcher) { engine.machines[target.environmentId] } ?: throw SyncError.UnknownMachine
        val video = mime.startsWith("video/")
        val payload = JsonObject(
            mapOf(
                "type" to JsonPrimitive(if (video) "video" else "audio"),
                "consent" to JsonPrimitive(true),
                "name" to JsonPrimitive(if (video) "memo.mov" else "memo.m4a"),
                "mimeType" to JsonPrimitive(mime),
                "sizeBytes" to JsonPrimitive(data.size),
            ),
        )
        val (relativeUrl, route) = withRetry(target.environmentId) { socket ->
            val fields = socket.call(RpcMethod.AttachmentsCreateUploadUrl.tag, payload) as? JsonObject
            val relativeUrl = fields?.string("relativeUrl") ?: throw TransportException.InvalidResponse("upload ticket")
            relativeUrl to (entry.connection.routeOf(socket) ?: throw TransportException.Closed())
        }
        // Unlike a photo, the upload is the request: the machine answers it, so it goes once, as on
        // iPhone. A lost reply is not sent again.
        val response = try {
            entry.connection.uploadSigned(data, mime, relativeUrl, route)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw SyncError.wrap(e)
        }
        return RecordingAnalysis.decode(response)
    }

    /**
     * Stages each photo on the machine: `attachments.createUploadUrl` names it, then its bytes go
     * to the signed URL on the route in use. A send claims the pending ids into its thread;
     * abandoned uploads expire on the machine.
     */
    private suspend fun upload(images: List<OutgoingImage>, environmentId: String): List<ChatAttachment> {
        if (images.isEmpty()) return emptyList()
        val entry = withContext(engine.engineDispatcher) { engine.machines[environmentId] } ?: throw SyncError.UnknownMachine
        return images.map { image ->
            val payload = JsonObject(
                mapOf(
                    "type" to JsonPrimitive("image"),
                    "name" to JsonPrimitive(image.name),
                    "mimeType" to JsonPrimitive(image.mimeType),
                    "sizeBytes" to JsonPrimitive(image.data.size),
                ),
            )
            // The ticket and its upload go together on the route that issued it: if the phone moves
            // from the local network to the relay in between, the retry asks for a fresh ticket.
            val attachmentId = withRetry(environmentId) { socket ->
                val fields = socket.call(RpcMethod.AttachmentsCreateUploadUrl.tag, payload) as? JsonObject
                val attachmentId = fields?.string("attachmentId")
                val relativeUrl = fields?.string("relativeUrl")
                if (attachmentId == null || relativeUrl == null) throw TransportException.InvalidResponse("upload ticket")
                val route = entry.connection.routeOf(socket) ?: throw TransportException.Closed()
                entry.connection.uploadSigned(image.data, image.mimeType, relativeUrl, route)
                attachmentId
            }
            ChatAttachment(type = "image", id = attachmentId, name = image.name, mimeType = image.mimeType, sizeBytes = image.data.size)
        }
    }

    /**
     * A signed, absolute URL for a message's attachment. The route comes from the socket that
     * answered, not the published status, which can lag behind during a reconnect.
     */
    suspend fun attachmentURL(attachment: TranscriptAttachment, environmentId: String): String? {
        val entry = withContext(engine.engineDispatcher) { engine.machines[environmentId] } ?: return null
        if (entry.connection.socket.value == null) return null
        val payload = JsonObject(
            mapOf(
                "resource" to JsonObject(
                    mapOf(
                        "_tag" to JsonPrimitive("attachment"),
                        "attachmentId" to JsonPrimitive(attachment.id),
                        "fileName" to JsonPrimitive(attachment.name),
                        "mimeType" to JsonPrimitive(attachment.mimeType),
                        "disposition" to JsonPrimitive("inline"),
                    ),
                ),
            ),
        )
        return withRetry(environmentId) { socket ->
            val relative = (socket.call(RpcMethod.AssetsCreateUrl.tag, payload) as? JsonObject)?.string("relativeUrl")
                ?: throw TransportException.InvalidResponse("asset url")
            val route = entry.connection.routeOf(socket) ?: throw TransportException.Closed()
            resolveRelative(route.httpBase, relative) ?: throw TransportException.InvalidAddress(relative)
        }
    }

    suspend fun stop(target: ChatTarget) {
        val (threadId, runId) = withContext(engine.engineDispatcher) {
            val entry = engine.machines[target.environmentId] ?: throw SyncError.UnknownMachine
            val threadId = threadIdFor(target) ?: throw SyncError.NothingRunning
            val runId = controllers[target]?.sync?.projection?.activeRun?.id ?: entry.thread(threadId)?.activeRunId
            threadId to (runId ?: throw SyncError.NothingRunning)
        }
        dispatch(OrchestrationCommand.RunInterrupt(RunInterruptCommand(engine.newId(), threadId, runId, holdQueue = true)), target.environmentId)
    }

    suspend fun respond(requestId: String, target: ChatTarget, decision: ApprovalDecision) {
        val (threadId, isQuestion) = withContext(engine.engineDispatcher) {
            val entry = engine.machines[target.environmentId] ?: throw SyncError.UnknownMachine
            if (!engine.canOperate(entry)) throw SyncError.SendBlocked(COMPOSER_READ_ONLY_REASON)
            val threadId = threadIdFor(target) ?: throw SyncError.RequestGone
            // A question takes accept or cancel; the approval words map onto those.
            threadId to (controllers[target]?.sync?.projection?.runtimeRequest(requestId)?.kind?.isUserInput == true)
        }
        val wire = when (decision) {
            ApprovalDecision.Approve -> ProviderApprovalDecision.Accept
            ApprovalDecision.ApproveForSession -> if (isQuestion) ProviderApprovalDecision.Accept else ProviderApprovalDecision.AcceptForSession
            ApprovalDecision.ApproveAlways -> if (isQuestion) ProviderApprovalDecision.Accept else ProviderApprovalDecision.AcceptAlways
            ApprovalDecision.Deny -> if (isQuestion) ProviderApprovalDecision.Cancel else ProviderApprovalDecision.Decline
            ApprovalDecision.Cancel -> ProviderApprovalDecision.Cancel
        }
        val command = RuntimeRequestRespondCommand(engine.newId(), threadId, requestId, decision = wire)
        dispatch(OrchestrationCommand.RuntimeRequestRespond(command), target.environmentId)
    }

    /** Answers a question card's questions, by question id, on the thread that asked. */
    suspend fun answerQuestions(answers: Map<String, UserInputAnswer>, requestId: String, target: ChatTarget) {
        val threadId = withContext(engine.engineDispatcher) {
            val entry = engine.machines[target.environmentId] ?: throw SyncError.RequestGone
            val threadId = threadIdFor(target) ?: throw SyncError.RequestGone
            if (!engine.canOperate(entry)) throw SyncError.SendBlocked(COMPOSER_READ_ONLY_REASON)
            threadId
        }
        val command = RuntimeRequestRespondCommand(engine.newId(), threadId, requestId, answers = answers)
        dispatch(OrchestrationCommand.RuntimeRequestRespond(command), target.environmentId)
    }

    /**
     * One request per online machine, side by side; a machine that is offline, refuses or runs a
     * build without the method adds nothing. Each match is keyed by the machine that answered,
     * so it can only name that machine's threads.
     */
    suspend fun searchThreadContent(text: String): List<ThreadContentMatch> {
        val query = SearchThreadsInput.query(text) ?: return emptyList()
        val online = withContext(engine.engineDispatcher) {
            engine.machines.values.filter { it.record.enabled && it.online }.map { it.environmentId }
        }
        val payload = WireJson.encodeToJsonElement(SearchThreadsInput.serializer(), SearchThreadsInput(query))
        return kotlinx.coroutines.supervisorScope {
            online.map { environmentId ->
                async {
                    try {
                        val result = withRetry(environmentId) { socket ->
                            WireJson.decodeFromJsonElement(SearchThreadsResult.serializer(), socket.call(RpcMethod.OrchestrationSearchThreads.tag, payload))
                        }
                        result.matches.map { ThreadContentMatch(ThreadRef(environmentId, it.threadId), it.snippet, it.messageCreatedAt) }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        syncLog.log(Level.INFO, "Thread search unavailable on $environmentId: ${e.message}")
                        emptyList()
                    }
                }
            }.awaitAll().flatten()
        }
    }

    suspend fun answerAccess(request: AccessRequestRow, target: ChatTarget, answer: AccessAnswer) {
        val wire = when (answer) {
            is AccessAnswer.Allow -> AccessRequestAnswer.Allow(
                if (answer.scope == AccessScope.Machine) AccessRequestScope.Machine else AccessRequestScope.Thread,
            )
            AccessAnswer.Deny -> AccessRequestAnswer.Deny
        }
        val payload = WireJson.encodeToJsonElement(AccessAnswerRequestInput.serializer(), AccessAnswerRequestInput(request.threadId, request.itemId, wire))
        withRetry(target.environmentId) { it.call(RpcMethod.AccessAnswerRequest.tag, payload) }
    }

    suspend fun perform(action: ThreadAction, thread: ThreadRef) {
        val commandId = engine.newId()
        val id = thread.threadId
        val command: OrchestrationCommand = when (action) {
            ThreadAction.Pin -> OrchestrationCommand.ThreadPin(commandId, id)
            ThreadAction.Unpin -> OrchestrationCommand.ThreadUnpin(commandId, id)
            ThreadAction.Resolve -> OrchestrationCommand.ThreadSettle(commandId, id)
            ThreadAction.Unresolve -> OrchestrationCommand.ThreadUnsettle(commandId, id)
            ThreadAction.Archive -> OrchestrationCommand.ThreadArchive(commandId, id)
            ThreadAction.Delete -> OrchestrationCommand.ThreadDelete(commandId, id)
            ThreadAction.MarkUnread -> {
                // An open chat would otherwise mark it read again right away.
                withContext(engine.engineDispatcher) {
                    controllers[ChatTarget.Thread(thread)]?.let { controller ->
                        controller.visitedRunKnown = true
                        controller.visitedRun = engine.machines[thread.environmentId]?.thread(id)?.latestRunCompletedAt
                    }
                }
                OrchestrationCommand.ThreadMarkUnread(commandId, id)
            }
            is ThreadAction.Rename -> {
                val clean = action.title.trim()
                if (clean.isEmpty()) throw SyncError.EmptyTitle
                OrchestrationCommand.ThreadMetadataUpdate(ThreadMetadataUpdateCommand(commandId, id, title = clean))
            }
            is ThreadAction.SetRuntimeMode -> OrchestrationCommand.Other(
                JsonObject(
                    mapOf(
                        "type" to JsonPrimitive("thread.runtime-mode.set"),
                        "commandId" to JsonPrimitive(commandId),
                        "threadId" to JsonPrimitive(id),
                        "runtimeMode" to JsonPrimitive(action.mode.rawValue),
                        "applyOnNextTurn" to JsonPrimitive(true),
                    ),
                ),
            )
        }
        withContext(engine.engineDispatcher) {
            val entry = engine.machines[thread.environmentId] ?: throw SyncError.UnknownMachine
            machineBlock(entry)?.let { throw SyncError.SendBlocked(it) }
            if (!engine.canOperate(entry)) throw SyncError.SendBlocked(COMPOSER_READ_ONLY_REASON)
        }
        dispatch(command, thread.environmentId)
    }

    suspend fun startThread(request: NewThreadRequest): ThreadRef {
        val text = request.text.trim()
        if (text.isEmpty()) throw SyncError.EmptyMessage
        val env = request.project.environmentId
        val selection = withContext(engine.engineDispatcher) {
            val entry = engine.machines[env] ?: throw SyncError.UnknownMachine
            machineBlock(entry)?.let { throw SyncError.SendBlocked(it) }
            if (!engine.canOperate(entry)) throw SyncError.SendBlocked(COMPOSER_READ_ONLY_REASON)
            val project = entry.project(request.project.projectId) ?: throw SyncError.ProjectNotFound
            request.model?.let { ModelSelection(it.instanceId, it.model, request.options.ifEmpty { null }) }
                ?: project.defaultModelSelection
                ?: entry.settings?.defaultModelSelection
                ?: throw SyncError.SendBlocked("Choose a model for the new thread.")
        }
        val title = initialThreadTitle(text)
        val input = ThreadLaunchInput(
            commandId = engine.newId(),
            projectId = request.project.projectId,
            title = title,
            modelSelection = selection,
            runtimeMode = RuntimeMode(request.runtimeMode.rawValue),
            initialMessage = InitialMessage(messageId = engine.newId(), text = text),
            generateTitle = true,
        )
        val result = withRetry(env) { socket ->
            socket.call(RpcMethod.LaunchThread, input, ThreadLaunchInput.serializer(), ThreadLaunchResult.serializer())
        }
        return ThreadRef(env, result.threadId)
    }

    /**
     * An absolute `media-file` URL for a file a reply names. The machine checks the path
     * (protected files, allowed types) and signs the URL; the thread only labels the request.
     */
    suspend fun hostFileURL(path: String, thumbnail: Boolean, target: ChatTarget): String? {
        val (entry, threadId) = withContext(engine.engineDispatcher) {
            val entry = engine.machines[target.environmentId]?.takeIf { it.online } ?: return@withContext null
            entry to (threadIdFor(target) ?: "artifact")
        } ?: return null
        val input = buildMap {
            put("resource", JsonObject(mapOf("_tag" to JsonPrimitive("media-file"), "threadId" to JsonPrimitive(threadId), "path" to JsonPrimitive(path))))
            if (thumbnail) put("variant", JsonPrimitive("thumb"))
        }
        return withRetry(target.environmentId) { socket ->
            val result = socket.call(RpcMethod.AssetsCreateUrl.tag, JsonObject(input))
            val relative = ((result as? JsonObject)?.get("relativeUrl") as? JsonPrimitive)?.takeIf { it.isString }?.content
                ?: throw SyncError.SendBlocked("The machine could not share that file.")
            val base = entry.connection.routeOf(socket)?.httpBase ?: throw TransportException.Closed()
            if (!relative.startsWith("/") || relative.startsWith("//")) throw SyncError.SendBlocked("The machine could not share that file.")
            // Root-relative, as the iPhone resolves it against the route's base.
            java.net.URI(base).resolve(relative).toString()
        }
    }

    // Calls

    /** The thread a target's commands address, when it is known. */
    private fun threadIdFor(target: ChatTarget): String? {
        controllers[target]?.threadId?.let { return it }
        return when (target) {
            is ChatTarget.Thread -> target.thread.threadId
            is ChatTarget.Aide -> engine.machines[target.environmentId]?.project(target.project.projectId)?.coordinatorThreadId
            is ChatTarget.Project -> engine.machines[target.environmentId]?.project(target.project.projectId)?.coordinatorThreadId
        }
    }

    private suspend fun dispatch(command: OrchestrationCommand, environmentId: String) {
        val payload = WireJson.encodeToJsonElement(OrchestrationCommandSerializer, command)
        withRetry(environmentId) { it.call(RpcMethod.DispatchCommand.tag, payload) }
    }

    /**
     * Runs a call on the machine's socket, waiting briefly for one, and retries transient
     * failures. The body must reuse its ids so a retry is idempotent.
     */
    suspend fun <T> withRetry(environmentId: String, body: suspend (RpcSocket) -> T): T {
        var attempt = 0
        while (true) {
            val socket = awaitSocket(environmentId)
            try {
                return body(socket)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (LiveEngine.isAuthFailure(e)) {
                    // A revoked pairing leaves the socket open; checking moves it to "Connect again".
                    engine.scope.launch { engine.machines[environmentId]?.let { entry -> engine.verifyAfterFailure(entry, e) } }
                }
                val transient = e is TransportException.Closed || e is TransportException.TimedOut ||
                    e is TransportException.Unreachable || (e is ServerError && e.kind == ServerError.Kind.Interrupted)
                if (!transient || attempt >= engine.timing.retryLimit) throw SyncError.wrap(e)
                attempt += 1
                delay(engine.timing.retryDelayMillis)
            }
        }
    }

    internal suspend fun awaitSocket(environmentId: String): RpcSocket {
        val entry = withContext(engine.engineDispatcher) { engine.machines[environmentId] } ?: throw SyncError.UnknownMachine
        entry.connection.socket.value?.let { return it }
        val name = withContext(engine.engineDispatcher) { engine.displayName(entry) }
        if (!entry.record.enabled) throw SyncError.MachineOffline(name)
        entry.connection.networkChanged()
        return withTimeoutOrNull(engine.timing.socketWaitMillis) { entry.connection.socket.filterNotNull().first() }
            ?: throw SyncError.MachineOffline(name)
    }

    internal companion object {
        /** The echoes a chat remembers for [ChatState.sentEchoes]. */
        const val ECHOES_KEPT = 32

        /** How the machine begins the id of a message `projects.coordinatorSend` stored. */
        const val COORDINATOR_SEND_PREFIX = "coordinator-send:"

        /** The id the machine gives a coordinator send's message under [commandId]; null for a thread. */
        fun coordinatorEchoId(target: ChatTarget, commandId: String): String? {
            val projectId = when (target) {
                is ChatTarget.Aide -> target.project.projectId
                is ChatTarget.Project -> target.project.projectId
                else -> return null
            }
            return "$COORDINATOR_SEND_PREFIX$projectId:$commandId"
        }

        /** The message id a send under [utteranceId] gets: the utterance's UUID, or null for any other id (a random one then). */
        fun utteranceMessageId(utteranceId: String?): String? =
            utteranceId?.let { runCatching { java.util.UUID.fromString(it) }.getOrNull() }?.toString()?.lowercase()

        /**
         * The pending messages the machine has not echoed yet. Each echo confirms one message
         * only, so two identical sends wait for two echoes, as on iPhone.
         */
        fun unconfirmed(
            pending: List<PendingMessage>,
            received: List<ReceivedUserMessage>,
            consumed: MutableSet<String>,
            echoed: MutableMap<String, String>? = null,
        ): List<PendingMessage> {
            val echoes = received.filter { it.messageId !in consumed }.toMutableList()
            return pending.filter { message ->
                val known = message.knownAtSend
                val index = if (known == null) {
                    echoes.indexOfFirst { it.messageId == message.messageId }
                } else {
                    // A coordinator send's message id is derived from its command: the same words
                    // another device sent at the same moment are another command's message.
                    val echo = message.echoId
                    val derived = if (echo == null) -1 else echoes.indexOfFirst { it.messageId == echo || it.messageId.startsWith("$echo:") }
                    if (derived >= 0) derived else {
                        // Otherwise the text and the photos' names (unique per send) must both
                        // match: another device's photo-only message has the same empty text but
                        // not these names. A message another command sent is never this one.
                        echoes.indexOfFirst {
                            it.messageId !in known && it.text.trim() == message.text &&
                                it.attachmentNames == message.attachments.map { a -> a.name } &&
                                !(echo != null && it.messageId.startsWith(COORDINATOR_SEND_PREFIX))
                        }
                    }
                }
                if (index >= 0) {
                    val echo = echoes.removeAt(index).messageId
                    consumed += echo
                    echoed?.put(message.messageId, echo)
                }
                index < 0
            }
        }
    }
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

/** [relative] (a path such as `/api/assets/tok`) on [httpBase]'s origin; null for anything that leaves it. */
internal fun resolveRelative(httpBase: String, relative: String): String? {
    if (!relative.startsWith("/") || relative.startsWith("//")) return null
    return runCatching {
        val base = java.net.URI(httpBase)
        val resolved = base.resolve(relative)
        val sameOrigin = resolved.scheme.equals(base.scheme, ignoreCase = true) &&
            resolved.host.equals(base.host, ignoreCase = true) && resolved.port == base.port
        if (sameOrigin) resolved.toString() else null
    }.getOrNull()
}

/** How long a thread link waits for one machine's archived threads. */
private const val ARCHIVED_LOOKUP_MILLIS = 8_000L

/** Closed chats whose thread state is kept so reopening resumes. */
private const val RETAINED_THREAD_LIMIT = 8

internal const val DELETED_REASON = "This thread was deleted."

/** Why a pairing without `orchestration:operate` cannot send, in the iPhone's words. */
internal const val COMPOSER_READ_ONLY_REASON = "This computer was connected without permission to make changes. Connect it again to send messages."

/** A thread whose own messages match a search, as its machine reports it. */
data class ThreadContentMatch(
    val ref: ThreadRef,
    /** Up to 240 characters around the match. */
    val snippet: String,
    val messageCreatedAt: Instant? = null,
)

/** What the machine made of a recorded memo: its answer, and the request it heard. */
data class RecordingAnalysis(val answer: String, val request: String) {
    companion object {
        internal fun decode(bytes: ByteArray): RecordingAnalysis {
            val fields = runCatching { WireJson.parseToJsonElement(bytes.decodeToString()) as? JsonObject }.getOrNull()
            val answer = fields?.string("answer")
            val request = fields?.string("request")
            if (answer == null || request == null) throw SyncError.UnreadableAnswer
            return RecordingAnalysis(answer, request)
        }
    }
}
