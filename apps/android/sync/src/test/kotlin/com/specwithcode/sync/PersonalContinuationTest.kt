package com.specwithcode.sync

import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Continuing a linked Persi's conversation on another machine, as the iPhone's PhoneHandoffTests pin it. */
class PersonalContinuationTest {
    private fun TestScope.make(scenario: FixtureScenario = FixtureScenario.OnePercy): Pair<AppModel, FixtureEngine> {
        val engine = FixtureEngine(scenario, scope = this)
        engine.latencyMs = 0
        engine.streamDelayMs = 0
        return AppModel(engine) to engine
    }

    @Test fun aMainChatAndATopicContinueOnTheOtherSeatAndKeepTheirSource() = runTest {
        val (model, _) = make()
        val main = assertNotNull(model.aide).ref
        val laptop = FixtureOnePercy.laptop
        val topic = ThreadRef(FixtureOnePercy.LAPTOP, "t-flights")
        for ((target, destination) in listOf(ChatTarget.Aide(main) to laptop, ChatTarget.Thread(topic) to main)) {
            val count = model.threads(main).size
            assertEquals(listOf(destination), PersonalContinuation.destinations(model.value, target).map { it.ref })
            val preview = model.previewPersonalConversation(target, destination)
            assertEquals(count, model.threads(main).size)
            val receipt = model.continuePersonalConversation(target, destination, preview)
            assertFalse(receipt.reused)
            assertEquals(destination.environmentId, receipt.environmentId)
            assertEquals(destination, model.thread(receipt.ref)?.projectRef)
            assertEquals(count + 1, model.threads(main).size)
            assertEquals(main, model.aide?.ref)
        }
    }

    @Test fun aReplayOpensTheTopicItAlreadyMade() = runTest {
        val (model, engine) = make()
        val target = ChatTarget.Aide(assertNotNull(model.aide).ref)
        val peer = PersonalContinuation.destinations(model.value, target).first().ref
        val route = PersonalContinuation.route(model.value, target, peer, engine.shownThread(target))
        val preview = model.previewPersonalConversation(target, peer)
        val id = engine.personalContinuationRequests.begin(preview.plan)
        val first = engine.sendPersonalContinuation(route, preview, id)
        val count = model.threads(peer).size
        val replay = model.continuePersonalConversation(target, peer, preview)
        assertTrue(!first.reused && replay.reused && replay.ref == first.ref)
        assertEquals(count, model.threads(peer).size)
    }

    @Test fun onlyAnOnlineLinkedSeatCanTakeTheConversation() = runTest {
        val (model, _) = make(FixtureScenario.OnePercyAway)
        val target = ChatTarget.Aide(assertNotNull(model.aide).ref)
        val peers = PersonalContinuation.destinations(model.value, target)
        assertEquals(1, peers.size)
        assertFalse(peers[0].machineOnline)
        assertFailsWith<SyncError> { model.previewPersonalConversation(target, peers[0].ref) }
        // The assistant that never joined is not a seat of this Persi.
        assertFailsWith<SyncError> { model.previewPersonalConversation(target, FixtureOnePercy.desktop) }
    }

    @Test fun aRetryUsesTheSameRequestAcrossRestarts() {
        val preferences = MemoryPhonePreferences()
        val plan = PersonalContinuationPlan("env-1", "per/si", "thr_1", "env-2", "per/si", "percy-link", "a".repeat(64))
        val request = PersonalContinuationRequests(preferences).begin(plan)
        val reopened = PersonalContinuationRequests(preferences)
        assertEquals(request, reopened.begin(plan))
        reopened.finish(plan, request)
        assertNotEquals(request, reopened.begin(plan))
        // Generated with the server's JSON.stringify and SHA-256, slashes included.
        assertEquals(
            "persi-eed0e68adbdd5354854948dc82bb6e071db1fa6c01840bd3cf258f629867990a",
            plan.expectedThread("12345678-1234-4234-8234-123456789abc").threadId,
        )
    }

    private fun draft(text: String, photos: List<OutgoingImage> = emptyList(), preparing: Boolean = false) = PersonalConversationDraft(text, photos, preparing)

