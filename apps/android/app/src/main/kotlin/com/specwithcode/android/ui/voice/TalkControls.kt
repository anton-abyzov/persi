package com.specwithcode.android.ui.voice

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.specwithcode.android.app.voice.TalkMicrophone
import com.specwithcode.android.app.voice.TalkUi
import com.specwithcode.android.app.voice.VoiceTalkHost
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing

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
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) latest.talk() else latest.microphoneDenied()
    }
    return remember(host, permission) {
        { request ->
            when (request) {
                TalkRequest.WhatNeedsMe -> host.askWhatNeedsMe()
                TalkRequest.Talk -> {
                    val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                    // A running turn is stopped by the same tap, with or without the microphone.
                    if (!host.ui.value.isRunning && TalkMicrophone.asksFirst(host.needsMicrophone, granted)) {
                        permission.launch(Manifest.permission.RECORD_AUDIO)
                    } else {
                        host.talk()
                    }
                }
            }
        }
    }
}

/**
 * Talk to Persi by voice, beside Persi's row (1690). The microphone glyph turns to a waveform in
 * the accent colour while a turn runs; its state description is the turn's phase.
 */
@Composable
fun PersiTalkButton(tag: String, modifier: Modifier = Modifier) {
    val ui = rememberTalkUi() ?: return
    if (!ui.available) return
    val start = rememberTalkStarter() ?: return
    IconButton(
        onClick = { start(TalkRequest.Talk) },
        modifier = modifier
            .size(WeaveSize.minTap)
            .semantics {
                contentDescription = TalkLabels.TALK
                stateDescription = ui.phaseLabel
            }
            .testTag(tag),
    ) {
        Icon(
            if (ui.isRunning) TalkIcons.Waveform else TalkIcons.Mic,
            contentDescription = null,
            tint = if (ui.isRunning) Weave.colors.iris else Weave.colors.muted,
            modifier = Modifier.size(20.dp),
        )
    }
}

/**
 * The composer's "Talk live with Persi" in every chat while Persi is on. It stops dictation first;
 * while a turn runs it reads "End live talk" and the same tap rules apply.
 */
@Composable
fun ComposerTalkButton(onBeforeTalk: () -> Unit, modifier: Modifier = Modifier) {
    val ui = rememberTalkUi() ?: return
    if (!ui.available) return
    val start = rememberTalkStarter() ?: return
    IconButton(
        onClick = {
            onBeforeTalk()
            start(TalkRequest.Talk)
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
fun TalkNotice(modifier: Modifier = Modifier) {
    val host = LocalTalk.current ?: return
    val ui = rememberTalkUi() ?: return
    val notice = ui.notice ?: return
    val context = LocalContext.current
    Banner(
        notice,
        Tone.Warn,
        modifier.padding(vertical = WeaveSpacing.s1).testTag("talk.notice"),
        actionLabel = TalkMicrophone.OPEN_SETTINGS,
        onAction = {
            host.dismissNotice()
            com.specwithcode.android.ui.chat.openAppSettings(context)
        },
    )
}

/** The words of the Talk controls, as on the iPhone. */
object TalkLabels {
    const val TALK = "Talk to Persi"
    const val TALK_LIVE = "Talk live with Persi"
    const val END_LIVE = "End live talk"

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

    private fun icon(name: String, path: String): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).addPath(addPathNodes(path), fill = SolidColor(Color.Black)).build()
}
