package com.specwithcode.sync

import com.specwithcode.wire.ModelSelection

/**
 * Everything that talks to machines. Suspending methods throw [SyncError] or other
 * exceptions whose `message` the UI can show as is.
 *
 * Two engines fill the model:
 * - [FixtureEngine]: sample data for previews, tests and screenshots. Nothing leaves the phone.
 * - [LiveEngine]: the port of the iOS `LiveEngine`. It holds one `MachineConnection` per
 *   paired machine from `:transport`, runs the shell and thread reducers, and writes results
 *   into [AppModel] and open [ChatSession]s exactly as [FixtureEngine] does.
 *
 * Calls arrive on the main thread. Engines must update [AppModel] and [ChatSession] from that
 * thread too.
 */
interface AppEngine {
    /** Called once. The engine keeps [model] current from then on. */
    fun start(model: AppModel)

    /** The app came to the foreground or went to the background. */
    fun setActive(active: Boolean)

    /** The phone's network changed: try dropped connections again now. */
    fun networkChanged() {}

    suspend fun pair(link: String): MachineSummary = pair(link, expectedEnvironmentId = null)

    /** "Connect again" on a known machine: a link to another machine fails before its one-time code is spent. */
    suspend fun pair(link: String, expectedEnvironmentId: String?): MachineSummary

    fun removeMachine(id: String)

    /** Tries again now, closing a live connection first. */
    fun reconnect(machineId: String)

    suspend fun setConnectionEnabled(enabled: Boolean, machineId: String)

    /** Skips the rest of a dropped connection's backoff. */
    fun wake(machineId: String) = reconnect(machineId)

    /** Opens a live conversation. The engine fills and updates the session until [close]. */
    fun open(session: ChatSession)

    fun close(session: ChatSession)

    /** Loads an open conversation again after a load error. */
    fun reload(session: ChatSession) {
        close(session)
        open(session)
    }

    suspend fun send(text: String, images: List<OutgoingImage> = emptyList(), target: ChatTarget)

    /**
     * An absolute URL for a message's attachment on [environmentId]'s machine, signed by it and on
     * the route in use; null when the machine is not reachable or the engine has no machines.
     */
    suspend fun attachmentURL(attachment: TranscriptAttachment, environmentId: String): String? = null

    /** Stops the active run and holds the queue. */
    suspend fun stop(target: ChatTarget)

    suspend fun respond(requestId: String, target: ChatTarget, decision: ApprovalDecision)

    /** Answers an access request card with `access.answerRequest`. */
    suspend fun answerAccess(request: AccessRequestRow, target: ChatTarget, answer: AccessAnswer)

    suspend fun perform(action: ThreadAction, thread: ThreadRef)

    /** Launches a thread with its first message (`thread.create`). Returns the new thread. */
    suspend fun startThread(request: NewThreadRequest): ThreadRef =
        throw SyncError.SendBlocked("Starting a thread from the phone isn't available yet.")

    suspend fun setupAide(): ProjectRef

    /**
     * Chooses the machine a linked Persi ([link] is its `logicalProject.id`) opens on from this
     * phone, kept across launches; null goes back to automatic. An offline seat can be chosen:
     * Persi answers from another machine until it is back (1989).
     */
    fun chooseAideSeat(seat: ProjectRef?, link: String) {}

    /** Continuations whose answer may have been lost, by snapshot; the live engine keeps them on the phone. */
    val personalContinuationRequests: PersonalContinuationRequests get() = sharedContinuationRequests

    /** What continuing a linked Persi's conversation on another machine would copy (1872). */
    suspend fun previewPersonalContinuation(route: PersonalContinuationRoute): PersonalContinuationPreview =
        throw SyncError.SendBlocked(PersonalContinuation.UPDATE_BOTH)

    /** Copies the conversation into a new topic on the route's destination, under [requestId]. */
    suspend fun sendPersonalContinuation(route: PersonalContinuationRoute, preview: PersonalContinuationPreview, requestId: String): PersonalContinuationReceipt =
        throw SyncError.SendBlocked(PersonalContinuation.UPDATE_BOTH)

    suspend fun loadProjectSettings(project: ProjectRef): ProjectSettingsDraft

    suspend fun saveProjectSettings(draft: ProjectSettingsDraft, project: ProjectRef)

    suspend fun loadMachineSettings(machineId: String): MachineSettings

    suspend fun saveMachineSettings(settings: MachineSettings, machineId: String)

