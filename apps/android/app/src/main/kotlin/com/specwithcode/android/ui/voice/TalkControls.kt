package com.specwithcode.android.ui.voice

import android.Manifest
import androidx.compose.animation.core.animateFloat
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.edit
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.ui.Alignment
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.sync.LivePhase
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.app.voice.MicrophoneFeature
import com.specwithcode.android.app.voice.TalkMicrophone
import com.specwithcode.android.app.voice.rememberHasMicrophone
import com.specwithcode.android.app.voice.TalkUi
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.VoiceSubstitute

/** Talk for the screens under it; null where there is none (previews, screen tests). */
val LocalTalk = staticCompositionLocalOf<VoiceTalkHost?> { null }

/** What a Talk entry point asks for. */
enum class TalkRequest {
    /** One voice turn, or the tap rules of the one running. */
    Talk,

    /** "What needs me": Persi is asked without listening. */
    WhatNeedsMe,
}

/** Talk's controls state, or null without Talk. */
@Composable
fun rememberTalkUi(): TalkUi? {
    val host = LocalTalk.current ?: return null
    val ui by host.ui.collectAsStateWithLifecycle()
    return ui
}

/**
 * Starts Talk, asking for the microphone first where a turn needs it. A refusal shows why Talk is
 * off beside its button, with a way to Settings. Null without Talk.
 */
@Composable
fun rememberTalkStarter(): ((TalkRequest) -> Unit)? {
    val host = LocalTalk.current ?: return null
    val context = LocalContext.current
    val latest by rememberUpdatedState(host)
    fun microphoneGranted() = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    // The microphone and, once, the notification that carries Stop; the turn needs only the first.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { answers ->
        val microphone = answers[Manifest.permission.RECORD_AUDIO] ?: microphoneGranted()
        if (microphone || !TalkMicrophone.asksFirst(latest.needsMicrophone, granted = false)) latest.talk() else latest.microphoneDenied()
    }
    return remember(host, permission) {
        { request ->
            when (request) {
                TalkRequest.WhatNeedsMe -> host.askWhatNeedsMe()
                TalkRequest.Talk -> {
                    val prefs = context.getSharedPreferences(TALK_PREFS, Context.MODE_PRIVATE)
                    val asks = TalkMicrophone.permissions(
                        needsMicrophone = host.needsMicrophone,
                        microphoneGranted = microphoneGranted(),
                        notificationsAreAsked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU,
                        notificationsGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED,
                        notificationsAskedBefore = prefs.getBoolean(NOTIFICATIONS_ASKED, false),
                    )
                    // A running turn is stopped by the same tap, with or without the microphone.
                    if (!host.ui.value.isRunning && asks.isNotEmpty()) {
                        if (Manifest.permission.POST_NOTIFICATIONS in asks) prefs.edit { putBoolean(NOTIFICATIONS_ASKED, true) }
                        permission.launch(asks.toTypedArray())
                    } else {
                        host.talk()
                    }
                }
            }
        }
    }
}

private const val TALK_PREFS = "talk"
private const val NOTIFICATIONS_ASKED = "notifications_asked"

/**
 * Talk to Persi by voice, beside Persi's row (1690). The microphone glyph turns to a waveform in
 * the accent colour while a turn runs; its state description is the turn's phase.
 */
@Composable
fun PersiTalkButton(tag: String, modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    val hasMicrophone = rememberHasMicrophone()
    val canListen = MicrophoneFeature.canListen(host.needsMicrophone, hasMicrophone)
    if (!MicrophoneFeature.talkShown(ui.available, host.needsMicrophone, hasMicrophone, ui.isRunning)) return
    val start = rememberTalkStarter() ?: return
    IconButton(
        onClick = { TalkTaps.talkButton(ui.isRunning, canListen, stop = host::stop) { start(TalkRequest.Talk) } },
        modifier = modifier
            .size(WeaveSize.minTap)
            .semantics {
                contentDescription = TalkLabels.TALK
                stateDescription = ui.phaseLabel
            }
            .testTag(tag),
    ) {
        if (ui.isRunning) {
            ListeningWaveform(Weave.colors.iris, animating = ui.animatesWaveform, modifier = Modifier.size(20.dp))
        } else {
            Icon(TalkIcons.Mic, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(20.dp))
        }
    }
}