    @Test fun aDraftKeepsItsPhotosAndNeverReplacesEdits() {
        val image = OutgoingImage("original", "photo.jpg", byteArrayOf(1, 2), byteArrayOf(1))
        val saved = draft(" Unsent\n", listOf(image))
        val empty = draft("")
        val edited = draft("Later")
        val copy = saved.copyIfUnchanged(saved, empty)
        assertEquals(saved.text, copy.text)
        assertTrue(copy.photos.first().data.contentEquals(image.data))
        assertNotEquals(image.id, copy.photos.first().id)
        assertFailsWith<SyncError> { saved.copyIfUnchanged(edited, empty) }
        assertFailsWith<SyncError> { saved.copyIfUnchanged(saved, edited) }
        assertFailsWith<SyncError> { draft("", preparing = true) }
        for (path in listOf("file:///local", "~/Documents/plan", "/Users/owner/budget", "C:\\Data\\file")) {
            assertFailsWith<SyncError>(path) { draft("See $path") }
        }
        draft("https://example.org/Users/me")
    }

    @Test fun aDraftRefusesLocalLinksAndHiddenReferences() {
        val references = listOf(
            "![Trip](/var/tmp/itinerary.png)", "[route](<report/our trip.pdf>)",
            "![photo](booking.jpg)", "[map](..\\files\\route)", "[link](notes)",
            "![picture][tag]\n\n[tag]:\n  <trip.jpg>", "[map](%2e%2e%2Ftrip.jpg)",
            "See /etc/hosts", "Open /opt/reports/route", "See trip/photos/hotel.jpg",
            """`\tmp\itinerary.png#map`""", """`\etc\hosts`""", """`\README`""",
            """See \tmp\itinerary.png#map""", """\etc\hosts""", """`\tmp/itinerary.png#map`""",
            """`photos\map.png#view`""", """`reports\README`""", """`reports\plan:12:5`""",
            """`photos\private\`""", """`reports\Makefile#diff`""", "`/Dockerfile`", "`/tmp:12`",
            """[map](photos\plan.png)""", """[map](..\images\plan)""", """`..\private\notes`""",
            "`%5Cetc%5Chosts`", "`%255Ctmp%255Citinerary.png%23map`",
            "`&#x5C;etc&#92;hosts`", "`&bsol;tmp&bsol;itinerary.png#map`",
            "`reports%5Cplan.png%23view`", "`/etc/hosts`", "`/tmp/itinerary.png#map`",
            """[`\etc\hosts`](https://example.org/media/Travel%20photos/file.jpg)""",
            """https://example.org/media/Travel%20photos/file.jpg and `\etc\hosts`""",
            "~~/tmp/itinerary.png~~", "**/var/tmp/map.png**", "`report.pdf`",
            "```text\ntravel.png\n```", "See \\/var\\/tmp\\/trip.png",
            "50% done, see %252Fvar%252Ftmp%252Fphoto.png", "Open &#47;tmp&#x2f;day.png",
            "fi&#108;e&colon;photo", "fi\u200ble:///private/report", "`&sol;var&sol;tmp&sol;day.jpg`",
            "%5Bphoto%5D%28trip.png%29", "[map](https%3A%2F%2Fexample.org%2Froute.png)",
            "![image](http://localhost:8312/api/assets/12)", "[ref](http://%31%32%37.0.0.1/files)",
            "studio-context://v1/image/other", "<img src='trip.jpg'>", "attachment:old-photo",
        )
        for (reference in references) assertFailsWith<SyncError>(reference) { draft(reference) }
    }

    @Test fun aDraftKeepsRemoteLinksAndOrdinaryText() {
        val image = OutgoingImage("pasted", "trip.jpg", byteArrayOf(1, 2), byteArrayOf(1))
        val empty = draft("")
        for (text in listOf(
            "How about 12/14/2026? A/B and 24/7, or use `/compact`.",
            """Math `\alpha` and a newline `\n` are not paths.""",
            "![map](https://example.org/our%20hotel/day2.png) and https://example.org/Users/me",
            "[map](https://example.org/route?next=%2Fvar%2Ftmp%2Fphoto.png)",
            "https://example.org/media/Travel%20photos/file.jpg",
            "[photo](https://example.org/media/Travel%20photos/file.jpg)",
            "`https://example.org/media/Travel%20photos/file.jpg`",
            "[photo](https://example.org?path=Travel%20photos/file.jpg)",
            "`https://example.org#Travel%20photos/file.jpg`",
            "`https://example.org/?next=%5Cetc%5Chosts`",
            "![map](//cdn.example.org/images/image.png)", "See persi.dev/photos/route.png",
            "[Email](mailto:test@example.org) or [call](tel:123456789) or [above](#start)",
            "Pasted photo and 100% ordinary text", "",
        )) {
            val saved = draft(text, listOf(image))
            assertEquals(text, saved.copyIfUnchanged(saved, empty).text, text)
        }
    }
}
