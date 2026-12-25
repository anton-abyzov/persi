package com.specwithcode.sync

import com.specwithcode.wire.LiveDownlink
import com.specwithcode.wire.LiveSessionInfo
import com.specwithcode.wire.LiveSessionRequest
import com.specwithcode.wire.LiveUplink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.TestScope

// The fakes of the voice ownership tests: a recognizer, Persi's chat over a socket that may be
// down, the live microphone and a relay, each counting what reaches the hardware or the computer.

/** A recognizer that hears scripted phrases, or waits until cancelled; counts open microphones. */
class Recognizer : VoiceListener {
    val phrases = ArrayDeque<String>()
    var listens = 0
    var open = 0
    var mostOpen = 0
    private var held: CompletableDeferred<String>? = null

    /** Called as the microphone opens, so a test can count every microphone open at that moment. */
    var opened: () -> Unit = {}

    /** Each listen takes the next one and refuses the phrase with it, before the microphone opens. */
    val refusals = ArrayDeque<VoiceListenException.Reason>()

    override suspend fun listen(locale: String, hints: List<String>): String {
        listens += 1
        refusals.removeFirstOrNull()?.let { throw VoiceListenException(it) }
        open += 1
        mostOpen = maxOf(mostOpen, open)
        opened()
        phrases.removeFirstOrNull()?.let {
            open -= 1
            return it
        }
        val wait = CompletableDeferred<String>()
        held = wait
        return try {
            wait.await()
        } finally {
            open -= 1
        }
    }

    override fun cancel() {
        held?.complete("")
        held = null
    }
}

/**
 * Persi's chat over a socket that may be down: [say] waits for [socket] while it is set, and
 * only words that got past it count as [delivered], as `awaitSocket` then `coordinatorSend`.
 */
class SocketLink : PersiVoiceLink {
    override var onConversation: ((VoiceConversation) -> Unit)? = null
    var chat: VoiceConversation = VoiceConversation(replyId = "old", reply = "Earlier answer.", revision = 1)
    var socket: CompletableDeferred<Unit>? = null
    var answer = VoiceReply(ok = true)
    val delivered = mutableListOf<String>()

    /**
     * With [tracks], the chat follows the person's messages as the engine draws them: a send's
     * row shows at once (pending) and goes again if the send is cancelled, and each reply is
     * drawn after the message it answers.
     */
    var tracks = false

    /** An open approval or question card in Persi's chat, drawn in every picture while set. */
    var approval: VoiceApproval? = null

    /** The run works now, as the chat last saw it live. */
    var running = false

    /** The chat's stream dropped while the socket stays up: the picture reads "not running". */
    var stale = false

    /** The start of an answer still being written, drawn as the latest reply while set. */
    var writing: String? = null

    /** Why a message cannot go now (the computer offline), drawn in every picture while set. */
    var offline: String? = null
    val rows = mutableListOf<Pair<String, String>>()
    private var latest: Triple<String?, String, String>? = null
    private var revision = 1

    fun row(words: String): String? = rows.lastOrNull { it.second == words }?.first

    private fun picture(): VoiceConversation {
        if (!tracks) return chat
        val reply = latest
        revision += 1
        val fragment = writing
        return VoiceConversation(
            replyId = if (fragment != null) "writing" else reply?.second ?: "old",
            reply = fragment ?: reply?.third ?: "Earlier answer.",
            revision = revision,
            latestUserId = rows.lastOrNull()?.first,
            replyAnswersLatest = fragment != null || if (reply == null) rows.isEmpty() else reply.first == rows.lastOrNull()?.first,
            tracksMessages = true,
            approval = approval,
            isRunning = running && !stale,
            synchronized = !stale,
            replyStreaming = fragment != null,
            machineOnline = offline == null,
            problem = offline,
        )
    }

    override suspend fun open(): VoiceConversation = picture()

    override suspend fun say(words: String, utterance: String): VoiceReply {
        val row = "user-$utterance" to words
        if (tracks) rows += row
        try {
            socket?.await()
        } catch (e: CancellationException) {
            rows.remove(row)
            throw e
        }
        delivered += words
        return answer
    }

    /** Persi answers the message [row] with [text], drawn after it. */
    fun answer(row: String?, id: String, text: String) {
        latest = Triple(row, id, text)
        push(picture())
    }

    /** The chat as it is now, pushed again (a run that starts, a stream that drops). */
    fun redraw() = push(picture())

    override fun close() {}

    fun push(update: VoiceConversation) = onConversation?.invoke(update)
}

/** The phone's live microphone and speaker; [listening] while it captures. */
class Device(private val opened: () -> Unit = {}, private val releasing: () -> CompletableDeferred<Unit>? = { null }) : LiveAudioDevice {
    var feed: ((ShortArray) -> Unit)? = null

