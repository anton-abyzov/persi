package com.specwithcode.sync

import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.VoiceStatus
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import java.time.Instant

// Which engine and which computer a Talk turn runs on, before any audio starts. Port of
// `VoiceTalk.startLive`, `pickVoiceMachine` and `VoiceMachineAnswers` in the iOS app (1719,
// 1886), with a clock the tests control.

/** Persi's seat that Talk speaks to (chosen on this phone) and the other seats of a linked Persi. */
data class VoiceSeats(val own: String, val members: List<Member> = emptyList()) {
    data class Member(val environmentId: String, val online: Boolean)

    companion object {
        /** From [AppState.aide], whose [ProjectSummary.ref] is the seat this phone talks to. */
        fun of(aide: ProjectSummary?): VoiceSeats? = aide?.let { persi ->
            VoiceSeats(persi.ref.environmentId, persi.members.map { Member(it.ref.environmentId, it.machineOnline) })
        }
    }
}

/** What each machine said when asked for live voice, while a pick runs. */
class VoiceMachineAnswers {
    val ready = mutableMapOf<String, Boolean>()

    /** Whether a ready machine offers the chosen voice; true when none is chosen. */
    val voiced = mutableMapOf<String, Boolean>()

    sealed interface Pick {
        data class Machine(val id: String) : Pick
        data object NoneReady : Pick
    }

    /**
     * The pick once it is clear: the first ready machine in order, with every one before it
     * answered. [waiting] holds out for unanswered ones; null then means not clear yet.
     */
    fun decide(ids: List<String>, waiting: Boolean): Pick? {
        // The first machine that is ready and has the voice wins, once every one before it has
        // answered: a faster peer never takes Persi's own place.
        ids.firstOrNull { ready[it] == true && voiced[it] == true }?.let { id ->
            return if (!waiting || ids.takeWhile { it != id }.all { ready[it] != null }) Pick.Machine(id) else null
        }
        // A ready one without the voice is second best: wait for the others first.
        if (waiting && ids.any { ready[it] == null } && ids.any { ready[it] == true && voiced[it] == false }) return null
        for (id in ids) {
            when (ready[id]) {
                true -> return Pick.Machine(id)
                false -> continue
                null -> if (waiting) return null
            }
        }
        return if (waiting) Pick.NoneReady else null
    }
}

/**
 * Another of Persi's machines that serves live voice when Persi's own cannot (1719), kept across
 * launches under [KEY]. [status] reads one machine's `voice.status`, null when it gave no answer.
 */
class VoiceMachinePicker(
    private val preferences: PhonePreferences,
    private val scope: CoroutineScope,
    private val now: () -> Long,
    private val status: suspend (String) -> VoiceStatus?,
) {
    /** The picked machine; null is Persi's own. */
    var voiceMachineId: String? = preferences.string(KEY)
        private set(value) {
            field = value
            preferences.setString(KEY, value)
        }

    private var picking: Deferred<Unit>? = null
    private var pickedAt: Long? = null

    /** The machine voice talks to: the picked one while it is still one of Persi's and online, else Persi's own. */
    fun voiceEnvironment(seats: VoiceSeats?): String? {
        val persi = seats ?: return null
        val picked = voiceMachineId
        if (picked != null && persi.members.any { it.environmentId == picked && it.online }) return picked
        return persi.own
    }

    /**
     * Asks Persi's online machines at once which have GPT-Live ready, and talks to the first of
     * them, Persi's own first. Callers at the same time share one ask; [ifOlderThanMs] reuses a
     * recent answer. Takes at most [WAIT_MS]: a machine that has not answered is passed over.
     * [wantedVoice] is the chosen voice id; an ElevenLabs one prefers the machines that have it.
     */
    suspend fun pick(seats: VoiceSeats?, wantedVoice: String?, ifOlderThanMs: Long = 0) {
        pickedAt?.let { if (now() - it < ifOlderThanMs) return }
        picking?.let { return it.await() }
        val task = scope.async { if (find(seats, wantedVoice)) pickedAt = now() }
        picking = task
        try {
            task.await()
        } finally {
            if (picking === task) picking = null
        }
    }

    /**
     * True when the answer is settled: a ready machine was found, or every one of Persi's
     * machines was online and said no. Anything less keeps the last pick.
     */
    private suspend fun find(seats: VoiceSeats?, wantedVoice: String?): Boolean {
        val persi = seats ?: return false
        val own = persi.own
        val others = persi.members.filter { it.environmentId != own }
        val ids = listOf(own) + others.filter { it.online }.map { it.environmentId }.distinct()
        val everyoneAsked = others.all { it.online }
        val answers = VoiceMachineAnswers()
        val wanted = wantedVoice?.takeIf { it.startsWith("elevenlabs:") }
        val probes = ids.map { id ->
            scope.launch {
                val answer = status(id)
                answers.ready[id] = answer?.gptLiveReady ?: false
                answers.voiced[id] = wanted?.let { voice -> answer?.voices?.any { it.id == voice } ?: false } ?: true
            }
        }
        try {
            val deadline = now() + WAIT_MS
            while (now() < deadline) {
                when (val pick = answers.decide(ids, waiting = true)) {
                    is VoiceMachineAnswers.Pick.Machine -> { voiceMachineId = pick.id.takeIf { it != own }; return true }
                    VoiceMachineAnswers.Pick.NoneReady -> {
                        if (!everyoneAsked) return false
                        voiceMachineId = null
                        return true
                    }
                    null -> Unit
                }
                delay(POLL_MS)
            }
            // Out of time: the first ready one that answered, else keep the last pick.
            val late = answers.decide(ids, waiting = false) as? VoiceMachineAnswers.Pick.Machine ?: return false
            voiceMachineId = late.id.takeIf { it != own }
            return true
        } finally {
            probes.forEach { it.cancel() }
        }
    }

    companion object {
        const val KEY = "voice.liveMachineId"
        const val WAIT_MS = 3_000L
        private const val POLL_MS = 100L
    }
}

