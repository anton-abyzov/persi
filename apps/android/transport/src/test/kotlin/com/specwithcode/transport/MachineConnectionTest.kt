package com.specwithcode.transport

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.time.Instant
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertSame
import kotlin.test.assertTrue

class RetryPolicyTest {
    private val policy = RetryPolicy()

    // The iPhone's ladder (MachineConnectionTests.backoffDelaysStayInRange and
    // prolongedOutagesProbeAtMostEveryFourToFiveMinutes, same vectors). This replaces the old
    // supervisor ladder (1 s base, upper-half jitter), which the iPhone does not use. The
    // iPhone's `afterFailures: n` is `failureCount = n - 1` here.
    @Test
    fun backoffDelaysStayInRange() {
        val backoff = RetryPolicy(maxDelayMillis = 30_000)
        assertEquals(500, backoff.delayMillis(0, 0.5))
        assertEquals(500, backoff.delayMillis(0, 0.0))
        assertEquals(1_000, backoff.delayMillis(1, 0.5))
        assertEquals(2_000, backoff.delayMillis(2, 0.5))
        assertEquals(30_000, backoff.delayMillis(19, 0.99))
        assertEquals(24_000, backoff.delayMillis(19, 0.0))
        val jittered = backoff.delayMillis(3, 0.9)
        assertTrue(jittered > 4_000 && jittered <= 4_800, "$jittered")
    }

    @Test
    fun prolongedOutagesProbeAtMostEveryFourToFiveMinutes() {
        assertEquals(500, policy.delayMillis(0, 0.5))
        assertEquals(240_000, policy.delayMillis(19, 0.0))
        assertEquals(300_000, policy.delayMillis(19, 1.0))
        assertEquals(300_000, policy.delayMillis(1_000, 1.0))
        assertEquals(10_000, policy.resetAfterMillis)
        assertEquals(4_000, MachineConnection.Configuration().approvalRetryMillis)
    }

    @Test
    fun retryAfterIsTheFloor() {
        assertEquals(42_000, policy.delayMillis(0, 0.5, retryAfterMillis = 42_000))
        assertEquals(500, policy.delayMillis(0, 0.5, retryAfterMillis = 100))
    }
}

class MachineConnectionTest {
    private val server = MockWebServer()
    private val peers = CopyOnWriteArrayList<ServerSocket>()
    private val requests = CopyOnWriteArrayList<String>()
    private val sleeps = CopyOnWriteArrayList<Long>()
    private val clock = AtomicReference(Instant.parse("2026-11-05T10:00:00Z"))

    @Volatile var descriptor: () -> MockResponse = { json(descriptorJson()) }
    @Volatile var ticket: () -> MockResponse = { json("""{"ticket":"tk.sig","expiresAt":"2026-11-05T10:05:00.000Z"}""") }
    @Volatile var session: () -> MockResponse = { json("""{"authenticated":true,"scopes":[]}""") }
    @Volatile var upgrade: () -> MockResponse = { ServerSocket().also { peers += it }.upgrade() }

    private lateinit var base: String

    @Before
    fun setUp() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += "${request.method} ${request.path}"
                return when (request.requestUrl?.encodedPath) {
                    "/.well-known/studio/environment" -> descriptor()
                    "/api/auth/websocket-ticket" -> ticket()
                    "/api/auth/session" -> session()
                    "/ws" -> upgrade()
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        base = server.url("/").toString()
    }

    @After
    fun tearDown() = server.shutdown()

    private fun record(): MachineRecord = MachineRecord("env-1", "M4", listOf(MachineRoute(base, base.replaceFirst("http", "ws"))))

    private fun store(expiresAt: Instant = clock.get().plusSeconds(86_400)) = InMemoryCredentialStore().apply {
        save(MachineCredential("tok-1", expiresAt, listOf("orchestration:read")), "env-1", base.trimEnd('/'))
    }

    private fun connection(credentials: CredentialStore = store()) = MachineConnection(
        record(),
        credentials,
        http = MachineHttp(now = { clock.get() }),
        configuration = MachineConnection.Configuration(
            socket = RpcSocket.Configuration(pingIntervalMillis = 60_000),
            sleep = { sleeps += it; kotlinx.coroutines.delay(20) },
            random = { 0.5 },
            now = { clock.get() },
        ),
    )

    private suspend fun MachineConnection.await(state: MachineConnection.State): MachineConnection.Status =
        withTimeout(10_000) { status.first { it.state == state } }

