package com.specwithcode.sync

import com.specwithcode.wire.WireDates
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/** What a failed run says when the person can act on it. Ported from the iOS `CoordinatorRecovery`. */
object CoordinatorRecovery {
    private const val RESET_MARKER = "Next observed reset: "

    /**
     * The usage-limit sentence for an error, or null when the error is not a usage limit. The
     * reset time comes from the structured [resetAt], else from the legacy text after
     * "Next observed reset: ". A limited error with no time still names the limit.
     */
    fun limitMessage(
        message: String,
        limited: Boolean,
        resetAt: String?,
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): String? {
        if (!limited && !message.contains("no remaining permitted usage")) return null
        val raw = message.indexOf(RESET_MARKER).takeIf { it >= 0 }?.let { start ->
            message.substring(start + RESET_MARKER.length).split(Regex("\\s+")).firstOrNull { it.isNotEmpty() }
        }
        val date = resetAt?.let(::parse) ?: raw?.let { parse(it.trim('.')) }
            ?: return "This model reached its usage limit."
        val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).withZone(zone).format(date)
        return "This model reached its usage limit. It resets at $time."
    }

    private fun parse(text: String): Instant? = WireDates.parse(text)
}