/**
 * One line per turn, kept on this phone for the last [LIMIT]: which path ran, which voice, and
 * how long each step took. No words, no audio (1886 AC-09). Port of `VoiceTalk.TurnTrace`.
 */
@Serializable
data class VoiceTurnTrace(
    /** ISO 8601 instant of the tap. */
    val at: String,
    val path: String = "",
    val machine: String = "",
    val voiceAsked: String = "",
    val voiceUsed: String? = null,
    val readyMs: Long = -1,
    val firstAudioMs: Long = -1,
    /** `tap:0`, `speech:<ms>` or `computer heard speech:-1`. */
    val interrupts: List<String> = emptyList(),
) {
    companion object {
        const val LIMIT = 20

        /** How an interrupt reads in the trace: who stopped the reply, and how long the silence took. */
        fun interrupt(local: Boolean, delayMs: Long?): String {
            val source = if (!local) "computer heard speech" else if (delayMs == 0L) "tap" else "speech"
            return "$source:${delayMs ?: -1}"
        }
    }
}

/** The kept traces, as a JSON list under [KEY] (the iPhone's key). The app also logs each one. */
class VoiceTurnTraceStore(private val preferences: PhonePreferences) {
    private val json = Json { ignoreUnknownKeys = true }
    private val serializer = ListSerializer(VoiceTurnTrace.serializer())

    val turns: List<VoiceTurnTrace>
        get() = preferences.string(KEY)?.let { runCatching { json.decodeFromString(serializer, it) }.getOrNull() } ?: emptyList()

    /** Saves [trace], replacing the last one when it is the same turn, and keeps the last [VoiceTurnTrace.LIMIT]. */
    fun record(trace: VoiceTurnTrace) {
        val kept = turns.toMutableList()
        if (kept.lastOrNull()?.at == trace.at) kept.removeAt(kept.lastIndex)
        kept += trace
        preferences.setString(KEY, json.encodeToString(serializer, kept.takeLast(VoiceTurnTrace.LIMIT)))
    }

    companion object {
        const val KEY = "swc.voice.talkTrace"
    }
}

/**
 * The voice the last live session spoke in, and the name to show beside Talk when it was not the
 * chosen one (1886 AC-13). Port of `VoiceTalk.voiceChanged` and its menu lines.
 */
class VoiceSubstitute {
    /** The voice the computer said the live session speaks in; null before one started and from an older computer. */
    var voiceInUse: String? = null
        private set

    /** The name of the voice used instead of the chosen one; null while the chosen one speaks. */
    var substitute: String? = null
        private set

    /** The live session opened in [used] (`LiveSessionInfo.voice`). */
    fun started(used: String?, asked: String?, voices: List<LiveVoice>) {
        voiceInUse = used
        if (used != null && asked != null && used != asked) substitute = name(used, voices) else if (used != null) substitute = null
    }

    /** The computer said which voice speaks from here on (downlink `voice`). */
    fun changed(id: String, asked: String?, voices: List<LiveVoice>) {
        voiceInUse = id
        if (asked == null) return
        substitute = if (id == asked) null else name(id, voices)
    }

