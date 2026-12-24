package com.specwithcode.transport

import kotlinx.coroutines.runBlocking
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The phone names its app version on every request to a machine and the relay (1447 AC-05). */
class PhoneUserAgentTest {
    private val server = MockWebServer()

    /** The server's own pattern, from apps/server/src/fleet/connectDeviceNames.ts. */
    private val serverPattern = Regex("""(?:SpecWithCode|SpecWeaveStudio(?:\(Alpha\))?)/(\d+\.\d+\.\d+)""")

    private fun serverVersion(agent: String?): String? = agent?.let { serverPattern.find(it)?.groupValues?.get(1) }

    @Before
    fun setUp() = server.start()

    @After
    fun tearDown() = server.shutdown()

    @Test
    fun namesTheVersionAndBuildTheServerReads() {
        val agent = PhoneUserAgent.make("0.1.9", "47")
        assertEquals("SpecWithCode/0.1.9 (Android; build 47)", agent)
        assertEquals("0.1.9", serverVersion(agent))
    }

    @Test
    fun leavesOutAVersionItCannotVouchFor() {
        assertEquals("SpecWithCode (Android)", PhoneUserAgent.make(null, null))
        assertEquals("SpecWithCode (Android; build 47)", PhoneUserAgent.make("0.1", "47"))
        assertEquals("SpecWithCode/0.1.9 (Android)", PhoneUserAgent.make("0.1.9", "47; evil"))
        assertNull(serverVersion(PhoneUserAgent.make("0.1", null)))
    }

    @Test
    fun everyMachineRequestAndHandshakeCarriesIt() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(404))
        OkHttpTransport().send(Request.Builder().url(server.url("/x")).build(), 5_000)
        assertEquals(PhoneUserAgent.current, server.takeRequest(5, TimeUnit.SECONDS)!!.getHeader("User-Agent"))
        // A request that names its own keeps it.
        server.enqueue(MockResponse().setResponseCode(404))
        OkHttpTransport().send(Request.Builder().url(server.url("/y")).header("User-Agent", "Other/1").build(), 5_000)
        assertEquals("Other/1", server.takeRequest(5, TimeUnit.SECONDS)!!.getHeader("User-Agent"))
        val peer = ServerSocket()
        server.enqueue(peer.upgrade())
        val url = server.url("/ws").toString().replaceFirst("http", "ws")
        OkHttpWebSocketConnector().connect(url).close()
        assertEquals(PhoneUserAgent.current, server.takeRequest(5, TimeUnit.SECONDS)!!.getHeader("User-Agent"))
    }
}
