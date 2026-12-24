package com.specwithcode.sync

/**
 * Whether Persi shows, from each machine's own `aideEnabled` setting. Machines can disagree: the
 * desktop writes the switch only to the machines connected at the time. Pure, so it is tested
 * without sockets. Port of the iOS `AideSetting`.
 */
object AideSetting {
    /** What one paired machine says about Persi. */
    data class Machine(
        val environmentId: String,
        /** The pairing is switched on. */
        val enabled: Boolean = true,
        /** The machine's live setting; null until its settings arrive. */
        val aideEnabled: Boolean?,
        /** The setting saved on the phone the last time the machine answered. */
        val cachedAideEnabled: Boolean? = null,
        /**
         * The machine is connected or its thread list is saved on the phone, so its Persi may
         * already be listed. A machine never reached has no say yet.
         */
        val listed: Boolean = true,
    ) {
        /** The live setting, or the saved one until it arrives. */
        val known: Boolean? get() = aideEnabled ?: cachedAideEnabled
    }

    /**
     * Any switched-on machine saying so shows Persi. While a switched-on machine that is
     * connected or listed from the phone's cache has neither live nor saved settings, the
     * previous answer stands, so Persi neither pops in nor vanishes on a cold start before every
     * machine has answered.
     */
    fun visible(machines: List<Machine>, previous: Boolean): Boolean {
        if (machines.any { it.enabled && it.known == true }) return true
        if (machines.any { it.enabled && it.listed && it.known == null }) return previous
        return false
    }
}
