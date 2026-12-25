package com.specwithcode.android.app

import com.specwithcode.transport.PairingLink
import com.specwithcode.transport.RouteKind
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.URI
import java.net.URLDecoder

/**
 * Pairing input rules from docs/PROTOCOL.md: wrapped deep links, manual host and code entry,
 * and which links travel over plain http. Pure Kotlin so it is unit tested on the JVM.
 */
object PairingInput {
    /** Characters a pairing code uses (no 0, 1, I or O). */
    const val CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
    const val CODE_LENGTH = 12

    private val wrapperSchemes = setOf("studio", "studio-dev", "specwithcode")
    private val ipv4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}(:\\d+)?$")

    /**
     * Unwraps `studio://…?pairingUrl=` and `specwithcode://pair?link=` into the real link. A value
     * with a broken escape (`%ZZ`, a cut-off `%2`) counts as absent, so the wrapper stays as it is.
     */
    fun unwrap(raw: String): String {
        val trimmed = raw.trim()
        val scheme = trimmed.substringBefore(':', "").lowercase()
        if (scheme !in wrapperSchemes) return trimmed
        val query = trimmed.substringAfter('?', "").substringBefore('#')
        val params = query.split('&').mapNotNull { part ->
            val key = part.substringBefore('=', "")
            val value = runCatching { URLDecoder.decode(part.substringAfter("="), "UTF-8") }.getOrNull()
            if (key.isEmpty() || value == null) null else key to value
        }.toMap()
        return (params["link"] ?: params["pairingUrl"])?.trim() ?: trimmed
    }

    /** Upper-cases a typed code and drops spaces and dashes. */
    fun normalizeCode(code: String): String = code.uppercase().filter { !it.isWhitespace() && it != '-' }

    fun isValidCode(code: String): Boolean {
        val clean = normalizeCode(code)
        return clean.length == CODE_LENGTH && clean.all { it in CODE_ALPHABET }
    }

    /** True for a bare IPv4 or bracketed IPv6 literal, with or without a port. */
    fun isIpLiteral(host: String): Boolean {
        val h = host.trim()
        return ipv4.matches(h) || h.startsWith("[") || h.count { it == ':' } >= 2
    }

    /**
     * The origin for a typed host: a bare IP gets `http://`, anything else `https://`. A host
     * typed with a scheme keeps it. Null when the host is empty or unreadable.
     */
    fun origin(host: String): String? {
        val h = host.trim().trimEnd('/')
        if (h.isEmpty() || h.any { it.isWhitespace() }) return null
        val withScheme = when {
            h.contains("://") -> h
            isIpLiteral(h) -> "http://$h"
            else -> "https://$h"
        }
        val uri = try {
            URI(withScheme)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val authority = uri.rawAuthority?.takeIf { it.isNotEmpty() } ?: return null
        return "$scheme://$authority"
    }

    /** The pairing link for a manual host and code, or null when either is unusable. */
    fun manualLink(host: String, code: String): String? {
        if (!isValidCode(code)) return null
        val origin = origin(host) ?: return null
        return "$origin/pair#token=${normalizeCode(code)}"
    }

    /**
     * The address pairing will send the code to, read exactly the way Connect reads the link:
     * the pairing screen unwraps it once ([unwrap], its `effectiveLink`) and the pairing parser
     * unwraps and reads what is left, so a wrapper around a wrapper and a hosted link's
     * `?host=` are judged by the machine at the bottom. Null when pairing would refuse the
     * link, in which case no code is sent.
     */
    private fun target(link: String): String? = try {
        PairingLink.parse(unwrap(link)).httpBase
    } catch (_: Exception) {
        null
    }

    /** True when the link would send the sign-in over plain http. */
    fun isCleartext(link: String): Boolean =
        (target(link) ?: unwrap(link)).lowercase().startsWith("http://")

    /**
     * The host the link pairs with, read by the same URL parser pairing uses (OkHttp), or
     * null when it has none. `java.net.URI` reads no host for some names OkHttp accepts,
     * such as a label with a leading underscore.
     */
    fun host(link: String): String? =
        (target(link) ?: unwrap(link)).toHttpUrlOrNull()?.host?.takeIf { it.isNotEmpty() }

    /**
     * True when a link from another app must not be used: it would send the sign-in over
     * plain http to a host outside this device, the local network and the tailnet, or to a
     * name without a dot, or no machine address can be read from it at all.
     *
     * A name without a dot is finished by the phone's DNS search domain, so the network the
     * phone is on, not the link, picks the machine that gets the code.
     */
    fun isPublicCleartext(link: String): Boolean {
        val host = host(link) ?: return true
        if (!isCleartext(link)) return false
        return when (RouteKind.classify(host)) {
            RouteKind.PUBLIC -> true
            RouteKind.LAN -> host.trimEnd('.').let { '.' !in it && ':' !in it }
            else -> false
        }
    }
}