/**
 * The waveform glyph. While [animating] its bars light one after another, as the iPhone's
 * `.symbolEffect(.variableColor.iterative)`; still with animations off, as Reduce Motion keeps it.
 * Drawn bar by bar through the colour's alpha, so no layer is composited offscreen.
 */
@Composable
internal fun ListeningWaveform(color: androidx.compose.ui.graphics.Color, animating: Boolean, modifier: Modifier = Modifier) {
    val still = com.specwithcode.android.ui.chat.animationsOff()
    val lit = if (animating && !still) {
        val transition = androidx.compose.animation.core.rememberInfiniteTransition(label = "waveform")
        val step by transition.animateFloat(
            initialValue = 0f,
            targetValue = WAVEFORM_BARS.size.toFloat(),
            animationSpec = androidx.compose.animation.core.infiniteRepeatable(
                androidx.compose.animation.core.tween(WAVEFORM_BARS.size * 180, easing = androidx.compose.animation.core.LinearEasing),
            ),
            label = "waveformStep",
        )
        step.toInt().coerceAtMost(WAVEFORM_BARS.size - 1)
    } else null
    androidx.compose.foundation.Canvas(modifier) {
        val unit = size.minDimension / 24f
        WAVEFORM_BARS.forEachIndexed { index, (x, top, bottom) ->
            val alpha = if (lit == null || index == lit) 1f else 0.35f
            drawRect(
                color = color.copy(alpha = color.alpha * alpha),
                topLeft = androidx.compose.ui.geometry.Offset(x * unit, top * unit),
                size = androidx.compose.ui.geometry.Size(2f * unit, (bottom - top) * unit),
            )
        }
    }
}

/** The bars of [TalkIcons.Waveform] on its 24-unit grid: left edge, top, bottom. */
private val WAVEFORM_BARS = listOf(
    Triple(3f, 10f, 14f),
    Triple(7f, 6f, 18f),
    Triple(11f, 2f, 22f),
    Triple(15f, 6f, 18f),
    Triple(19f, 10f, 14f),
)

/**
 * Persi's voice, one tap from Talk (1886 AC-13): shown with GPT-Live chosen and voices listed. It
 * warns when the last talk used another voice than the one chosen.
 */
@Composable
fun PersiVoiceMenu(tag: String, modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    // The voice is Talk's: no Talk, no menu.
    // GPT-Live voices need the microphone, so a running typed question does not bring the menu back.
    if (!MicrophoneFeature.talkShown(ui.available, host.needsMicrophone, rememberHasMicrophone(), isRunning = false) || !ui.showsVoiceMenu) return
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        IconButton(
            onClick = { open = true },
            modifier = Modifier
                .size(WeaveSize.minTap)
                .semantics { contentDescription = VoiceSubstitute.accessibilityLabel(ui.voiceLabel, ui.substitute) }
                .testTag(tag),
        ) {
            Icon(
                if (ui.substitute == null) TalkIcons.VoiceOver else Icons.Filled.Warning,
                contentDescription = null,
                tint = if (ui.substitute == null) Weave.colors.muted else Weave.colors.warn,
                modifier = Modifier.size(18.dp),
            )
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.testTag("$tag.menu")) {
            ui.substitute?.let { used ->
                Text(
                    VoiceSubstitute.menuLine(used, ui.voiceLabel),
                    style = MaterialTheme.typography.bodySmall,
                    color = Weave.colors.muted,
                    modifier = Modifier
                        .widthIn(max = 280.dp)
                        .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
                        .testTag("$tag.substitute"),
                )
            }
            for (group in ui.voiceGroups) {
                Text(
                    group.title,
                    style = MaterialTheme.typography.labelMedium,
                    color = Weave.colors.muted,
                    modifier = Modifier.padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s1).semantics { heading() },
                )
                for (voice in group.voices) {
                    DropdownMenuItem(
                        text = {
                            Column {
                                Text(voice.name, color = Weave.colors.ink)
                                voice.description?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
                            }
                        },
                        trailingIcon = if (voice.id == ui.chosenVoiceId) { { Icon(Icons.Filled.Check, contentDescription = "Chosen", tint = Weave.colors.iris) } } else null,
                        onClick = {
                            host.chooseVoice(voice.id)
                            open = false
                        },
                        modifier = Modifier.testTag("$tag.voice.${voice.id}"),
                    )
                }
            }
        }
    }
}

