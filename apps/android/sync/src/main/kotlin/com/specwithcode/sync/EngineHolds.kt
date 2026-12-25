package com.specwithcode.sync

/**
 * Keeps the engine up in the background while something needs it: port of the iPhone's
 * `EngineHolds` (`App/EngineActivity.swift`). A voice turn holds it under `"voice"` for the whole
 * turn; when the last hold lets go in the background, the sockets close as before. The iPhone's
 * CarPlay scene and watch take holds that need the phone unlocked ([holdUnlocked]); Android has
 * neither today, but the rule is kept so a later holder gets the same behaviour. Main thread only.
 */
class EngineHolds(
    /** Hands the decision to the engine; set once at launch. */
    var setActive: ((Boolean) -> Unit)? = null,
) {
    /** Whether the app is in front. */
    var foreground: Boolean = false
        private set

    var holds: Set<String> = emptySet()
        private set

    /** Holds that need the phone unlocked, let go at once when it starts locking. */
    var unlockedOnly: Set<String> = emptySet()
        private set

    /** The phone counts as locked from here, before the system says protected data is gone. */
    var locking: Boolean = false
        private set

    /** What the engine was last told; null before the first word. */
    var applied: Boolean? = null
        private set

    val isActive: Boolean get() = wantsActive(foreground, holds)

    /**
     * The app came to the front (true) or left it (false); null leaves the engine as it is.
     * Back in front always reaches the engine: it refreshes stale sign-ins and restarts
     * connections even when a hold kept it up.
     */
    fun scene(active: Boolean?) {
        active ?: return
        foreground = active
        if (active) tell(true) else if (!isActive) tell(false)
    }

    fun hold(reason: String) {
        holds = holds + reason
        if (applied != true) tell(true)
    }

    /** Tells the engine to keep its sockets closed now, as at a cold launch with the phone locked. */
    fun park() {
        if (isActive) return
        tell(false)
    }

    fun release(reason: String) {
        unlockedOnly = unlockedOnly - reason
        if (reason !in holds) return
        holds = holds - reason
        if (!isActive && applied != false) tell(false)
    }

    /**
     * Takes a hold that needs the phone unlocked. Refused, and any earlier one let go, while the
     * phone is locked or locking.
     */
    fun holdUnlocked(reason: String, locked: Boolean): Boolean {
        if (locking || locked) {
            release(reason)
            return false
        }
        unlockedOnly = unlockedOnly + reason
        hold(reason)
        return true
    }

    /** Protected data going (true) lets every hold that needs the phone unlocked go; back (false) allows them again. */
    fun protectedData(going: Boolean) {
        locking = going
        if (!going) return
        for (reason in unlockedOnly) release(reason)
    }

    /** Wraps a voice turn's hooks: the engine is held from the turn's start to its end. */
    fun holdingVoice(hooks: VoiceTalk.Hooks): VoiceTalk.Hooks = VoiceTalk.Hooks(
        began = {
            hold(VOICE)
            hooks.began()
        },
        phase = hooks.phase,
        ended = {
            // The hold goes even when the app's own end (the microphone service) throws.
            try {
                hooks.ended()
            } finally {
                release(VOICE)
            }
        },
        capture = hooks.capture,
    )

    private fun tell(value: Boolean) {
        applied = value
        setActive?.invoke(value)
    }

    companion object {
        const val VOICE = "voice"

        /** Whether the engine keeps its machine connections: in the foreground, or while anything holds it. */
        fun wantsActive(foreground: Boolean, holds: Set<String>): Boolean = foreground || holds.isNotEmpty()
    }
}