    @Test
    fun connectsWithATicketAndTheClientParameters() = runBlocking {
        val connection = connection()
        connection.setActive(true)
        val status = connection.await(MachineConnection.State.CONNECTED)
        assertEquals("env-1", status.descriptor?.environmentId)
        assertEquals(1, status.tokenDaysLeft)
        val socketRequest = requests.first { it.startsWith("GET /ws") }
        assertEquals(
            "GET /ws?wsTicket=tk.sig&orchestrationProtocol=2&clientSurface=mobile&clientOs=Android&clientDeviceType=phone&connectionMethod=direct",
            socketRequest,
        )
        assertTrue(connection.socket.value != null)
        connection.close()
    }

    @Test
    fun pairingDaysSkipConnectTokensAndRoundUp() {
        val credentials = InMemoryCredentialStore().apply {
            save(MachineCredential("connect", clock.get().plusSeconds(600), listOf("orchestration:read")), "env-1", ConnectAuthorizer.ISSUER)
        }
        assertEquals(null, connection(credentials).tokenDaysLeft())
        // Hours left is a day left, not an expired pairing.
        assertEquals(1, connection(store(clock.get().plusSeconds(20 * 3_600))).tokenDaysLeft())
        assertEquals(0, MachineCredential("t", clock.get().minusSeconds(1), emptyList()).daysLeft(clock.get()))
    }

    @Test
    fun socketUrlEncodesTheTicket() {
        assertEquals(
            "wss://m4.example.com/ws?wsTicket=a%2Bb%2Fc.d&orchestrationProtocol=2&clientOs=Android",
            MachineConnection.socketUrl("wss://m4.example.com/", "a+b/c.d", listOf("clientOs" to "Android")),
        )
        // Connect endpoints already carry the `/ws` path: it is replaced, never doubled.
        assertEquals(
            "wss://prod-1.spec-weave.com/ws?wsTicket=t&orchestrationProtocol=2",
            MachineConnection.socketUrl("wss://prod-1.spec-weave.com/ws", "t", emptyList()),
        )
        assertEquals(
            "ws://192.168.1.5:8319/ws?wsTicket=t&orchestrationProtocol=2",
            MachineConnection.socketUrl("ws://192.168.1.5:8319", "t", emptyList()),
        )
        assertEquals(
            "wss://host.example.com/studio/ws?wsTicket=t&orchestrationProtocol=2",
            MachineConnection.socketUrl("wss://host.example.com/studio/?x=1", "t", emptyList()),
        )
        assertEquals("The computer refused the live connection (HTTP 502).", TransportException.UpgradeFailed(502).message)
        assertEquals(
            listOf("clientSurface" to "mobile", "connectionMethod" to "relay"),
            MachineConnection.relayParameters(listOf("clientSurface" to "mobile", "connectionMethod" to "direct")),
        )
    }

    @Test
    fun aRejectedTicketNeedsRepairAndStopsRetrying() = runBlocking {
        ticket = { json("""{"code":"auth_invalid","reason":"invalid_credential"}""", 401) }
        val connection = connection()
        connection.setActive(true)
        val status = connection.await(MachineConnection.State.NEEDS_REPAIR)
        assertIs<TransportException.NeedsRepair>(status.lastError)
        kotlinx.coroutines.delay(200)
        assertEquals(1, requests.count { it.contains("websocket-ticket") })
        assertTrue(sleeps.isEmpty())
        connection.close()
    }

    @Test
    fun aMissingOrExpiredTokenNeedsRepair() = runBlocking {
        val none = connection(InMemoryCredentialStore())
        none.setActive(true)
        none.await(MachineConnection.State.NEEDS_REPAIR)
        none.close()
        val expired = connection(store(expiresAt = clock.get().minusSeconds(1)))
        expired.setActive(true)
        expired.await(MachineConnection.State.NEEDS_REPAIR)
        assertTrue(requests.isEmpty())
        expired.close()
    }

    @Test
    fun anIncompatibleServerIsUnsupported() = runBlocking {
        descriptor = { json(descriptorJson(protocol = 3)) }
        val connection = connection()
        connection.setActive(true)
        assertIs<TransportException.AppTooOld>(connection.await(MachineConnection.State.UNSUPPORTED).lastError)
        connection.close()
    }

    @Test
    fun rateLimitedTicketsWaitAtLeastRetryAfter() = runBlocking {
        ticket = { json("""{"code":"rate_limited","retryAfterSeconds":42}""", 429) }
        val connection = connection()
        connection.setActive(true)
        withTimeout(10_000) { while (sleeps.isEmpty()) kotlinx.coroutines.delay(10) }
        assertEquals(42_000, sleeps.first())
        val status = connection.status.value
        assertTrue(status.state == MachineConnection.State.OFFLINE || status.state == MachineConnection.State.CONNECTING)
        connection.close()
    }

