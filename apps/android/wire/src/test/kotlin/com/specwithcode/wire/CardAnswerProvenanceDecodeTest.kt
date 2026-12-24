package com.specwithcode.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A machine records who answered a card as `answeredBy` on the `runtime-request.updated`
 * payload and on the card's turn item. This build does not read it, so these decoders must keep
 * accepting payloads that carry it, including shapes a later version adds.
 */
class CardAnswerProvenanceDecodeTest {
    @Serializable
    data class File(val events: List<ThreadStreamItem>, val turnItems: List<TurnItem>)

    private val fixture = "cardAnswerProvenance.json"

    @Test fun fixtureCarriesTheField() {
        val raw = Fixture.json(fixture)
        val payloads = assertNotNull(raw["events"].arrayValue).mapNotNull { it["event"]["payload"] }
        assertEquals(8, payloads.size)
        assertTrue(payloads.all { it["answeredBy"] != null || it["questionAnswer"]["answeredBy"] != null })
        val items = assertNotNull(raw["turnItems"].arrayValue)
        assertEquals(listOf(true, true, false), items.map { it["answeredBy"] != null || it["questionAnswer"]["answeredBy"] != null })
    }

    @Test fun runtimeRequestUpdatedDecodesWithAnsweredBy() {
        val file = Fixture.decode<File>(fixture)
        assertEquals(9, file.events.size)
        assertEquals(ThreadStreamItem.Synchronized, file.events.last())
        assertEquals((300..307).toList(), file.events.mapNotNull { it.sequence })

        val requests = file.events.filterIsInstance<ThreadStreamItem.Event>()
            .filter { it.event.type == "runtime-request.updated" }
            .associate { item ->
                val request = assertIs<DomainEvent.Payload.RuntimeRequestPayload>(item.event.payload, "${item.event.id} is not typed").request
                request.id to request
            }
        assertEquals(setOf("req_cmd", "req_ask", "req_auto", "req_future"), requests.keys)

        val person = assertNotNull(requests["req_cmd"])
        assertEquals(RuntimeRequestKind.Command, person.kind)
        assertEquals(RuntimeRequestStatus.Resolved, person.status)
        assertEquals(ProviderApprovalDecision.Accept, person.decision)
        assertEquals(ResponseCapability.Live("ps_1"), person.responseCapability)
        assertFalse(person.isPending)

        val code = assertNotNull(requests["req_ask"])
        assertEquals("Postgres", code.answers?.get("q1").stringValue)
        assertEquals(RuntimeRequestStatus.Resolved, code.status)

        val system = assertNotNull(requests["req_auto"])
        assertEquals(ProviderApprovalDecision.Accept, system.decision)
        assertEquals(WireDates.parse("2026-11-20T06:14:41.000Z"), system.resolvedAt)

        // A presence, route and member this build has never seen must not fail the event.
        val future = assertNotNull(requests["req_future"])
        assertEquals("cancelled", future.status.rawValue)
        assertEquals(ProviderApprovalDecision.Decline, future.decision)
        assertEquals(ResponseCapability.NotResumable("Session ended"), future.responseCapability)
    }

    @Test fun turnItemUpdatedDecodesWithAnsweredBy() {
        val items = Fixture.decode<File>(fixture).events.filterIsInstance<ThreadStreamItem.Event>()
            .filter { it.event.type == "turn-item.updated" }
            .associate { item ->
                val turnItem = assertIs<DomainEvent.Payload.TurnItemPayload>(item.event.payload, "${item.event.id} is not typed").item
                turnItem.id to turnItem
            }

        val approvalItem = assertNotNull(items["ti_prov_approval"])
        assertFalse(approvalItem.isUnknown)
        val approval = assertIs<TurnItem.Content.ApprovalRequestContent>(approvalItem.content).value
        assertEquals("req_auto", approval.requestId)
        assertEquals("file_change", approval.requestKind.rawValue)
        assertEquals("Write src/auth.ts?", approval.prompt)
        assertEquals(TurnItemStatus.Completed, approvalItem.status)

        val question = assertIs<TurnItem.Content.UserInputRequestContent>(assertNotNull(items["ti_prov_question"]).content).value
        assertEquals("req_ask", question.requestId)
        assertTrue(question.isAnswered)
        // The recorded answer is kept raw, so its answeredBy survives for a later reader.
        assertEquals("Postgres", question.questionAnswer["answers"]["q1"].stringValue)
        assertEquals("code", question.questionAnswer["answeredBy"]["presence"].stringValue)
        assertEquals("thr_coord", question.questionAnswer["answeredBy"]["threadId"].stringValue)

        val secretItem = assertNotNull(items["ti_prov_secret"])
        assertFalse(secretItem.isUnknown)
        val secret = assertIs<TurnItem.Content.SecretRequestContent>(secretItem.content).value
        assertEquals("GitHub token", secret.label)
        assertEquals("saved", secret.secretStatus.rawValue)

        val accessItem = assertNotNull(items["ti_prov_access"])
        assertFalse(accessItem.isUnknown)
        val access = assertIs<TurnItem.Content.AccessRequestContent>(accessItem.content).value
        assertEquals("allowed", access.accessStatus.rawValue)
        assertEquals(AccessRequestScope.Thread, access.accessScope)
        assertEquals(listOf("app:notes"), access.subjects.map { it.key })
    }

    @Test fun projectionTurnItemsDecodeWithAndWithoutAnsweredBy() {
        val raw = assertNotNull(Fixture.json(fixture)["turnItems"].arrayValue)
        val items = Fixture.decode<File>(fixture).turnItems
        assertEquals(listOf("ti_prov_own_app", "ti_prov_phone", "ti_prov_before"), items.map { it.id })
        assertTrue(items.none { it.isUnknown })

        val ownApp = assertIs<TurnItem.Content.ApprovalRequestContent>(items[0].content).value
        assertEquals(listOf(ProviderApprovalDecision.Accept, ProviderApprovalDecision.Decline), ownApp.options?.map { it.decision })

        val phone = assertIs<TurnItem.Content.UserInputRequestContent>(items[1].content).value
        assertTrue(phone.isAnswered)
        assertEquals("phone", phone.questionAnswer["answeredBy"]["route"].stringValue)

        // A card from before answeredBy carries none and decodes the same way.
        val before = assertIs<TurnItem.Content.ApprovalRequestContent>(items[2].content).value
        assertEquals("req_before", before.requestId)
        assertNull(before.options)

        // Re-encoding keeps every member this build models; only answeredBy on the approval
        // item is dropped, since nothing here reads it.
        items.zip(raw).forEach { (item, json) ->
            var expected = stripNulls(json) as JsonObject
            if (item.content is TurnItem.Content.ApprovalRequestContent) expected = JsonObject(expected - "answeredBy")
            assertEquals(expected, stripNulls(encodeToJSON(item)), "Round trip of ${item.id}")
        }
    }
}
