package com.specwithcode.sync

import java.time.Duration
import java.time.Instant

// How a machine's state reads on every screen, and what to do when it cannot be reached. Port of
// the iPhone's `MachineRecovery.swift`, `Mapping.swift` (statusLabel) and `ConnectViews.swift`
// (connectStatusLabel). "iPhone" reads "phone" here.

/** Reconnect makes sense: not paused, and not a pairing or version the machine refuses. */
val MachineSummary.canRetryConnection: Boolean
    get() = !isDisconnected && status != MachineStatus.NeedsRepair && status != MachineStatus.Unsupported

/**
 * The status a person reads for a machine in lists, Settings and its page: a pause, an approval
 * wait and team rules come before the connection itself.
 */
fun MachineSummary.statusLabel(now: Instant = Instant.now()): String = when {
    isDisconnected -> "Disconnected on this phone"
    deviceApprovalCode != null -> "Waiting for approval"
    teamRulesRefusal != null -> "Turned off by team rules"
    else -> connectStatusLabel(now) ?: if (isStale) "Catching up" else status.label
}

/** "Offline · checked 5 min ago" for a computer reached through Persi; null when it does not apply. */
fun MachineSummary.connectStatusLabel(now: Instant = Instant.now()): String? {
    if (needsSignIn) return "Sign in again"
    if (!viaConnect || status != MachineStatus.Offline || isStale) return null
    val checked = checkedAt ?: return "Offline"
    return "Offline · checked ${checkedRelative(checked, now)}"
}

/** "just now" under a minute, else a short relative time: "5 min ago", "2 hr ago", "3 days ago". */
internal fun checkedRelative(date: Instant, now: Instant): String {
    val seconds = Duration.between(date, now).seconds
    if (seconds < 60) return "just now"
    return when {
        seconds < 3_600 -> "${seconds / 60} min. ago"
        seconds < 86_400 -> "${seconds / 3_600} hr. ago"
        seconds < 7 * 86_400 -> (seconds / 86_400).let { if (it == 1L) "1 day ago" else "$it days ago" }
        else -> (seconds / (7 * 86_400)).let { if (it == 1L) "1 wk. ago" else "$it wk. ago" }
    }
}

/** The title of the banner a machine page shows while the machine is paused or not online. */
val MachineSummary.recoveryTitle: String
    get() = when {
        isDisconnected -> "Disconnected on this phone"
        deviceApprovalCode != null -> "Waiting for approval on $displayName"
        teamRulesRefusal != null -> "Turned off by team rules"
        needsSignIn -> "Sign in again"
        isRefusingSignIns -> "$displayName is refusing sign-ins for now"
        status == MachineStatus.Unsupported -> "Update needed"
        status == MachineStatus.NeedsRepair -> "Connection needs attention"
        else -> "$displayName is unavailable"
    }

/** What to do about it, in the same order as [recoveryTitle] (the iPhone checks Update before refusing sign-ins here). */
val MachineSummary.recoveryMessage: String
    get() {
        if (isDisconnected) {
            return "Automatic retries are paused. Reconnect when you're ready. Your pairing, saved conversations and drafts stay on this phone."
        }
        deviceApprovalCode?.let { code ->
            return "Open Persi on $displayName and type this code: $code. This phone connects on its own once $displayName allows it."
        }
        teamRulesRefusal?.let { rule ->
            return "$rule Your pairing stays on this phone, and the app connects again when the rule is removed."
        }
        if (needsSignIn) {
            return "Open Persi below and sign in with the same account as your computer. A network outage does not require a new pairing."
        }
        if (status == MachineStatus.Unsupported) return "Update Persi on this phone and on $displayName, then reconnect."
        if (isRefusingSignIns) {
            return "$displayName is up, but it stopped accepting sign-ins from your network for a few minutes after too many failed attempts, " +
                "usually from another device on the same Wi-Fi with an old pairing. You are still signed in. The app tries again on its own; " +
                "updating Persi on $displayName stops one device from locking out the others."
        }
        if (status == MachineStatus.NeedsRepair) {
            if (viaConnect) {
                return "Check your account in Persi, and on the computer check that Settings > Machines > Your phones says it is ready for your phone. " +
                    "As a fallback, you can pair with a fresh link or QR code from that computer."
            }
            return "Use Persi to restore access. The fallback pairing is expired or no longer accepted. To refresh that fallback, open Settings > Machines " +
                "on the computer, choose Pair a phone, then Use a private QR code instead, and use its new link or QR code here."
        }
        if (viaConnect) {
            return "Persi is the primary connection. Check that the computer is awake, Persi is running, and its Settings > Machines > Your phones " +
                "says it is ready for your phone. A saved Wi-Fi or Tailscale pairing is used only as a fallback."
        }
        return "Use Persi to reach this computer. On the computer, open Settings > Machines > Your phones, sign in and turn it on. Then sign in " +
            "with the same account on this phone. Keep the computer awake with Persi running. Wi-Fi or Tailscale pairing is only a fallback."
    }

/** A machine page shows the recovery banner: paused, or not online once the connecting grace is over. */
val MachineSummary.showsRecovery: Boolean get() = isDisconnected || (!status.isOnline && !isSettling)

/** The Persi row on a machine's page. Someone signed in is not told to sign in. */
fun connectMachineRowSubtitle(signedIn: Boolean, email: String?, displayName: String?): String {
    if (!signedIn) return "Primary connection · sign in to reach your computers"
    val name = email ?: displayName ?: return "Primary connection · signed in"
    return "Primary connection · signed in as $name"
}

/** Shown while the relay refuses a sign-in the account service still holds. */
const val CONNECT_RELAY_REFUSED_MESSAGE = "Persi couldn't check your sign-in. Retrying."
