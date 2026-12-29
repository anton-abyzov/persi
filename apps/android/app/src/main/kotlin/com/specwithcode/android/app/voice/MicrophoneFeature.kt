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

    /** A Talk turn can hear here: sample data hears scripted words and needs no microphone. */
    fun canListen(needsMicrophone: Boolean, hasMicrophone: Boolean): Boolean = hasMicrophone || !needsMicrophone

    /**
     * Talk's buttons show where Persi is set up and a turn can hear. While a turn runs they stay,
     * even without a microphone: "What needs me" or a typed question reads its answer aloud, and
     * a tap on the button stops it.
     */
    fun talkShown(available: Boolean, needsMicrophone: Boolean, hasMicrophone: Boolean, isRunning: Boolean): Boolean =
        available && (canListen(needsMicrophone, hasMicrophone) || isRunning)

    /** What a Talk link or the launcher's Talk shortcut does. */
    enum class TalkLink {
        /** Talk starts, or offers to. */
        Start,

        /** [MISSING] shows instead: the shortcut cannot be hidden, as launcher shortcuts are fixed. */
        Missing,
    }

    fun talkLink(needsMicrophone: Boolean, hasMicrophone: Boolean): TalkLink =
        if (canListen(needsMicrophone, hasMicrophone)) TalkLink.Start else TalkLink.Missing
}

/** Whether this device has a microphone, read once per composition. */
@Composable
fun rememberHasMicrophone(): Boolean {
    val context = LocalContext.current
    return remember(context) { MicrophoneFeature.present(context) }
}