    @Test
    fun onlineHintEndsBackoffButKeepsALiveSocket() = runBlocking {
        val waiting = CompletableDeferred<Unit>()
        val connection = MachineConnection(
            record(), store(), http = MachineHttp(now = { clock.get() }),
            configuration = MachineConnection.Configuration(
                sleep = { waiting.complete(Unit); awaitCancellation() },
                now = { clock.get() },
            ),
        )
        try {
            descriptor = { MockResponse().setResponseCode(503) }
            connection.setActive(true)
            withTimeout(10_000) { waiting.await() }
            descriptor = { json(descriptorJson()) }
            connection.machineIsOnline()
            connection.await(MachineConnection.State.CONNECTED)
            val socket = connection.socket.value
            connection.machineIsOnline()
            assertSame(socket, connection.socket.value)
        } finally {
            connection.close()
        }
    }

    @Test
    fun unreachableMachinesBackOffAlongTheLadder() = runBlocking {
        descriptor = { MockResponse().setResponseCode(503) }
        val connection = connection()
        connection.setActive(true)
        withTimeout(10_000) { while (sleeps.size < 3) kotlinx.coroutines.delay(10) }
        connection.close()
        // random = 0.5: 0.5 s, 1 s, 2 s, as on the iPhone.
        assertEquals(listOf(500L, 1_000L, 2_000L), sleeps.take(3))
    }

    @Test
    fun aRefusedUpgradeWithAValidSessionRetries() = runBlocking {
        upgrade = { MockResponse().setResponseCode(503) }
        val connection = connection()
        connection.setActive(true)
        withTimeout(10_000) { while (sleeps.isEmpty()) kotlinx.coroutines.delay(10) }
        assertIs<TransportException.UpgradeFailed>(connection.status.value.lastError)
        assertTrue(requests.any { it == "GET /api/auth/session" })
        connection.close()
    }

    @Test
    fun aRefusedUpgradeWithARevokedSessionNeedsRepair() = runBlocking {
        upgrade = { MockResponse().setResponseCode(401) }
        session = { json("""{"authenticated":false}""") }
        var tickets = 0
        ticket = {
            tickets++
            if (tickets == 1) json("""{"ticket":"t"}""") else json("""{"code":"auth_invalid","reason":"invalid_credential"}""", 401)
        }
        val connection = connection()
        connection.setActive(true)
        connection.await(MachineConnection.State.NEEDS_REPAIR)
        connection.close()
    }

    @Test
    fun aShortLivedConnectionBacksOffAndAStableOneDoesNot() = runBlocking {
        val connection = connection()
        connection.setActive(true)
        connection.await(MachineConnection.State.CONNECTED)
        // Dropped at once: counts as a failure.
        peers.last().awaitOpen().socket.close(1000, null)
        withTimeout(10_000) { while (sleeps.isEmpty()) kotlinx.coroutines.delay(10) }
        assertEquals(500L, sleeps.single())
        withTimeout(10_000) { while (peers.size < 2) kotlinx.coroutines.delay(10) }
        connection.await(MachineConnection.State.CONNECTED)
        // Lasted 11 s (the iPhone's stable connection is 10 s): the ladder resets and it reconnects without waiting.
        clock.set(clock.get().plusSeconds(11))
        peers.last().awaitOpen().socket.close(1000, null)
        withTimeout(10_000) { while (peers.size < 3) kotlinx.coroutines.delay(10) }
        connection.await(MachineConnection.State.CONNECTED)
        assertEquals(1, sleeps.size)
        // The cached ticket was reused while it had time left.
        assertEquals(1, requests.count { it.contains("websocket-ticket") })
        connection.close()
    }

    @Test
    fun backgroundClosesAndForegroundReconnects() = runBlocking {
        val connection = connection()
        connection.setActive(true)
        connection.await(MachineConnection.State.CONNECTED)
        connection.setActive(false)
        assertEquals(MachineConnection.State.OFFLINE, connection.status.value.state)
        assertEquals(null, connection.socket.value)
        connection.setActive(true)
        connection.await(MachineConnection.State.CONNECTED)
        assertEquals(2, peers.size)
        connection.close()
    }

    @Test
    fun aRouteWithoutItsOwnTokenIsNeverContacted() = runBlocking {
        val credentials = InMemoryCredentialStore().apply {
            save(MachineCredential("other", clock.get().plusSeconds(86_400)), "env-1", "http://192.168.1.99:8319")
        }
        val connection = connection(credentials)
        connection.setActive(true)
        connection.await(MachineConnection.State.NEEDS_REPAIR)
        assertTrue(requests.isEmpty())
        connection.close()
    }

    @Test
    fun unreadableStorageIsTransient() = runBlocking {
        val connection = connection(FailingCredentialStore())
        connection.setActive(true)
        withTimeout(10_000) { while (sleeps.isEmpty()) kotlinx.coroutines.delay(10) }
        assertIs<TransportException.Unreachable>(connection.status.value.lastError)
        connection.close()
    }
}