    /**
     * Gives [project] its own reply style on its machine, with a per-key project override
     * change. Fails with a readable reason when the machine cannot take it; never a silent no-op.
     */
    suspend fun setReplyStyle(style: ReplyStyle, project: ProjectRef): Unit =
        throw SyncError.SendBlocked("Change how agents reply in Persi on your computer.")

    /**
     * Sends a message that also switches the thread to [modelSelection] (another model, or the
     * same model with other options) from this message on. Null sends as [send] does.
     */
    suspend fun send(text: String, images: List<OutgoingImage>, target: ChatTarget, modelSelection: ModelSelection?) {
        if (modelSelection != null) throw SyncError.SendBlocked("Switching models from this phone isn't available here.")
        send(text, images, target)
    }

    /** Machines the thread can move to and why others cannot. Reading moves nothing. */
    suspend fun handoffOptions(thread: ThreadRef): HandoffOptions =
        throw SyncError.SendBlocked("Handoff is unavailable on this machine.")

    /** Checks one destination before continuing. It may prepare a checkpoint; it never moves the thread. */
    suspend fun checkHandoff(thread: ThreadRef, destination: HandoffDestination): HandoffCheck =
        throw SyncError.SendBlocked("Handoff is unavailable on this machine.")

    /** Hands the thread off and returns the continued thread. Throws [HandoffUncertain] when completion is unconfirmed. */
    suspend fun continueThread(thread: ThreadRef, destination: HandoffDestination): ThreadRef =
        throw SyncError.SendBlocked("Handoff is unavailable on this machine.")

    /** Forgets a handoff this phone holds in doubt. Sends nothing; the source's hold still guards the thread. */
    suspend fun forgetHandoff(thread: ThreadRef) {}

    /** The SpecWeave increment bound to a chat's thread, from its machine's ledger. */
    suspend fun incrementProgress(target: ChatTarget): IncrementRead =
        IncrementRead.Unavailable("SpecWeave increment progress is unavailable in this connection.")

    /** The full output the machine withheld from a tool row, with `orchestration.getTurnItem`. */
    suspend fun withheldOutput(target: ChatTarget, output: WithheldOutput): String =
        throw SyncError.SendBlocked("This output can't be loaded from this phone.")

    /**
     * An absolute URL the conversation's machine signs for a file a reply names by absolute
     * [path] (`assets.createUrl` with a `media-file` resource). [thumbnail] asks for a downscaled
     * copy of a picture. Null when the machine cannot serve it; the path never reaches the system.
     */
    suspend fun hostFileURL(path: String, thumbnail: Boolean, target: ChatTarget): String? = null

    /**
     * Each machine's whole thread list (subagents included) for `studio://thread/` links, or null
     * when the engine cannot say and the drawer's lists stand in.
     */
    suspend fun threadLinkMachines(): List<ThreadLinkResolver.Machine>? = null

    /**
     * Each online machine's archived threads, read only when a link names a thread the live lists
     * do not hold. A machine that cannot answer is left out.
     */
    suspend fun archivedThreadLinkMachines(): List<ThreadLinkResolver.Machine> = emptyList()

    /**
     * Asks the machine for the open chat's next older page of history, when [ChatState.hasMoreHistory]
     * says it has one. Engines that hold the whole thread do nothing.
     */
    fun loadEarlier(session: ChatSession) {}

    // Persi account, phone approval and push. Engines without Connect keep the defaults.

    /** The phones on the signed-in Connect account, this phone first. */
    suspend fun connectPhones(): List<ConnectPhone> = emptyList()

    /** Removes a phone from the account; removing this phone signs it out. */
    suspend fun connectRemovePhone(phoneId: String) {}

    /** Deletes the Connect account, then signs out and forgets the machines reached through it. */
    suspend fun connectDeleteAccount(): Unit = throw SyncError.SendBlocked("Persi remote access is not set up in this build.")

    /** Devices waiting for [machineId] to approve them, when this phone may approve there. */
    suspend fun allowDeviceListing(machineId: String): AllowDeviceListing = AllowDeviceListing.Unavailable

    /** Approves the device showing [code] on [machineId]. The code is never logged or kept. */
    suspend fun allowDevice(code: String, machineId: String): AllowDeviceOutcome = AllowDeviceOutcome.NoLongerAllowed

    /**
     * A fresh ticket and hub address for the device viewer, for a device on [hostId] of
     * [machineId]. Throws with a readable message when the machine cannot show devices.
     */
    suspend fun deviceHubAccess(machineId: String, hostId: String): DeviceHubAccess =
        throw SyncError.SendBlocked("Devices can't be shown from this connection.")

