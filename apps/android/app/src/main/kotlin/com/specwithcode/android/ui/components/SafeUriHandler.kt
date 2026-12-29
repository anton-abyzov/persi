package com.specwithcode.android.ui.components

import androidx.compose.ui.platform.UriHandler

/**
 * Opens links through [inner] (the system), trimmed, and never throws: a link no app on this
 * phone opens (a `tel:` link on a tablet, a `mailto:` link with no mail app) or a malformed one
 * calls [onFailure] instead of ending the app. Provided app-wide as `LocalUriHandler`, so reply
 * links, Settings rows and team-rule contacts all open through it.
 */
class SafeUriHandler(private val inner: UriHandler, private val onFailure: (String) -> Unit) : UriHandler {
    override fun openUri(uri: String) {
        val link = uri.trim()
        if (link.isEmpty()) return onFailure(uri)
        try {
            inner.openUri(link)
        } catch (_: Exception) {
            onFailure(link)
        }
    }

    companion object {
        const val FAILURE_MESSAGE = "No app on this phone can open this link."
    }
}