/** A link the app was opened with. */
sealed interface DeepLink {
    /** Opens pairing, filled in with [link], or empty when the link named none. */
    data class Pair(val link: String?) : DeepLink
    data class Thread(val environmentId: String, val threadId: String) : DeepLink
    data object Home : DeepLink

    /** Starts a Talk turn with Persi, as the Talk button does. */
    data object Talk : DeepLink

    /** Asks Persi what needs you and reads the answer: the "What needs me" shortcut. */
    data object WhatNeedsMe : DeepLink

    /** Asks for one typed question and reads Persi's answer: the "Ask a question" shortcut. */
    data object AskQuestion : DeepLink

    /**
     * A Talk link from anywhere but the app's own launcher shortcut: Persi opens with Talk ready
     * and the turn starts only from a tap in the app. Never parsed from a link ([arrival] makes it).
     */
    data object TalkReady : DeepLink

    companion object {
        /**
         * `specwithcode://thread/<env>/<id>` opens a thread and `specwithcode://home` the home
         * screen. `specwithcode://pair` opens pairing, filled in from its `link=` or
         * `pairingUrl=` and empty without one; any `studio://` or `studio-dev://` link with a
         * pairing URL opens it filled in. `specwithcode://talk` starts Talk, as on iPhone, and
         * `specwithcode://talk/what-needs-me` asks what needs you, and `specwithcode://talk/ask`
         * asks for a typed question. Scheme and host match in any case.
         */
        fun parse(raw: String?): DeepLink? {
            val value = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val scheme = value.substringBefore(':', "").lowercase()
            if (scheme !in setOf("studio", "studio-dev", "specwithcode")) return null
            val rest = value.substringAfter("://", "").substringBefore('?').substringBefore('#')
            val parts = rest.split('/').filter { it.isNotEmpty() }
            val host = parts.firstOrNull()?.lowercase()
            if (scheme == "specwithcode" && host == "home" && parts.size == 1) return Home
            if (scheme == "specwithcode" && host == "talk") {
                return when (parts.drop(1).map { it.lowercase() }) {
                    emptyList<String>() -> Talk
                    listOf(WHAT_NEEDS_ME) -> WhatNeedsMe
                    listOf(ASK) -> AskQuestion
                    else -> null
                }
            }
            if (parts.size == 3 && host == "thread") {
                // Notifications percent-encode the ids; links from the desktop app do not need to.
                val env = decodePart(parts[1]) ?: return null
                val id = decodePart(parts[2]) ?: return null
                return Thread(env, id)
            }
            val link = PairingInput.unwrap(value).takeIf { it != value }
            if (scheme == "specwithcode") {
                // Only the pair host pairs; a missing or blank link opens the empty pairing screen.
                return if (host == "pair") Pair(link?.takeIf { it.isNotBlank() }) else null
            }
            return link?.let { Pair(it) }
        }

        /**
         * Whether a link may run where it came from. Talk and "What needs me" use the microphone or
         * read aloud without a tap in the app, so:
         * - reopened from Recents with the old link ([fromHistory]), neither runs again;
         * - "What needs me" runs only from the app's own launcher shortcut ([fromShortcut]);
         * - Talk may come from the shortcut or another app, never from a web page ([fromBrowser]),
         *   which on the iPhone Safari asks about first; from another app it only gets Talk ready
         *   ([arrival]);
         * - "Ask a question" only opens a prompt the person fills in, under the same rule as Talk.
         * Every other link runs from anywhere.
         */
        fun allowed(link: DeepLink, fromShortcut: Boolean, fromBrowser: Boolean, fromHistory: Boolean): Boolean = when (link) {
            Talk, AskQuestion -> !fromHistory && (fromShortcut || !fromBrowser)
            WhatNeedsMe -> !fromHistory && fromShortcut
            else -> true
        }

        /**
         * What a link does where it came from, or null when it may not run there ([allowed]).
         * Only the app's own launcher shortcut starts a Talk turn by itself: it opens the alias
         * [SHORTCUT_ACTIVITY], which is not exported, so no other app or page can claim to be it.
         * Talk from any other app becomes [TalkReady] and waits for a tap.
         */
        fun arrival(link: DeepLink, fromShortcut: Boolean, fromBrowser: Boolean, fromHistory: Boolean): DeepLink? {
            if (!allowed(link, fromShortcut, fromBrowser, fromHistory)) return null
            return if (link == Talk && !fromShortcut) TalkReady else link
        }

        /** The launcher shortcuts' entry, an alias of the main activity that no other app can start. */
        const val SHORTCUT_ACTIVITY = "com.specwithcode.android.TalkShortcut"

        /** The path after `talk/` that asks what needs you. */
        const val WHAT_NEEDS_ME = "what-needs-me"

        /** The path after `talk/` that asks for a typed question. */
        const val ASK = "ask"

        private fun decodePart(part: String): String? =
            runCatching { URLDecoder.decode(part.replace("+", "%2B"), "UTF-8") }.getOrNull()?.takeIf { it.isNotBlank() }
    }
}