/**
 * The composer's "Talk live with Persi" in every chat while Persi is on. It stops dictation first.
 * While a turn runs it reads "End live talk" and ends the turn, whatever phase it is in
 * ([TalkTaps.composer]).
 */
@Composable
fun ComposerTalkButton(onBeforeTalk: () -> Unit, modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    if (!MicrophoneFeature.talkShown(ui.available, host.needsMicrophone, rememberHasMicrophone(), ui.isRunning)) return
    val start = rememberTalkStarter() ?: return
    IconButton(
        onClick = {
            onBeforeTalk()
            TalkTaps.composer(ui.isRunning, stop = host::stop) { start(TalkRequest.Talk) }
        },
        modifier = modifier
            .padding(bottom = 4.dp)
            .size(WeaveSize.minTap)
            .semantics { stateDescription = ui.phaseLabel }
            .testTag("composer.talk"),
        colors = IconButtonDefaults.iconButtonColors(
            containerColor = if (ui.isRunning) Weave.colors.iris else Color.Transparent,
            contentColor = if (ui.isRunning) Weave.colors.onIris else Weave.colors.muted,
        ),
    ) {
        Icon(TalkIcons.Waveform, contentDescription = if (ui.isRunning) TalkLabels.END_LIVE else TalkLabels.TALK_LIVE)
    }
}

/** Why Talk could not start (the microphone refused), with a way to Settings. */
@Composable
fun TalkNotice(tag: String, modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    val notice = ui.notice ?: return
    val context = LocalContext.current
    Banner(
        notice,
        Tone.Warn,
        modifier.padding(vertical = WeaveSpacing.s1).testTag(tag),
        actionLabel = TalkMicrophone.OPEN_SETTINGS,
        onAction = {
            host.dismissNotice()
            com.specwithcode.android.ui.chat.openAppSettings(context)
        },
    )
}

/**
 * The live panel while a GPT-Live turn runs (1690 AC-03, 1886 AC-03): where the turn is
 * (connecting, listening, Persi speaking), the voice used instead of the chosen one, "Stop
 * reply" while Persi speaks, and "End". The microphone notification says the same with the
 * screen off. Shown over every screen, at the bottom.
 */
@Composable
fun LiveTalkPanel(modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    val live = ui.live ?: return
    Surface(
        color = Weave.colors.panel,
        contentColor = Weave.colors.ink,
        shape = RoundedCornerShape(WeaveRadius.card),
        border = BorderStroke(WeaveSize.hairline, Weave.colors.line),
        shadowElevation = 6.dp,
        modifier = modifier
            .widthIn(max = WeaveSize.readableColumn)
            .fillMaxWidth()
            .padding(horizontal = WeaveSpacing.gutter, vertical = WeaveSpacing.s2)
            .semantics(mergeDescendants = false) {
                contentDescription = TalkLabels.LIVE_TITLE
                stateDescription = live.label
            }
            .testTag("live.panel"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(WeaveSpacing.s3),
            modifier = Modifier.padding(start = WeaveSpacing.s4, end = WeaveSpacing.s2, top = WeaveSpacing.s2, bottom = WeaveSpacing.s2),
        ) {
            Icon(
                TalkIcons.Waveform,
                contentDescription = null,
                tint = if (live == LivePhase.Speaking) Weave.colors.iris else Weave.colors.muted,
                modifier = Modifier.size(20.dp),
            )
            Column(Modifier.weight(1f)) {
                Text(TalkLabels.LIVE_TITLE, style = MaterialTheme.typography.labelLarge, color = Weave.colors.ink)
                Text(
                    live.label,
                    style = MaterialTheme.typography.bodySmall,
                    color = Weave.colors.muted,
                    modifier = Modifier.testTag("live.state"),
                )
                ui.substitute?.let { used ->
                    Text(
                        TalkLabels.liveVoice(used),
                        style = MaterialTheme.typography.bodySmall,
                        color = Weave.colors.warn,
                        modifier = Modifier.testTag("live.substitute"),
                    )
                }
            }
            if (live == LivePhase.Speaking) {
                // Barge-in, and only that: the reply stops and the session keeps listening.
                TextButton(onClick = { host.interruptReply() }, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("live.interrupt")) {
                    Text(TalkLabels.STOP_REPLY)
                }
            }
            TextButton(onClick = { host.stop() }, modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("live.end")) {
                Text(TalkLabels.END, color = Weave.colors.fail)
            }
        }
    }
}

