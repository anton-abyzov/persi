package com.specwithcode.android.app.voice

import android.Manifest
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.specwithcode.android.MainActivity
import com.specwithcode.android.R
import com.specwithcode.android.SpecWithCodeApp
import com.specwithcode.sync.VoicePhase
import com.specwithcode.sync.VoiceServiceLifecycle

/** What the Talk notification says. Pure, so it is unit tested; the Android mapping of the iPhone's voice Live Activity. */
data class VoiceTurnNotice(val title: String, val text: String, val listening: Boolean) {
    companion object {
        const val TITLE = "Persi"
        const val STOP = "Stop"

        /** Said from the service's start until the turn reports its first phase: the microphone is not open yet. */
        const val STARTING = "Starting"

        /** Null is a turn that has not reported a phase yet: it never says Listening. */
        fun of(phase: VoicePhase?): VoiceTurnNotice =
            if (phase == null) VoiceTurnNotice(TITLE, STARTING, listening = false) else VoiceTurnNotice(TITLE, phase.label, phase == VoicePhase.Listening)
    }
}

/**
 * The microphone foreground service of a Talk turn. It keeps the turn alive with the screen off
 * (Android's mapping of talking while locked) and shows the phase in an ongoing notification with
 * a Stop action, updated on each phase and gone as soon as the turn ends. Started only while the
 * app is in front and the microphone is allowed, as Android 14 requires.
 */
class VoiceTurnService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                // The turn's end stops the service; the notification goes with the Stop either way.
                (application as? SpecWithCodeApp)?.graph?.voice?.stop()
                NotificationManagerCompat.from(this).cancel(NOTIFICATION_ID)
                if (lifecycle.stage != VoiceServiceLifecycle.Stage.Starting) stopSelf()
            }
            else -> {
                val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
                val started = try {
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(this, latest), type)
                    true
                } catch (_: Exception) {
                    // Not allowed from here (in the background, or the microphone refused meanwhile;
                    // Android clears the start-foreground deadline before it refuses, so stopping
                    // is safe): the turn ends rather than listen without its service.
                    lifecycle.foregroundRefused()
                    stopSelf()
                    (application as? SpecWithCodeApp)?.graph?.voice?.stop()
                    false
                }
                // A turn that ended before the service started stops it only now, in the
                // foreground, so Android never ends the app for a missed startForeground.
                if (started && lifecycle.startedForeground() == VoiceServiceLifecycle.Started.StopNow) {
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        lifecycle.destroyed()
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiped away from recents: the turn ends with the app.
        (application as? SpecWithCodeApp)?.graph?.voice?.stop()
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    companion object {
        const val CHANNEL_ID = "voice-turn"
        private const val NOTIFICATION_ID = 73101
        private const val ACTION_STOP = "com.specwithcode.android.voice.STOP"
        /** The turn's last phase; null until it reports one, so the notification never says Listening early. */
        private var latest: VoicePhase? = null
        private val lifecycle = VoiceServiceLifecycle()

        fun ensureChannel(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Talk to Persi", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shows while you talk to Persi, with a way to stop."
                    setShowBadge(false)
                },
            )
        }

        /**
         * A turn is opening the microphone: the service starts. Returns why it may not (no
         * microphone permission, the app not in front), and then nothing was started.
         */
        fun begin(context: Context): VoiceServiceLifecycle.Refusal? {
            latest = null
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            lifecycle.refusal(granted, inFront())?.let { return it }
            ensureChannel(context)
            if (!lifecycle.begin()) {
                if (lifecycle.postsNotification) update(context, latest)
                return null
            }
            return try {
                ContextCompat.startForegroundService(context, Intent(context, VoiceTurnService::class.java))
                null
            } catch (_: Exception) {
                // ForegroundServiceStartNotAllowedException: Android counts the app as in the background.
                lifecycle.startRefused()
                VoiceServiceLifecycle.Refusal.NotInFront
            }
        }

        /** The app shows a window: the only state Android 14 starts a microphone-type service from. */
        private fun inFront(): Boolean {
            val state = ActivityManager.RunningAppProcessInfo()
            ActivityManager.getMyMemoryState(state)
            return state.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
        }

        /** The turn's phase changed: the notification says so, while the service owns it. */
        fun update(context: Context, phase: VoicePhase?) {
            latest = phase
            if (!lifecycle.postsNotification) return
            try {
                NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification(context, phase))
            } catch (_: SecurityException) {
                // Notifications refused: the service still holds the turn.
            }
        }

        /** The turn ended: the service and its notification go at once, or as soon as the service started. */
        fun end(context: Context) {
            if (lifecycle.end()) context.stopService(Intent(context, VoiceTurnService::class.java))
            NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID)
        }

        private fun notification(context: Context, phase: VoicePhase?): Notification {
            val notice = VoiceTurnNotice.of(phase)
            val open = PendingIntent.getActivity(
                context, NOTIFICATION_ID,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val stop = PendingIntent.getService(
                context, NOTIFICATION_ID, Intent(context, VoiceTurnService::class.java).setAction(ACTION_STOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_notification)
                .setContentTitle(notice.title)
                .setContentText(notice.text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(notice.text))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setColorized(false)
                // Android 16 may promote it to a live update, with the phase as the status bar chip.
                .addExtras(
                    android.os.Bundle().apply {
                        putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true)
                        putString(EXTRA_SHORT_CRITICAL_TEXT, notice.text)
                    },
                )
                .setContentIntent(open)
                .addAction(0, VoiceTurnNotice.STOP, stop)
                .build()
        }

        private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
        private const val EXTRA_SHORT_CRITICAL_TEXT = "android.shortCriticalText"
    }
}

/** The phone's own parts for a Talk turn. */
class AndroidVoicePlatform(private val context: Context) : VoicePlatform {
    // A call or another app taking the audio ends the turn, as the notification's Stop does.
    private val focus by lazy { VoiceAudioFocus(context) { (context.applicationContext as? SpecWithCodeApp)?.graph?.voice?.stop() } }
    private val voice by lazy { AndroidVoiceSpeaker(context) }

    override fun listener() = AndroidVoiceListener(context)
    override fun listener(capture: ScribeCapture) = AndroidVoiceListener(context, capture)
    override val capturesAudio: Boolean get() = android.os.Build.VERSION.SDK_INT >= 33
    override fun systemVoice() = voice
    override fun clipPlayer() = MemoryClipPlayer()
    override fun audio(use: com.specwithcode.sync.VoiceAudioUse) = focus.apply(use)
    override val supportsLive: Boolean get() = true
    override fun liveAudio(onStopped: (String) -> Unit): com.specwithcode.sync.LiveAudioDevice = AndroidLiveAudio(context, onStopped)
    override fun began() {
        val refusal = VoiceTurnService.begin(context) ?: return
        // No turn without its service: ended after the turn's own start returns, never inside it.
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            val host = (context.applicationContext as? SpecWithCodeApp)?.graph?.voice ?: return@post
            host.stop()
            if (refusal == VoiceServiceLifecycle.Refusal.NoMicrophone) host.microphoneDenied()
        }
    }
    override fun phase(phase: VoicePhase, spoken: String?) = VoiceTurnService.update(context, phase)
    override fun ended() = VoiceTurnService.end(context)
}