    /** Every capture callback this microphone was given, as the hardware may still call one late. */
    val feeds = mutableListOf<(ShortArray) -> Unit>()
    var playing = false
    val listening: Boolean get() = feed != null
    override fun start(onSamples: (ShortArray) -> Unit) {
        feed = onSamples
        feeds += onSamples
        opened()
    }
    override fun stop() { feed = null; playing = false }

    /** The last turn's microphone still closing: waits for [releasing] while it is set. */
    override suspend fun awaitReleased() { releasing()?.await() }
    override val isPlaying: Boolean get() = playing
    override fun play(pcm: ByteArray) { playing = true }
    override fun flush() { playing = false }
}

/** A relay that records everything sent to it, also after a close. */
class Relay : LiveRelayChannel {
    val sent = mutableListOf<LiveUplink>()
    var opens = 0
    var holdOpen = false
    private var waiting: CompletableDeferred<Unit>? = null
    var deliver: ((LiveDownlink) -> Unit)? = null

    override suspend fun open(request: LiveSessionRequest, onMessage: (LiveDownlink) -> Unit): LiveSessionInfo {
        opens += 1
        if (holdOpen) CompletableDeferred<Unit>().also { waiting = it }.await()
        deliver = onMessage
        return LiveSessionInfo(sessionId = "live-$opens", secondsLeft = 900, nextSeq = 0)
    }

    fun releaseOpen() {
        holdOpen = false
        waiting?.complete(Unit)
    }

    override fun send(message: LiveUplink) { sent += message }
    override fun cancel() { deliver = null }
    fun push(message: LiveDownlink) = deliver?.invoke(message)
}

class OwnedTalk(
    val talk: VoiceTalk,
    val link: SocketLink,
    val recognizer: Recognizer,
    val speaker: FakeSpeaker,
    val settings: VoiceSettings,
    val model: AppModel,
    val devices: MutableList<Device>,
    val relays: MutableList<Relay>,
    val events: MutableList<String>,
    val holds: EngineHolds,
) {
    val microphones: Int get() = recognizer.open + devices.count { it.listening }

    /** While set, the last microphone is still closing: a new live microphone waits for it. */
    var releasing: CompletableDeferred<Unit>? = null

    /** The most microphones open at once, read each time one opened. */
    var mostMicrophones = 0

    /** The microphone service runs: the last of its starts and ends was a start. */
    val serviceOn: Boolean get() = events.lastIndexOf("capture") > events.lastIndexOf("ended")

    fun microphoneOpened() {
        mostMicrophones = maxOf(mostMicrophones, microphones)
    }
}

fun TestScope.ownedTalk(
    holdOpen: Boolean = false,
    speaker: FakeSpeaker = FakeSpeaker(finishAtOnce = true),
    asleep: () -> Long = { 0L },
): OwnedTalk {
    val engine = FixtureEngine(FixtureScenario.Default, aideEnabled = true, scope = backgroundScope)
    engine.latencyMs = 0
    engine.streamDelayMs = 0
    val model = AppModel(engine)
    val preferences = MemoryPhonePreferences()
    val settings = VoiceSettings(preferences).also { it.engine = VoiceEngineChoice.BuiltIn }
    val clock = { testScheduler.currentTime }
    val picker = VoiceMachinePicker(preferences, backgroundScope, clock) { (engine.voiceStatus(it) as? VoiceStatusAnswer.Answered)?.status }
    val link = SocketLink()
    val recognizer = Recognizer()
    lateinit var parts: OwnedTalk
    recognizer.opened = { parts.microphoneOpened() }
    val devices = mutableListOf<Device>()
    val relays = mutableListOf<Relay>()
    val events = mutableListOf<String>()
    var n = 0
    val talk = VoiceTalk(
        model = model,
        scope = backgroundScope,
        settings = settings,
        picker = picker,
        makeController = { PersiVoiceController(link, recognizer, speaker, backgroundScope, audio = { events += "audio:$it" }, makeId = { "voice-${++n}" }) },
        now = { clock() + asleep() },
        live = VoiceTalk.LiveParts(
            channel = { Relay().also { it.holdOpen = holdOpen; relays += it } },
            audio = { Device({ parts.microphoneOpened() }, { parts.releasing }).also { devices += it } },
            locale = { "en-US" },
            release = { events += "release" },
        ),
    )
    val holds = EngineHolds()
    talk.hooks = holds.holdingVoice(VoiceTalk.Hooks(began = { events += "began" }, ended = { events += "ended" }, capture = { events += "capture" }))
    parts = OwnedTalk(talk, link, recognizer, speaker, settings, model, devices, relays, events, holds)
    return parts
}