/**
 * What the Talk controls do when tapped. A control that says End or Stop ends the turn through
 * Stop in every phase; only "Stop reply" in the live panel interrupts and keeps listening.
 */
object TalkTaps {
    /** The composer's control: "End live talk" while a turn runs ends it; otherwise it starts one. */
    fun composer(isRunning: Boolean, stop: () -> Unit, start: () -> Unit) {
        if (isRunning) stop() else start()
    }

    /**
     * Talk beside Persi's row: a tap follows the turn's own tap rules, except where no turn can
     * hear (no microphone). There a running turn is a question read aloud, and the tap stops it
     * rather than end it and open a microphone the device does not have.
     */
    fun talkButton(isRunning: Boolean, canListen: Boolean, stop: () -> Unit, start: () -> Unit) {
        if (isRunning && !canListen) stop() else start()
    }
}

/** The words of the Talk controls, as on the iPhone. */
object TalkLabels {
    const val TALK = "Talk to Persi"
    const val TALK_LIVE = "Talk live with Persi"
    const val END_LIVE = "End live talk"
    const val LIVE_TITLE = "Live with Persi"
    const val STOP_REPLY = "Stop reply"
    const val END = "End"

    /** The live panel's line while another voice than the chosen one answers. */
    fun liveVoice(used: String): String = "Answering in $used"

    /** The composer button's label for a turn running or not. */
    fun composer(isRunning: Boolean): String = if (isRunning) END_LIVE else TALK_LIVE
}

/** Glyphs the core icon set lacks, from the Material icon paths (Apache 2.0, as the icon set). */
internal object TalkIcons {
    val Mic: ImageVector by lazy {
        icon(
            "Mic",
            "M12,14c1.66,0 2.99,-1.34 2.99,-3L15,5c0,-1.66 -1.34,-3 -3,-3S9,3.34 9,5v6c0,1.66 1.34,3 3,3zM17.3,11c0,3 -2.54,5.1 " +
                "-5.3,5.1S6.7,14 6.7,11L5,11c0,3.41 2.72,6.23 6,6.72L11,21h2v-3.28c3.28,-0.48 6,-3.3 6,-6.72h-1.7z",
        )
    }

    /** Material "graphic_eq", the iPhone's waveform. */
    val Waveform: ImageVector by lazy {
        icon("Waveform", "M7,18h2L9,6L7,6v12zM11,22h2L13,2h-2v20zM3,14h2v-4L3,10v4zM15,18h2L17,6h-2v12zM19,10v4h2v-4h-2z")
    }

    /** Material "record_voice_over", the iPhone's person.wave.2. */
    val VoiceOver: ImageVector by lazy {
        icon(
            "VoiceOver",
            "M9,13c2.21,0 4,-1.79 4,-4s-1.79,-4 -4,-4 -4,1.79 -4,4 1.79,4 4,4zM9,15c-2.67,0 -8,1.34 -8,4v2h16v-2c0,-2.66 -5.33,-4 -8,-4z" +
                "M16.76,5.36l-1.68,1.69c0.84,1.18 0.84,2.71 0,3.89l1.68,1.69c2.02,-2.02 2.02,-5.07 0,-7.27zM20.07,2l-1.63,1.63c2.77,3.02 " +
                "2.77,7.56 0,10.74L20.07,16c3.9,-3.89 3.91,-9.95 0,-14z",
        )
    }

    private fun icon(name: String, path: String): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).addPath(addPathNodes(path), fill = SolidColor(Color.Black)).build()
}
