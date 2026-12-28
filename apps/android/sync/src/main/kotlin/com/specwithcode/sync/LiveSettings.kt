package com.specwithcode.sync

import com.specwithcode.transport.ConnectAuthorizer
import com.specwithcode.transport.call
import com.specwithcode.wire.CreateNewProjectInput
import com.specwithcode.wire.CreateNewProjectResult
import com.specwithcode.wire.EmptyInput
import com.specwithcode.wire.ModelSelection
import com.specwithcode.wire.Nullable
import com.specwithcode.wire.ProjectIconOverride
import com.specwithcode.wire.ProjectUpdateCommand
import com.specwithcode.wire.ProjectShell
import com.specwithcode.wire.RpcMethod
import com.specwithcode.wire.ServerError
import com.specwithcode.wire.ServerSettings
import com.specwithcode.wire.WorkspaceKind
import com.specwithcode.wire.WorkspacePatch
import com.specwithcode.wire.WorkspaceReadInput
import com.specwithcode.wire.WorkspaceReadResult
import com.specwithcode.wire.get
import com.specwithcode.wire.stringValue
import kotlinx.coroutines.withContext

// Project settings, machine settings and Persi setup on the live engine. Port of the iOS
// `LiveEngine+Settings`: every call reuses an RPC the desktop app already makes.

internal const val READ_ONLY_REASON = "This phone can only read on this computer. Connect again with a new QR code from Persi on your computer to make changes."

/**
 * The token in use may operate the machine (`orchestration:operate`). A token that lists no
 * permissions predates them and may; a Connect route is the account's own machine.
 */
internal fun LiveEngine.canOperate(entry: LiveEngine.MachineEntry): Boolean {
    val route = entry.connection.status.value.route ?: entry.record.rankedRoutes.firstOrNull() ?: return entry.viaConnect
    if (route.issuer == ConnectAuthorizer.ISSUER) return true
    val permissions = runCatching { credentials.credential(route, entry.environmentId) }.getOrNull()?.permissions ?: return true
    return permissions.isEmpty() || "orchestration:operate" in permissions
}

/** `projects.workspaceRead`: the project's goal, instructions and switches, with its revision. */
internal suspend fun LiveEngine.readProjectSettings(project: ProjectRef): ProjectSettingsDraft {
    val entry = withContext(engineDispatcher) { machines[project.environmentId] } ?: throw SyncError.UnknownMachine
    val result = sessions.withRetry(project.environmentId) { socket ->
        socket.call(RpcMethod.WorkspaceRead, WorkspaceReadInput(project.projectId), WorkspaceReadInput.serializer(), WorkspaceReadResult.serializer())
    }
    return withContext(engineDispatcher) {
        val settings = result.settings
        val shell = entry.project(project.projectId)
        val saved = settings.coordinatorModelSelection?.let { choice(it, entry) }
        val inherited = if (settings.coordinatorModelSelection == null) shell?.let { inheritedCoordinatorModel(entry, it) } else null
        ProjectSettingsDraft(
            title = shell?.displayTitle.orEmpty(),
            goal = settings.goal,
            instructions = settings.instructions,
            paused = settings.paused,
            archived = settings.archived,
            coordinatorModel = saved?.label,
            revision = settings.revision,
            coordinatorChoices = if (canOperate(entry)) coordinatorChoices(entry) else emptyList(),
            savedCoordinator = saved,
            savedCoordinatorSelection = settings.coordinatorModelSelection,
            inheritedCoordinatorSelection = inherited,
        )
    }
}

/** `projects.mutate` with `project.update`. A stale revision reports the latest settings instead of overwriting. */
internal suspend fun LiveEngine.writeProjectSettings(draft: ProjectSettingsDraft, project: ProjectRef) {
    val (current, allowed) = withContext(engineDispatcher) {
        val entry = machines[project.environmentId] ?: throw SyncError.UnknownMachine
        entry.project(project.projectId)?.displayTitle to canOperate(entry)
    }
    if (!allowed) throw SyncError.SendBlocked(READ_ONLY_REASON)
    val title = draft.title.trim()
    if (title.isEmpty()) throw SyncError.EmptyTitle
    // The pick with its options; an older screen picks a model alone.
    val picked = draft.pickedCoordinatorSelection
        ?: draft.pickedCoordinator?.takeIf { it != draft.savedCoordinator }?.let { ModelSelection(it.instanceId, it.model) }
    val command = ProjectUpdateCommand(
        commandId = newId(),
        projectId = project.projectId,
        title = title.takeIf { it != current },
        workspaceSettings = WorkspacePatch(
            expectedRevision = draft.revision,
            goal = draft.goal,
            instructions = draft.instructions,
            coordinatorModelSelection = picked?.let { Nullable.of(it) },
            paused = draft.paused,
            archived = draft.archived,
        ),
        projectIcon = draft.icon?.let(::iconOverride),
    )
    try {
        val reply = sessions.withRetry(project.environmentId) { socket ->
            socket.call(RpcMethod.ProjectsMutate, command, ProjectUpdateCommand.serializer(), ProjectShell.serializer())
        }
        if (command.workspaceSettings?.coordinatorModelSelection != null) withContext(engineDispatcher) { confirmSettings(project, reply) }
    } catch (e: SyncError) {
        if (!isRevisionConflict(e)) throw e
        val latest = runCatching { readProjectSettings(project) }.getOrNull()
        throw SyncError.ProjectConflict(latest)
    }
}

