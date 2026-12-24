package com.specwithcode.android

import androidx.compose.ui.platform.UriHandler
import com.specwithcode.android.ui.components.SafeUriHandler
import kotlin.test.Test
import kotlin.test.assertEquals

/** A link no app opens says so instead of ending the app. */
class SafeUriHandlerTest {
    private class System(private val failure: Exception? = null) : UriHandler {
        val opened = mutableListOf<String>()
        override fun openUri(uri: String) {
            failure?.let { throw it }
            opened += uri
        }
    }

    @Test fun opensTheTrimmedLink() {
        val system = System()
        val failures = mutableListOf<String>()
        SafeUriHandler(system) { failures += it }.openUri("  mailto:ada@example.com\n")
        assertEquals(listOf("mailto:ada@example.com"), system.opened)
        assertEquals(emptyList(), failures)
    }

    @Test fun aLinkNoAppOpensReportsInsteadOfThrowing() {
        val failures = mutableListOf<String>()
        // What the system handler throws for a tel: link on a tablet.
        SafeUriHandler(System(IllegalArgumentException("Can't open tel:+15550100."))) { failures += it }.openUri("tel:+15550100")
        SafeUriHandler(System(SecurityException("Not allowed"))) { failures += it }.openUri("https://example.com")
        SafeUriHandler(System()) { failures += it }.openUri("   ")
        assertEquals(listOf("tel:+15550100", "https://example.com", "   "), failures)
    }
}
