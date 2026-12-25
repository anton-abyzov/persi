package com.specwithcode.android.app.voice

import android.content.Context
import android.content.pm.PackageManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext

/**
 * Devices without a microphone install Persi (the manifest's microphone feature is not required),
 * so every control that would open it checks first, as the camera's do: Talk, dictation and voice
 * memos hide or turn off. "What needs me" and "Ask a question" never listen, so they stay.
 */
object MicrophoneFeature {
    /** What a Talk link or the Talk shortcut says on a device without a microphone. */
    const val MISSING = "This device has no microphone, so Talk is off. You can still type to Persi or ask a question."

    fun present(context: Context): Boolean = context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)

    /** Talk's buttons show where Persi is set up and a turn can hear: sample data hears scripted words and needs no microphone. */
    fun talkShown(available: Boolean, needsMicrophone: Boolean, hasMicrophone: Boolean): Boolean =
        available && (hasMicrophone || !needsMicrophone)

    /** What a Talk link or the launcher's Talk shortcut does. */
    enum class TalkLink {
        /** Talk starts, or offers to. */
        Start,

        /** [MISSING] shows instead: the shortcut cannot be hidden, as launcher shortcuts are fixed. */
        Missing,
    }

    fun talkLink(needsMicrophone: Boolean, hasMicrophone: Boolean): TalkLink =
        if (hasMicrophone || !needsMicrophone) TalkLink.Start else TalkLink.Missing
}

/** Whether this device has a microphone, read once per composition. */
@Composable
fun rememberHasMicrophone(): Boolean {
    val context = LocalContext.current
    return remember(context) { MicrophoneFeature.present(context) }
}
