package com.specwithcode.sync

/**
 * When the Talk turn's microphone service may be stopped and who owns its notification. Android
 * ends the app with "Context.startForegroundService() did not then call Service.startForeground()"
 * when a service started that way is stopped before its first `startForeground`, so a turn that
 * ends that early stops the service only once the service went to the foreground. Only a service
 * in the foreground posts the ongoing notification, so none outlives it. Main thread only.
 */
class VoiceServiceLifecycle {
    enum class Stage {
        /** No service. */
        Idle,

        /** Asked to start in the foreground; it has not called `startForeground` yet. */
        Starting,

        /** In the foreground with its notification. */
        Foreground,
    }

    var stage: Stage = Stage.Idle
        private set

    /** The turn ended while the service was starting: it stops as soon as it is in the foreground. */
    var stopWhenStarted: Boolean = false
        private set

    /** Phase changes post the notification only while the service owns it. */
    val postsNotification: Boolean get() = stage == Stage.Foreground && !stopWhenStarted

    /** A turn began. True when the service must be asked to start. */
    fun begin(): Boolean {
        stopWhenStarted = false
        return when (stage) {
            Stage.Idle -> {
                stage = Stage.Starting
                true
            }
            Stage.Starting, Stage.Foreground -> false
        }
    }

    /** Asking to start failed (not allowed from here): no service runs. */
    fun startRefused() {
        stage = Stage.Idle
        stopWhenStarted = false
    }

    /** What the service does once it was started. */
    enum class Started {
        /** Stays in the foreground for the turn. */
        Stay,

        /** The turn already ended: leave the foreground and stop now. */
        StopNow,
    }

    /** The service called `startForeground`. */
    fun startedForeground(): Started {
        if (stopWhenStarted || stage == Stage.Idle) {
            stage = Stage.Idle
            stopWhenStarted = false
            return Started.StopNow
        }
        stage = Stage.Foreground
        return Started.Stay
    }

    /** `startForeground` was refused: the service stopped itself and owns no notification. */
    fun foregroundRefused() {
        stage = Stage.Idle
        stopWhenStarted = false
    }

    /** The service went away (the system stopped it, or its own stop): the next turn starts a new one. */
    fun destroyed() {
        if (stage == Stage.Foreground) stage = Stage.Idle
    }

    /** The turn ended. True when the service can be stopped now; false while it is still starting. */
    fun end(): Boolean = when (stage) {
        Stage.Idle -> false
        Stage.Starting -> {
            stopWhenStarted = true
            false
        }
        Stage.Foreground -> {
            stage = Stage.Idle
            true
        }
    }
}