/**
 * Saves only the coordinator's model: the revision and the selection, nothing else of the draft.
 * Needs the machine online and a pairing that may operate it.
 */
internal suspend fun LiveEngine.writeCoordinatorModel(draft: ProjectSettingsDraft, project: ProjectRef) {
    withContext(engineDispatcher) {
        val entry = machines[project.environmentId] ?: throw SyncError.UnknownMachine
        if (!entry.online) throw SyncError.MachineOffline(displayName(entry))
        if (!canOperate(entry)) throw SyncError.SendBlocked(READ_ONLY_REASON)
    }
    val selection = draft.pickedCoordinatorSelection ?: draft.pickedCoordinator?.let { ModelSelection(it.instanceId, it.model) } ?: return
    val command = ProjectUpdateCommand(
        commandId = newId(),
        projectId = project.projectId,
        workspaceSettings = WorkspacePatch(expectedRevision = draft.revision, coordinatorModelSelection = Nullable.of(selection)),
    )
    try {
        val reply = sessions.withRetry(project.environmentId) { socket ->
            socket.call(RpcMethod.ProjectsMutate, command, ProjectUpdateCommand.serializer(), ProjectShell.serializer())
        }
        if (command.workspaceSettings?.coordinatorModelSelection != null) withContext(engineDispatcher) { confirmSettings(project, reply) }
    } catch (e: SyncError) {
        if (!isRevisionConflict(e)) throw e
        val latest = runCatching { readProjectSettings(project) }.getOrNull()
        throw SyncError.ProjectConflict(latest)
    }
}

/**
 * Shows the settings a coordinator-model save confirmed at once, instead of waiting for the shell
 * to announce them; later shell updates keep them until their revision catches up. Engine lane.
 */
internal fun LiveEngine.confirmSettings(project: ProjectRef, reply: ProjectShell) {
    val entry = machines[project.environmentId] ?: return
    val settings = reply.workspaceSettings ?: return
    if (reply.id != project.projectId) return
    if ((entry.project(project.projectId)?.workspaceSettings?.revision ?: -1) >= settings.revision) return
    if ((entry.confirmedSettings[project.projectId]?.revision ?: -1) >= settings.revision) return
    entry.confirmedSettings[project.projectId] = settings
    entry.reconcileConfirmedSettings(project.projectId)
    publish()
    sessions.shellChanged(project.environmentId)
}

/**
 * An explicit refresh reads the machine's catalog again (`server.getConfig`) before the
 * project's settings: a workspace read alone cannot recover from an empty catalog at startup.
 */
internal suspend fun LiveEngine.reloadProjectCatalog(project: ProjectRef): ProjectSettingsDraft {
    val entry = withContext(engineDispatcher) { machines[project.environmentId] } ?: throw SyncError.UnknownMachine
    if (withContext(engineDispatcher) { canOperate(entry) }) {
        val config = sessions.withRetry(project.environmentId) { socket ->
            socket.call(RpcMethod.ServerGetConfig, EmptyInput(), EmptyInput.serializer(), com.specwithcode.wire.ServerConfig.serializer())
        }
        withContext(engineDispatcher) {
            if (machines[project.environmentId] === entry && config.environment.environmentId == entry.environmentId) {
                val changed = entry.config?.providers != config.providers
                entry.config = entry.config?.copy(providers = config.providers) ?: config
                entry.teamRules = config.teamRules
                if (changed) schedulePublish()
            }
        }
    }
    return readProjectSettings(project)
}

/**
 * With nothing saved, what a project's coordinator runs on: its coordinator thread's model, else
 * the project's default. A saved choice takes priority over this; no provider is guessed.
 */
internal fun LiveEngine.inheritedCoordinatorModel(entry: LiveEngine.MachineEntry, project: ProjectShell): ModelSelection? {
    val threads = (entry.snapshot ?: entry.cachedSnapshot)?.threads
    val thread = threads?.firstOrNull { it.id == project.coordinatorThreadId && it.projectId == project.id }
    return thread?.modelSelection ?: project.defaultModelSelection
}