    companion object {
        fun name(used: String, voices: List<LiveVoice>): String = voices.firstOrNull { it.id == used }?.name ?: "the default voice"

        /** The menu's line above the voice picker while another voice spoke. */
        fun menuLine(used: String, chosenLabel: String): String = "Last talk used $used. $chosenLabel is not on the computer that answered."

        /** The voice menu's accessibility label. */
        fun accessibilityLabel(chosenLabel: String, used: String?): String =
            used?.let { "Persi's voice, $chosenLabel. Last talk used $it." } ?: "Persi's voice, $chosenLabel"
    }
}

/**
 * Decides, for one unlocked Talk turn, whether it runs live on a computer or built in, and what is
 * said first (1690 AC-04, 1886 AC-01, AC-02). Port of `VoiceTalk.startLive`.
 *
 * - A chosen Built-in reads no status; with Scribe on it reads it beside listening, never before.
 * - Never chosen: GPT-Live when the computer has it, else built-in without a word.
 * - The status read waits at most [statusWaitMs]; a late answer still updates the settings while
 *   voice talks to the same computer. A read under [FRESH_MS] ago on the same computer skips the wait.
 * - Not ready, or the chosen ElevenLabs voice missing: another of Persi's machines is looked for.
 * - The start goes out even without an answer; the computer says why if it cannot run it.
 */
