package com.specwithcode.transport

import okhttp3.Interceptor

/**
 * "SpecWithCode/0.1.9 (Android; build 47)" on every request and WebSocket handshake to a
 * machine or the relay, so a machine's approval popup and device list can say which app
 * version asks (1447). The server reads the version with `SpecWithCode/(\d+\.\d+\.\d+)`;
 * the product token is a protocol identifier, not a name people read.
 */
object PhoneUserAgent {
    const val HEADER = "User-Agent"

    // Declared before [current], whose first value reads it.
    private val VERSION = Regex("""^\d+\.\d+\.\d+$""")

    /** The app's own value; the app sets it once at start from its version name and code. */
    @Volatile
    var current: String = make(null, null)
        private set

    /** Sets [current] from the app's version name and code. */
    fun install(versionName: String?, versionCode: String?) {
        current = make(versionName, versionCode)
    }

    /**
     * "SpecWithCode/<version> (Android; build <build>)". A version that is not three numbers is
     * left out rather than sent wrong, and so is a build that is not digits and dots.
     */
    fun make(versionName: String?, versionCode: String?): String {
        val version = versionName?.trim().orEmpty()
        val build = versionCode?.trim().orEmpty()
        val product = if (VERSION.matches(version)) "SpecWithCode/$version" else "SpecWithCode"
        val isBuild = build.isNotEmpty() && build.all { it in '0'..'9' || it == '.' }
        return if (isBuild) "$product (Android; build $build)" else "$product (Android)"
    }

    /** Adds [current] to a request that names no User-Agent of its own. */
    val interceptor: Interceptor = Interceptor { chain ->
        val request = chain.request()
        if (request.header(HEADER) != null) chain.proceed(request)
        else chain.proceed(request.newBuilder().header(HEADER, current).build())
    }
}