/** `server.getSettings`: the machine's own settings, read fresh. */
internal suspend fun LiveEngine.readMachineSettings(machineId: String): MachineSettings {
    val entry = withContext(engineDispatcher) { machines[machineId] } ?: throw SyncError.UnknownMachine
    var generation = 0
    val answer = sessions.withRetry(machineId) { socket ->
        generation = settingsGenerationFor(entry, socket)
        socket.call(RpcMethod.ServerGetSettings, EmptyInput(), EmptyInput.serializer(), ServerSettings.serializer())
    }
    return withContext(engineDispatcher) {
        settingsChanged(entry, answer, generation)
        // A dropped answer is older than what the machine holds now.
        val settings = entry.settings ?: answer
        MachineSettings(
            defaultRuntimeMode = settings.defaultRuntimeMode?.let { RuntimeModeChoice.fromRaw(it.rawValue) },
            defaultModel = settings.defaultModelSelection?.model,
        )
    }
}

/**
 * Creates Persi only once every paired machine is online with its projects listed: a machine
 * that has not answered may already hold Persi. It goes to the lowest environment id whose own
 * setting has Persi on and whose pairing may operate it.
 */
internal suspend fun LiveEngine.createAide(): ProjectRef {
    val targetId = withContext(engineDispatcher) {
        val state = model.value
        state.aide?.takeIf { state.aideEnabled }?.let { return@withContext null to it.ref }
        val enabled = machines.values.filter { it.record.enabled }.sortedBy { it.environmentId }
        // With no machine switched on, every check below would hold vacuously.
        if (enabled.isEmpty()) throw SyncError.NoMachineConnected
        val settled = enabled.all { it.settings != null }
        if (settled && enabled.none { it.settings?.aideEnabled == true }) throw SyncError.AideDisabled
        if (enabled.none { it.online }) throw SyncError.NoMachineConnected
        if (!settled || !enabled.all { it.online && it.snapshot != null }) throw SyncError.MachinesNotLoaded
        val on = enabled.filter { it.settings?.aideEnabled == true }
        if (on.isEmpty()) {
            val refusing = enabled.firstOrNull { canOperate(it) } ?: enabled.firstOrNull()
            throw refusing?.let { SyncError.AideDisabledOn(displayName(it)) } ?: SyncError.AideDisabled
        }
        val target = on.firstOrNull { canOperate(it) } ?: throw SyncError.SendBlocked(READ_ONLY_REASON)
        target.environmentId to null
    }
    targetId.second?.let { return it }
    val environmentId = targetId.first!!
    val result = sessions.withRetry(environmentId) { socket ->
        socket.call(RpcMethod.CreateNewProject, CreateNewProjectInput("Persi", WorkspaceKind.Personal), CreateNewProjectInput.serializer(), CreateNewProjectResult.serializer())
    }
    return ProjectRef(environmentId, result.projectId)
}

/** A model's name as the machine labels it, for a coordinator chat's header; the provider is not named, as on iPhone. */
internal fun LiveEngine.modelName(selection: ModelSelection, entry: LiveEngine.MachineEntry): String =
    entry.config?.provider(selection.instanceId)?.modelName(selection.model) ?: selection.model

/** The model a selection names, as the machine labels it. */
private fun choice(selection: ModelSelection, entry: LiveEngine.MachineEntry): ModelChoice {
    val provider = entry.config?.provider(selection.instanceId)
    val name = provider?.modelName(selection.model) ?: selection.model
    val providerName = provider?.let { it.displayName?.ifEmpty { null } ?: it.driver }
    return ModelChoice(selection.instanceId, providerName ?: selection.instanceId, selection.model, name)
}

/**
 * The machine's ready models that can coordinate, as on iPhone. A saved model not listed stays
 * shown through [ProjectSettingsDraft.savedCoordinator] but is not offered: it may lack tools.
 */
private fun coordinatorChoices(entry: LiveEngine.MachineEntry): List<ModelChoice> =
    ModelChoice.coordinators(entry.config?.providers ?: emptyList())

/** The wire form of a chosen icon; [ProjectIcon.None] clears it back to the default. */
internal fun iconOverride(icon: ProjectIcon): Nullable<ProjectIconOverride> = when (icon) {
    is ProjectIcon.Symbol -> Nullable.of(ProjectIconOverride.Lucide(icon.name, icon.color ?: "gray"))
    is ProjectIcon.Emoji -> Nullable.of(ProjectIconOverride.Emoji(icon.emoji))
    is ProjectIcon.Monogram -> Nullable.of(ProjectIconOverride.Monogram(icon.text, icon.color ?: "gray"))
    ProjectIcon.None -> Nullable.Null
}

/** The project changed since its settings were read. */
internal fun isRevisionConflict(error: SyncError): Boolean {
    val server = error.serverError ?: return false
    return when (val kind = server.kind) {
        is ServerError.Kind.ProjectWorkspace -> kind.code == "conflict"
        ServerError.Kind.ProjectMutation -> {
            if (server.raw["cause"]["reason"].stringValue == "settings_conflict") return true
            val message = server.message.lowercase()
            "changed elsewhere" in message || "conflict" in message
        }
        else -> false
    }
}