class VoiceTurnStart(
    private val settings: VoiceSettings,
    private val picker: VoiceMachinePicker,
    private val scope: CoroutineScope,
    /** Milliseconds on a monotonic clock. */
    private val now: () -> Long,
    /** Persi's seats now; null with no Persi. */
    private val seats: () -> VoiceSeats?,
    /** One computer's `voice.status` ([AppEngine.voiceStatus]). */
    private val status: suspend (String) -> VoiceStatusAnswer,
    /** Opens the live session on a computer: the voice it speaks in, or why it could not. */
    private val runLive: suspend (String) -> LiveOpen,
    private val traces: VoiceTurnTraceStore? = null,
    private val wallClock: () -> Instant = Instant::now,
) {
    sealed interface LiveOpen {
        data class Opened(val voice: String?) : LiveOpen
        data class Failed(val reason: LiveUnavailable) : LiveOpen
    }

    sealed interface Start {
        /** The live session runs. */
        data object Running : Start

        /** Built-in runs the turn, after [notice] is said. */
        data class BuiltIn(val notice: String?) : Start
    }

    var statusWaitMs: Long = STATUS_WAIT_MS

    /** What the last turn ran on and why (1886 AC-09): `live`, or `built-in: <why>`. */
    var lastPath: String = ""
        private set

    /** The voice the last live session spoke in, and the one shown beside Talk when it was another. */
    val voice = VoiceSubstitute()

    private var statusReadAt: Long? = null
    private var statusReadMachine: String? = null
    private var tappedAt: Long = 0
    private var trace: VoiceTurnTrace? = null

    /** The chosen ElevenLabs voice is not among the voices the computer listed. */
    private val lacksChosenVoice: Boolean
        get() {
            val id = settings.liveVoiceId ?: return false
            if (!id.startsWith("elevenlabs:") || settings.voices.isEmpty()) return false
            return settings.voices.none { it.id == id }
        }

    /**
     * One turn's start, from the tap. [current] says whether the tap that began it still owns the
     * turn: once it was stopped, the start returns [Start.Running] after its waits without picking
     * or opening anything, as the iPhone's does, so a stopped tap never opens a live session.
     */
    suspend fun start(current: () -> Boolean = { true }): Start {
        tappedAt = now()
        trace = VoiceTurnTrace(at = wallClock().toString())
        val chosen = settings.engineChosen
        if (settings.engine != VoiceEngineChoice.GptLive && chosen) {
            // Built-in reads no status; Scribe needs to know the computer can, read beside listening.
            val machine = picker.voiceEnvironment(seats())
            if (settings.transcribeWithElevenLabs && machine != null) scope.launch { readStatus(machine) }
            return builtIn("chosen", null)
        }
        var route = picker.voiceEnvironment(seats())
        var answered = false
        val readAt = statusReadAt
        if (settings.gptLiveReady && route != null && statusReadMachine == route && readAt != null && now() - readAt < FRESH_MS) {
            // Read moments ago: start now, and read again beside the turn.
            answered = true
            val machine: String = route
            scope.launch { readStatus(machine) }
        } else if (route != null) {
            answered = readStatus(route)
        }
        if (!current()) return Start.Running
        // Persi's machine said it cannot run it: another of its machines may (1719). One that did
        // not answer in time is not asked twice (1886 AC-02).
        if ((!settings.gptLiveReady && (answered || route == null)) || (settings.gptLiveReady && lacksChosenVoice)) {
            picker.pick(seats(), settings.liveVoiceId, if (settings.gptLiveReady) PICK_REUSE_READY_MS else 0)
            val moved = picker.voiceEnvironment(seats())
            if (route == null || moved != route) {
                route = moved
                if (moved != null) answered = readStatus(moved)
            }
        }
        if (!current()) return Start.Running
        if (settings.engine != VoiceEngineChoice.GptLive) return builtIn("not ready, never chosen", null)
        // The computer said GPT-Live is not ready: say why without trying it.
        if (answered && !settings.gptLiveReady) {
            return builtIn("computer not ready", if (chosen) notice(settings.status.gptLiveProblem ?: LiveUnavailable.Unsupported) else null)
        }
        val machine = route ?: return builtIn("no computer", if (chosen) notice(LiveUnavailable.Unsupported) else null)
        return when (val opened = runLive(machine)) {
            is LiveOpen.Failed -> builtIn("start failed: ${opened.reason.rawValue}", notice(opened.reason))
            is LiveOpen.Opened -> {
                lastPath = "live"
                val asked = settings.liveVoiceId
                voice.started(opened.voice, asked, settings.voices)
                record { it.copy(voiceAsked = asked ?: "default", voiceUsed = opened.voice, machine = machine, readyMs = sinceTap()) }
                Start.Running
            }
        }
    }

    /**
     * A built-in turn on a phone without GPT-Live, for an engine nobody chose: no status wait.
     * With Scribe on, the status is read beside listening, as for a chosen Built-in, so Scribe
     * knows whether the computer can transcribe.
     */
    fun builtInOnly(why: String): Start {
        tappedAt = now()
        trace = VoiceTurnTrace(at = wallClock().toString())
        val machine = picker.voiceEnvironment(seats())
        if (settings.transcribeWithElevenLabs && machine != null) scope.launch { readStatus(machine) }
        return builtIn(why, null)
    }

    /**
     * Beside each unlocked tap: looks again, at most every [PICK_REUSE_MS], for the machine that
     * serves voice, Persi's own first, so a turn moves back to Persi's machine once it can run
     * live again. Port of the pick in the iPhone's `prepareLocked`.
     */
    fun prepare() {
        scope.launch { picker.pick(seats(), settings.liveVoiceId, PICK_REUSE_MS) }
    }

    /** The first answer audio of the live turn played. */
    fun replyStarted() {
        if (trace?.firstAudioMs == -1L) record { it.copy(firstAudioMs = sinceTap()) }
    }

    /** The reply was cut: [local] by a tap ([delayMs] 0) or speech on the phone, else by the computer. */
    fun interrupted(local: Boolean, delayMs: Long?) {
        record { it.copy(interrupts = it.interrupts + VoiceTurnTrace.interrupt(local, delayMs)) }
    }

    /** The computer said which voice speaks from here on (downlink `voice`). */
    fun voiceChanged(id: String) = voice.changed(id, settings.liveVoiceId, settings.voices)

    private fun builtIn(why: String, notice: String?): Start {
        lastPath = "built-in: $why"
        record { it.copy(readyMs = sinceTap()) }
        return Start.BuiltIn(notice)
    }

    private fun notice(problem: LiveUnavailable): String? = VoiceEngineResolver.resolve(VoiceEngineChoice.GptLive, problem).notice

    private fun sinceTap(): Long = now() - tappedAt

    private fun record(change: (VoiceTurnTrace) -> VoiceTurnTrace) {
        val current = trace ?: return
        val next = change(current).copy(path = lastPath)
        trace = next
        traces?.record(next)
    }

    /**
     * Reads the computer's voice status for at most [statusWaitMs]. False when it did not answer
     * in time or could not be reached: its last known status stays.
     */
    private suspend fun readStatus(machine: String): Boolean {
        val answer = CompletableDeferred<VoiceStatusAnswer>()
        scope.launch { answer.complete(status(machine)) }
        val value = withTimeoutOrNull(statusWaitMs) { answer.await() }
        if (value == null) {
            // A late answer still updates the settings for the next turn, while voice talks to that computer.
            scope.launch {
                val late = answer.await()
                if (picker.voiceEnvironment(seats()) == machine) settings.take(late)
            }
            return false
        }
        settings.take(value)
        if (value == VoiceStatusAnswer.None) return false
        statusReadAt = now()
        statusReadMachine = machine
        return true
    }

    companion object {
        const val STATUS_WAIT_MS = 2_500L

        /** A status read this recent on the same computer starts the turn without waiting. */
        const val FRESH_MS = 300_000L

        /** A ready computer looks for the chosen voice elsewhere at most this often. */
        const val PICK_REUSE_READY_MS = 600_000L

        /** How often a tap looks again for the machine that serves voice ([prepare]). */
        const val PICK_REUSE_MS = 300_000L
    }
}
