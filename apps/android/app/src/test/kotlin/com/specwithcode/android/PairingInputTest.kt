package com.specwithcode.android

import com.specwithcode.android.app.DeepLink
import com.specwithcode.android.app.PairingInput
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PairingInputTest {
    private val code = "ABCD2345EFGH"

    @Test fun bareIpGetsHttpAndNamesGetHttps() {
        assertEquals("http://192.168.1.20:3773/pair#token=$code", PairingInput.manualLink("192.168.1.20:3773", code))
        assertEquals("https://m4.example.ts.net/pair#token=$code", PairingInput.manualLink(" m4.example.ts.net/ ", code))
        assertEquals("http://[fe80::1]:3773", PairingInput.origin("[fe80::1]:3773"))
        assertEquals("https://studio.local:3773", PairingInput.origin("https://studio.local:3773/pair"))
        assertNull(PairingInput.origin("ftp://studio.local"))
        assertNull(PairingInput.origin("my host"))
        assertNull(PairingInput.origin(""))
    }

    @Test fun codesAreNormalizedAndChecked() {
        assertEquals(code, PairingInput.normalizeCode("abcd-2345 efgh"))
        assertTrue(PairingInput.isValidCode("abcd-2345-efgh"))
        assertFalse(PairingInput.isValidCode("ABCD2345EFG"), "too short")
        assertFalse(PairingInput.isValidCode("ABCD2345EFG0"), "0 is not in the alphabet")
        assertNull(PairingInput.manualLink("192.168.1.20", "short"))
    }

    @Test fun wrappedLinksUnwrap() {
        val real = "https://m4.example.ts.net/pair#token=$code"
        val encoded = java.net.URLEncoder.encode(real, "UTF-8")
        assertEquals(real, PairingInput.unwrap("studio://pair?pairingUrl=$encoded"))
        assertEquals(real, PairingInput.unwrap("specwithcode://pair?link=$encoded"))
        assertEquals(real, PairingInput.unwrap(real))
        assertTrue(PairingInput.isCleartext("studio-dev://pair?pairingUrl=" + java.net.URLEncoder.encode("http://10.0.0.2:3773/#token=$code", "UTF-8")))
        assertFalse(PairingInput.isCleartext(real))
    }

    /** A link from another app or a truncated paste can carry a broken escape; it must not crash the app. */
    @Test fun aBrokenEscapeInAWrappedLinkIsIgnored() {
        for (raw in listOf("specwithcode://pair?link=https://host/pair%ZZ", "specwithcode://pair?link=%2", "studio://pair?pairingUrl=https%3A%2F%2Fm4%2")) {
            assertEquals(raw, PairingInput.unwrap(raw))
            assertNull(PairingInput.host(raw))
            assertTrue(PairingInput.isPublicCleartext(raw))
        }
        assertEquals(DeepLink.Pair(null), DeepLink.parse("specwithcode://pair?link=https://host/pair%ZZ"))
        assertNull(DeepLink.parse("studio://pair?pairingUrl=%2"))
        // A broken parameter beside a good one leaves the good one readable.
        val real = "https://m4.example.ts.net/pair#token=$code"
        assertEquals(real, PairingInput.unwrap("specwithcode://pair?from=%ZZ&link=" + java.net.URLEncoder.encode(real, "UTF-8")))
    }

    @Test fun hostedLinksShowAndCheckTheMachineTheyPairWith() {
        // Pairing sends the code to the `?host=` machine, so the banner and the guards read that one.
        val other = "https://my-mac.local/pair?host=https%3A%2F%2Fother.example&label=Mac#token=$code"
        assertEquals("other.example", PairingInput.host(other))
        assertFalse(PairingInput.isCleartext(other))

        val cleartext = "https://x.example/pair?host=http%3A%2F%2F203.0.113.5%3A3773#token=$code"
        assertEquals("203.0.113.5", PairingInput.host(cleartext))
        assertTrue(PairingInput.isCleartext(cleartext))
        assertTrue(PairingInput.isPublicCleartext(cleartext))

        val wrapped = "specwithcode://pair?link=" + java.net.URLEncoder.encode(cleartext, "UTF-8")
        assertEquals("203.0.113.5", PairingInput.host(wrapped))
        assertTrue(PairingInput.isPublicCleartext(wrapped))

        // A plain link keeps today's answers.
        assertEquals("m4.example.ts.net", PairingInput.host("https://m4.example.ts.net/pair#token=$code"))
        assertEquals("10.0.0.2", PairingInput.host("http://10.0.0.2:3773/#token=$code"))
        assertTrue(PairingInput.isCleartext("http://10.0.0.2:3773/#token=$code"))
        assertFalse(PairingInput.isPublicCleartext("http://10.0.0.2:3773/#token=$code"))
    }

    @Test fun nestedWrappersAreJudgedByTheMachinePairingReaches() {
        // Connect unwraps the screen's link once more before pairing reads it, so a wrapper
        // around a wrapper must be judged by the machine at the bottom.
        fun wrap(scheme: String, key: String, inner: String) =
            "$scheme://pair?$key=" + java.net.URLEncoder.encode(inner, "UTF-8")

        val direct = "http://203.0.113.5:3773/#token=$code"
        val nested = wrap("specwithcode", "link", wrap("studio", "pairingUrl", direct))
        assertEquals("203.0.113.5", PairingInput.host(nested))
        assertTrue(PairingInput.isCleartext(nested))
        assertTrue(PairingInput.isPublicCleartext(nested))

        val hosted = "https://x.example/pair?host=http%3A%2F%2F203.0.113.5#token=$code"
        val nestedHosted = wrap("studio", "pairingUrl", wrap("specwithcode", "link", hosted))
        assertEquals("203.0.113.5", PairingInput.host(nestedHosted))
        assertTrue(PairingInput.isPublicCleartext(nestedHosted))

        // An https machine at the bottom stays fine.
        val safe = wrap("specwithcode", "link", wrap("studio", "pairingUrl", "https://m4.example.ts.net/pair#token=$code"))
        assertEquals("m4.example.ts.net", PairingInput.host(safe))
        assertFalse(PairingInput.isCleartext(safe))
    }

    @Test fun theBannerReadsHostsTheWayPairingDoes() {
        // A DNS label with a leading underscore pairs (OkHttp accepts it) but java.net.URI
        // reads no host, which left the banner empty and Connect enabled.
        val underscore = "https://_svc.example.com/pair#token=$code"
        assertEquals("_svc.example.com", PairingInput.host(underscore))
        assertFalse(PairingInput.isPublicCleartext(underscore))
        val hosted = "https://x.example/pair?host=https%3A%2F%2F_svc.example.com#token=$code"
        assertEquals("_svc.example.com", PairingInput.host(hosted))

        // When no machine address can be read at all, an external link is not used.
        assertNull(PairingInput.host("not a pairing link"))
        assertTrue(PairingInput.isPublicCleartext("not a pairing link"))
    }

    @Test fun aBareNameFromAnotherAppIsNotTrustedOverHttp() {
        // A name without a dot is finished by the phone's DNS search domain, so the network
        // the phone is on, not the link, decides which machine gets the code over plain http.
        val bare = "http://build:3773/#token=$code"
        assertTrue(PairingInput.isPublicCleartext(bare))
        assertTrue(PairingInput.isPublicCleartext("specwithcode://pair?link=" + java.net.URLEncoder.encode(bare, "UTF-8")))
        assertTrue(PairingInput.isPublicCleartext("https://x.example/pair?host=http%3A%2F%2Fbuild%3A3773#token=$code"))

        // https still protects the code, and loopback, mDNS and private addresses stay local.
        assertFalse(PairingInput.isPublicCleartext("https://build:3773/#token=$code"))
        assertFalse(PairingInput.isPublicCleartext("http://localhost:3773/#token=$code"))
        assertFalse(PairingInput.isPublicCleartext("http://my-mac.local:3773/#token=$code"))
        assertFalse(PairingInput.isPublicCleartext("http://192.168.1.20:3773/#token=$code"))
        assertFalse(PairingInput.isPublicCleartext("http://[fe80::1]:3773/#token=$code"))
    }

    @Test fun deepLinksOpenPairingOrAThread() {
        val real = "https://m4.example.ts.net/pair#token=$code"
        assertEquals(DeepLink.Pair(real), DeepLink.parse("studio://pair?pairingUrl=" + java.net.URLEncoder.encode(real, "UTF-8")))
        assertEquals(DeepLink.Thread("env-studio-mac", "t-release"), DeepLink.parse("specwithcode://thread/env-studio-mac/t-release"))
        // Notification taps percent-encode the ids (Uri.encode); a plus stays a plus.
        assertEquals(DeepLink.Thread("env 1", "t+1"), DeepLink.parse("specwithcode://thread/env%201/t+1"))
        assertEquals(DeepLink.Home, DeepLink.parse("specwithcode://home"))
        assertNull(DeepLink.parse("studio://home"))
        assertNull(DeepLink.parse("https://example.com"))
        assertNull(DeepLink.parse("studio://somewhere"))
        assertNull(DeepLink.parse(null))
    }

    @Test fun pairLinksNeedThePairHostAndOpenEmptyWithoutALink() {
        val real = "https://m4.example.ts.net/pair#token=$code"
        val encoded = java.net.URLEncoder.encode(real, "UTF-8")
        assertEquals(DeepLink.Pair(real), DeepLink.parse("specwithcode://pair?link=$encoded"))
        assertEquals(DeepLink.Pair("https://x"), DeepLink.parse("specwithcode://pair?pairingUrl=https%3A%2F%2Fx"))
        // No link, or a blank one: the pairing screen opens empty.
        assertEquals(DeepLink.Pair(null), DeepLink.parse("specwithcode://pair"))
        assertEquals(DeepLink.Pair(null), DeepLink.parse("specwithcode://pair?link=%20"))
        // Another host never pairs, link or not.
        assertNull(DeepLink.parse("specwithcode://open?link=$encoded"))
        // Scheme and host match in any case; the ids keep theirs.
        assertEquals(DeepLink.Thread("Env-A", "T-1"), DeepLink.parse("SpecWithCode://THREAD/Env-A/T-1"))
        assertEquals(DeepLink.Home, DeepLink.parse("specwithcode://Home"))
        assertEquals(DeepLink.Pair(null), DeepLink.parse("SpecWithCode://PAIR"))
    }

    @Test fun talkLinksStartTalkOrAskWhatNeedsYou() {
        assertEquals(DeepLink.Talk, DeepLink.parse("specwithcode://talk"))
        assertEquals(DeepLink.Talk, DeepLink.parse("SpecWithCode://TALK/"))
        assertEquals(DeepLink.WhatNeedsMe, DeepLink.parse("specwithcode://talk/what-needs-me"))
        assertEquals(DeepLink.WhatNeedsMe, DeepLink.parse("specwithcode://talk/What-Needs-Me?from=shortcut"))
        assertEquals(DeepLink.AskQuestion, DeepLink.parse("specwithcode://talk/ask"))
        assertEquals(DeepLink.AskQuestion, DeepLink.parse("SpecWithCode://Talk/ASK"))
        // Only the app's own scheme talks; anything else under talk is not a link.
        assertNull(DeepLink.parse("studio://talk"))
        assertNull(DeepLink.parse("specwithcode://talk/somewhere"))
    }

    /** Talk links run only where a person asked for them: never from Recents or a web page, and "What needs me" only from the shortcut. */
    @Test fun talkLinksRunOnlyFromWhereAPersonAsked() {
        fun allowed(link: DeepLink, shortcut: Boolean = false, browser: Boolean = false, history: Boolean = false) =
            DeepLink.allowed(link, shortcut, browser, history)
        assertTrue(allowed(DeepLink.Talk, shortcut = true))
        assertTrue(allowed(DeepLink.Talk), "another app may start Talk, as on the iPhone")
        assertFalse(allowed(DeepLink.Talk, browser = true), "a web page cannot open the microphone")
        assertFalse(allowed(DeepLink.Talk, shortcut = true, history = true), "reopened from Recents")
        assertTrue(allowed(DeepLink.WhatNeedsMe, shortcut = true))
        assertFalse(allowed(DeepLink.WhatNeedsMe), "another app cannot have the phone read what needs you")
        assertFalse(allowed(DeepLink.WhatNeedsMe, browser = true))
        assertFalse(allowed(DeepLink.WhatNeedsMe, shortcut = true, history = true))
        // "Ask a question" only opens a prompt the person fills in: Talk's rule.
        assertTrue(allowed(DeepLink.AskQuestion, shortcut = true))
        assertTrue(allowed(DeepLink.AskQuestion))
        assertFalse(allowed(DeepLink.AskQuestion, browser = true))
        assertFalse(allowed(DeepLink.AskQuestion, shortcut = true, history = true))
        assertTrue(allowed(DeepLink.Home, browser = true, history = true))
        assertTrue(allowed(DeepLink.Pair("studio://pair?x=1"), browser = true))
    }

    /**
     * Only the app's own launcher shortcut starts a Talk turn by itself. The same link from any
     * other app opens Persi with Talk ready and waits for a tap; a web page and Recents still do
     * nothing.
     */
    @Test fun onlyTheLauncherShortcutStartsTalkWithoutATap() {
        fun arrival(link: DeepLink, shortcut: Boolean = false, browser: Boolean = false, history: Boolean = false) =
            DeepLink.arrival(link, shortcut, browser, history)
        assertEquals(DeepLink.Talk, arrival(DeepLink.Talk, shortcut = true))
        assertEquals(DeepLink.TalkReady, arrival(DeepLink.Talk), "another app's link waits for a tap")
        assertNull(arrival(DeepLink.Talk, browser = true))
        assertNull(arrival(DeepLink.Talk, shortcut = true, history = true))
        assertEquals(DeepLink.WhatNeedsMe, arrival(DeepLink.WhatNeedsMe, shortcut = true))
        assertNull(arrival(DeepLink.WhatNeedsMe))
        assertEquals(DeepLink.AskQuestion, arrival(DeepLink.AskQuestion), "a prompt the person fills in, then taps Ask")
        assertEquals(DeepLink.Home, arrival(DeepLink.Home, browser = true))
        assertNull(DeepLink.parse("specwithcode://talk/ready"), "no link names the ready state")
    }
}
