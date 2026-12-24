package com.specwithcode.sync

/**
 * How long the live engine waits for things. The defaults are the iOS `LiveEngine.Options`;
 * tests shorten them or move [now] by hand.
 */
data class LiveTiming(
    /** Model updates are coalesced to at most one per interval. */
    val publishIntervalMillis: Long = 50,
    /** `isLoading` turns off after this even if a machine never answers. */
    val loadingTimeoutMillis: Long = 15_000,
    /** How long a command waits for a machine to come online. */
    val socketWaitMillis: Long = 10_000,
    /** Retries of a command after a transient failure, with the same ids. */
    val retryLimit: Int = 3,
    val retryDelayMillis: Long = 500,
    /** First wait before a failed thread stream subscribes again on the same socket; it doubles per failure up to [resubscribeMaximumMillis]. */
    val resubscribeDelayMillis: Long = 250,
    val resubscribeMaximumMillis: Long = 30_000,
    /** How long an open chat may trail the thread list before it subscribes again. */
    val staleThreadGraceMillis: Long = 3_000,
    /** Minimum time between two catch-ups of every live stream on foreground. */
    val resyncIntervalMillis: Long = 10_000,
    /**
     * How long a machine that has not connected yet reads "Connecting" after the app opens or
     * comes back to the front, before it says offline. It covers the first attempt; a failed
     * attempt shows at once.
     */
    val connectingGraceMillis: Long = 3_000,
    /**
     * The longest a machine's first attempt may stay without a verdict (see
     * [LiveEngine.MachineEntry.isAwaiting]). An attempt ends sooner, as a connection or a failure.
     */
    val verdictLimitMillis: Long = 90_000,
    /** The engine's monotonic clock in milliseconds, for the connecting grace. */
    val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    /** The wait before the next resubscribe after [failures] failures. */
    fun resubscribeDelay(failures: Int): Long =
        minOf(resubscribeMaximumMillis, resubscribeDelayMillis shl minOf(failures, 16))
}