    /**
     * The push token, once the system handed one over and notifications are allowed; null when
     * they are off. The engine registers this phone with the relay again.
     */
    fun setPushToken(token: String?) {}

    /**
     * Sends words from an utterance with its own id (a voice or notification reply). The machine's
     * command and message ids come from [utteranceId], so the same utterance delivered twice runs
     * once. [spoken] marks words said aloud: a coordinator on a machine that knows spoken sends
     * gets them alone with where they were said; anything else gets the written voice note.
     */
    suspend fun send(text: String, utteranceId: String?, spoken: SpokenSend?, target: ChatTarget) {
        send(spoken?.written(text.trim()) ?: text, target = target)
    }

    /** Answers a question card by question id, on the thread that asked. */
    suspend fun answerQuestions(answers: Map<String, com.specwithcode.wire.UserInputAnswer>, requestId: String, target: ChatTarget): Unit =
        throw SyncError.SendBlocked("Answer this question in the message box.")

    /**
     * Threads whose own messages match [text], from every online machine (`orchestration.searchThreads`).
     * Each match names only the threads of the machine that answered; a machine without the
     * method adds nothing. Fewer than two characters finds nothing.
     */
    suspend fun searchThreadContent(text: String): List<ThreadContentMatch> = emptyList()

    /** Sends a recorded voice or video memo for the machine to answer; [consent] must be given (1810). */
    suspend fun analyzeRecording(data: ByteArray, mime: String, target: ChatTarget, consent: Boolean): RecordingAnalysis =
        throw SyncError.SendBlocked("Recorded memos can't be sent from this connection.")

    // Voice (1690, 1886). Each call names the computer it goes to: the voice machine
    // ([VoiceMachinePicker]) or the seat that received the question ([EnginePersiLink]).

    /** `voice.status` on one computer: what it can do for this phone's voice now. */
    suspend fun voiceStatus(environmentId: String): VoiceStatusAnswer = VoiceStatusAnswer.None

    /**
     * The computer's ElevenLabs reading of [text] as MP3 (`voice.synthesize`), or null when it
     * reads replies in no voice of its own ([ComputerVoice.uses]). Throws when a call fails;
     * [ComputerVoiceSpeaker] then reads the reply in the system voice.
     */
    suspend fun synthesizeReply(text: String, environmentId: String): ByteArray? = null

    /** The voice calls on one computer, for a GPT-Live turn relayed through it; null where there are none (sample data). */
    fun voiceRpc(environmentId: String): VoiceRpc? = null

    /** One utterance to the computer's ElevenLabs Scribe (`voice.transcribe`): the words it heard. */
    suspend fun transcribe(request: com.specwithcode.wire.VoiceTranscribeRequest, environmentId: String): String? = null

    /** The computer's reply voice (`ServerSettings.voice`). */
    suspend fun loadReplyVoice(machineId: String): com.specwithcode.wire.ReplyVoiceSettings =
        throw SyncError.SendBlocked(ReplyVoiceText.readFailed(""))

    /** Saves one reply-voice field on the computer and returns what it saved. */
    suspend fun saveReplyVoice(edit: com.specwithcode.wire.ReplyVoiceEdit, machineId: String): com.specwithcode.wire.ReplyVoiceSettings =
        throw SyncError.SendBlocked(ReplyVoiceText.updateFailed(""))

    /**
     * Reads the machine's model catalog again, then the project's settings, keeping nothing
     * stale: an explicit refresh recovers from an empty catalog at startup.
     */
    suspend fun reloadCoordinatorSettings(project: ProjectRef): ProjectSettingsDraft = loadProjectSettings(project)

    /** The thread a chat shows: the thread itself, or the project's coordinator thread. */
    fun shownThread(target: ChatTarget): ThreadRef? = when (target) {
        is ChatTarget.Thread -> target.thread
        is ChatTarget.Project -> ThreadRef(target.environmentId, com.specwithcode.wire.ProjectShell.defaultCoordinatorThreadId(target.project.projectId))
        is ChatTarget.Aide -> ThreadRef(target.environmentId, com.specwithcode.wire.ProjectShell.defaultCoordinatorThreadId(target.project.projectId))
    }

    /** Saves only the coordinator's model and options, with the draft's revision. */
    suspend fun saveCoordinatorModel(draft: ProjectSettingsDraft, project: ProjectRef) = saveProjectSettings(draft, project)

    // Not ported yet from iOS (each keeps its iOS name so the port is a fill-in):
    // archivedThreadLinkMachines, connectSignIn / connectSignOut / connectPhones and the rest of
    // Persi.
}

private val sharedContinuationRequests = PersonalContinuationRequests()
