import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextHandoffId,
  EventId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { projectDomainEventForWire } from "../orchestration-v2/WireProjection.ts";
import {
  inflateHandoffPayloadSql,
  PAYLOAD_PARTS_MIGRATION,
  PAYLOAD_PARTS_TABLE_SQL,
  splitHandoffPayload,
} from "./contextHandoffPayloadParts.ts";
import { migrationManifest } from "./Migrations.ts";
import migrate083 from "./Migrations/083_ContextHandoffPayloadParts.ts";
import * as Store from "./OrchestrationEventStore.ts";
import * as Sqlite from "./Sqlite.ts";

const now = DateTime.makeUnsafe("2026-12-29T12:00:00Z");
const encodeEvent = Schema.encodeSync(OrchestrationV2DomainEventJson);
const decodeEvent = Schema.decodeUnknownSync(OrchestrationV2DomainEventJson);
let serial = 0;

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => TurnItemId.make(`${prefix}:item:${index}`));

type HandoffOverrides = Partial<OrchestrationV2ContextHandoff> & {
  readonly historyIds?: ReadonlyArray<TurnItemId> | null;
  readonly deliveryIds?: ReadonlyArray<TurnItemId> | null;
  readonly deliveryStatus?: "pending" | "injected" | "inline";
};

function handoffEvent(
  thread: string,
  overrides: HandoffOverrides = {},
): OrchestrationV2DomainEvent {
  const threadId = ThreadId.make(thread);
  const { historyIds, deliveryIds, deliveryStatus, ...fields } = overrides;
  const payload: OrchestrationV2ContextHandoff = {
    id: ContextHandoffId.make(`handoff:${thread}`),
    threadId,
    targetRunId: RunId.make(`run:${thread}`),
    fromProviderThreadIds: [ProviderThreadId.make("provider-thread:a")],
    toProviderThreadId: ProviderThreadId.make("provider-thread:b"),
    coveredRunOrdinals: { from: 1, to: 4 },
    strategy: "full_thread_summary",
    status: "ready",
    summaryMessageId: null,
    // Escapes, astral and line-separator characters must survive the round trip byte for byte.
    summaryText:
      'Summary with "quotes", \\ back\u0001slash, \u2028 line, emoji \ud83e\uddea, lone \ud800.',
    history: {
      messages: [],
      coverage: "previous",
      omittedItems: historyIds?.length ?? 0,
      ...(historyIds === null ? {} : { omittedItemIds: historyIds ?? ids(thread, 5000) }),
    },
    delivery: {
      nativeThreadId: "native:1",
      status: deliveryStatus ?? "pending",
      itemIds: [TurnItemId.make("delivered:1")],
      ...(deliveryIds === null ? {} : { omittedItemIds: deliveryIds ?? ids(`${thread}:d`, 4000) }),
    },
    createdByProviderInstanceId: null,
    createdAt: now,
    updatedAt: now,
    ...fields,
  };
  // An override of undefined means the key is absent, as in older handoffs.
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete (payload as Record<string, unknown>)[key];
  }
  return {
    id: EventId.make(`handoff-event:${++serial}`),
    type: "context-handoff.updated",
    threadId,
    runId: payload.targetRunId,
    occurredAt: now,
    payload,
  };
}

const fullJson = (event: OrchestrationV2DomainEvent) => JSON.stringify(encodeEvent(event).payload);

const rawRows = (thread: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly sequence: number; readonly payload_json: string }>`
      SELECT sequence, payload_json FROM orchestration_events
      WHERE stream_id = ${thread} ORDER BY sequence`;
  });

/** Payload text as every event store reader computes it, from the shared inflation SQL. */
const inflatedRows = (thread: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const inflate = inflateHandoffPayloadSql({
      payload: "payload_json",
      eventType: "event_type",
      partsTable: "context_handoff_payload_parts",
    });
    return (yield* sql<{ readonly payload: string }>`
      SELECT ${sql.literal(inflate)} AS payload FROM orchestration_events
      WHERE stream_id = ${thread} ORDER BY sequence`).map((row) => row.payload);
  });

const partCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM context_handoff_payload_parts`;
  return rows[0]?.count ?? 0;
});

const storeLayer = Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

it.layer(storeLayer)("context handoff payload storage", (it) => {
  it.effect("stores each distinct id list once and reads every event back unchanged", () =>
    Effect.gen(function* () {
      const store = yield* Store.OrchestrationEventStore;
      const thread = "handoff-once";
      const first = handoffEvent(thread);
      const events = [
        first,
        handoffEvent(thread, { deliveryStatus: "injected" }),
        handoffEvent(thread, {
          deliveryStatus: "inline",
          updatedAt: DateTime.add(now, { minutes: 1 }),
        }),
      ];
      const commandId = CommandId.make("handoff-once-command");
      for (const event of events) yield* store.appendAgentEvents({ commandId, events: [event] });

      assert.equal(yield* partCount, 2);
      const raw = yield* rawRows(thread);
      assert.equal(raw.length, 3);
      for (const [index, row] of raw.entries()) {
        const full = fullJson(events[index]!);
        assert.isAbove(full.length, 100_000);
        assert.isBelow(row.payload_json.length, 2_000);
        assert.include(row.payload_json, '"omittedItemIds":[]');
        assert.match(
          row.payload_json,
          /,"_storedParts":\{"v":1,"history":"[0-9a-f]{64}","delivery":"[0-9a-f]{64}"\}\}$/,
        );
        // Equal to the stored form the module computes on its own.
        assert.equal(
          row.payload_json,
          splitHandoffPayload(encodeEvent(events[index]!).payload)?.storedJson,
        );
      }
      // Byte-identical payload text, not only deep-equal events.
      assert.deepEqual(yield* inflatedRows(thread), events.map(fullJson));

      const lastSequence = raw.at(-1)!.sequence;
      const reads = {
        thread: yield* store
          .readAgentEvents({ threadId: ThreadId.make(thread) })
          .pipe(Stream.runCollect),
        command: yield* store.readAgentEvents({ commandId }).pipe(Stream.runCollect),
        type: yield* store
          .readAgentEvents({
            eventType: "context-handoff.updated",
            threadId: ThreadId.make(thread),
          })
          .pipe(Stream.runCollect),
        application: yield* store
          .readApplicationEvents({ afterSequence: 0, throughSequence: lastSequence })
          .pipe(Stream.runCollect),
      };
      for (const [name, read] of Object.entries(reads)) {
        assert.deepEqual(
          read.filter((row) => "event" in row).map((row) => ("event" in row ? row.event : row)),
          events,
          name,
        );
      }
      // Replay budgets keep counting the payload a reader receives, not the stored bytes.
      const fullBytes = events.reduce((sum, event) => sum + Buffer.byteLength(fullJson(event)), 0);
      const threadStats = yield* store.getAgentReplayStats({
        threadId: ThreadId.make(thread),
        afterSequence: 0,
        throughSequence: lastSequence,
        maxEvents: 100,
      });
      assert.equal(threadStats.rawPayloadBytes, fullBytes);
      const stats = yield* store.getReplayStats({
        afterSequence: 0,
        throughSequence: lastSequence,
      });
      assert.equal(stats.rawPayloadBytes, fullBytes);
    }),
  );

  it.effect(
    "shares one part between equal lists and stores small, empty and absent lists inline",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM context_handoff_payload_parts`;
        const shared = ids("shared", 3000);
        const same = handoffEvent("handoff-shared", { historyIds: shared, deliveryIds: shared });
        yield* store.appendAgentEvents({ events: [same] });
        assert.equal(yield* partCount, 1);
        assert.deepEqual(yield* inflatedRows("handoff-shared"), [fullJson(same)]);

        const inline = [
          handoffEvent("handoff-inline", { historyIds: ids("small", 3), deliveryIds: [] }),
          handoffEvent("handoff-inline", { historyIds: null, deliveryIds: null }),
          handoffEvent("handoff-inline", { history: undefined, delivery: undefined }),
        ];
        yield* store.appendAgentEvents({ events: inline });
        assert.equal(yield* partCount, 1);
        assert.deepEqual(
          (yield* rawRows("handoff-inline")).map((row) => row.payload_json),
          inline.map(fullJson),
        );
        const read = yield* store
          .readAgentEvents({ threadId: ThreadId.make("handoff-inline") })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          read.map((row) => row.event),
          inline,
        );
      }),
  );

  it.effect(
    "reads rows written whole by the previous version mixed with stored-once rows, in order",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const thread = "handoff-mixed";
        const old = [handoffEvent(thread), handoffEvent(thread, { deliveryStatus: "injected" })];
        // What every existing database holds: the payload inline, inserted as the previous version did.
        const insertWhole = (event: OrchestrationV2DomainEvent) => sql`
        INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
          payload_json, metadata_json, application_event_version)
        VALUES (${event.id}, 'thread', ${thread},
          COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${thread}), 0),
          ${event.type}, ${encodeEvent(event).occurredAt}, NULL, NULL, NULL, 'server',
          ${fullJson(event)}, ${JSON.stringify({ runId: event.runId })}, 2)`;
        yield* insertWhole(old[0]!);
        const fresh = handoffEvent(thread, { deliveryStatus: "inline" });
        yield* store.appendAgentEvents({ events: [fresh] });
        yield* insertWhole(old[1]!);
        const read = yield* store
          .readAgentEvents({ threadId: ThreadId.make(thread) })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          read.map((row) => row.event),
          [old[0], fresh, old[1]],
        );
        const raw = yield* rawRows(thread);
        assert.deepEqual(
          raw.map((row) => row.payload_json.includes('"_storedParts"')),
          [false, true, false],
        );
      }),
  );

  it.effect("fails the read and names the part when a referenced part is missing", () =>
    Effect.gen(function* () {
      const store = yield* Store.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const thread = "handoff-missing";
      const event = handoffEvent(thread);
      yield* store.appendAgentEvents({ events: [event] });
      const raw = (yield* rawRows(thread))[0]!;
      const hash = (JSON.parse(raw.payload_json) as { _storedParts: { history: string } })
        ._storedParts.history;
      yield* sql`DELETE FROM context_handoff_payload_parts WHERE hash = ${hash}`;
      const error = yield* Effect.flip(
        store.readAgentEvents({ threadId: ThreadId.make(thread) }).pipe(Stream.runCollect),
      );
      assert.equal(error._tag, "PersistenceDecodeError");
      assert.include(error.message, `sequence ${raw.sequence}`);
      assert.include(error.message, hash);
      const applicationError = yield* Effect.flip(
        store
          .readApplicationEvents({ afterSequence: raw.sequence - 1, throughSequence: raw.sequence })
          .pipe(Stream.runCollect),
      );
      assert.include(applicationError.message, hash);
    }),
  );

  it.effect("rolls back an event's parts when its row is not written", () =>
    Effect.gen(function* () {
      const store = yield* Store.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM context_handoff_payload_parts`;
      const first = handoffEvent("handoff-duplicate");
      yield* store.appendAgentEvents({ events: [first] });
      assert.equal(yield* partCount, 2);
      // The same event id with new lists: the parts go in, then the row fails on the unique id.
      const duplicate: OrchestrationV2DomainEvent = {
        ...handoffEvent("handoff-duplicate", {
          historyIds: ids("handoff-duplicate:other", 3000),
          deliveryIds: ids("handoff-duplicate:other:d", 3000),
        }),
        id: first.id,
      };
      // With no transaction around the append, the event's own savepoint removes its parts.
      const failed = yield* Effect.flip(store.appendAgentEvents({ events: [duplicate] }));
      assert.equal(failed._tag, "PersistenceSqlError");
      assert.equal(yield* partCount, 2);
      // Inside a transaction whose caller recovers and commits, the parts go too.
      yield* sql.withTransaction(
        store.appendAgentEvents({ events: [duplicate] }).pipe(Effect.ignore),
      );
      assert.equal(yield* partCount, 2);
      assert.equal((yield* rawRows("handoff-duplicate")).length, 1);
    }),
  );

  it.effect("rolls back the parts with the event", () =>
    Effect.gen(function* () {
      const store = yield* Store.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM context_handoff_payload_parts`;
      yield* sql
        .withTransaction(
          store
            .appendAgentEvents({ events: [handoffEvent("handoff-rollback")] })
            .pipe(Effect.andThen(Effect.fail("rollback"))),
        )
        .pipe(Effect.ignore);
      assert.equal((yield* rawRows("handoff-rollback")).length, 0);
      assert.equal(yield* partCount, 0);
    }),
  );

  it.effect("stores the event whole when a stored part would not read back as the original", () =>
    Effect.gen(function* () {
      const store = yield* Store.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const event = handoffEvent("handoff-guard");
      const split = splitHandoffPayload(encodeEvent(event).payload)!;
      // A row already under the hash with other content (a collision or a damaged row).
      yield* sql`DELETE FROM context_handoff_payload_parts`;
      yield* sql`INSERT INTO context_handoff_payload_parts (hash, body, byte_length)
        VALUES (${split.marker.history!}, '["other"]', 9)`;
      yield* store.appendAgentEvents({ events: [event] });
      assert.deepEqual(
        (yield* rawRows("handoff-guard")).map((row) => row.payload_json),
        [fullJson(event)],
      );
    }),
  );

  it.effect(
    "decodes the stored form with the contract alone, as a build without this change does",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.OrchestrationEventStore;
        const event = handoffEvent("handoff-previous-build");
        yield* store.appendAgentEvents({ events: [event] });
        const raw = (yield* rawRows("handoff-previous-build"))[0]!;
        // The previous build's reader: JSON parse, then the unchanged contract schema.
        const decoded = decodeEvent({
          ...encodeEvent(event),
          payload: JSON.parse(raw.payload_json),
        });
        assert.equal(decoded.type, "context-handoff.updated");
        if (decoded.type !== "context-handoff.updated") return;
        assert.deepEqual(decoded.payload.history?.omittedItemIds, []);
        assert.deepEqual(decoded.payload.delivery?.omittedItemIds, []);
        assert.isFalse(Object.hasOwn(decoded.payload, "_storedParts"));
        // Everything else is intact.
        assert.deepEqual(
          { ...decoded.payload, history: undefined, delivery: undefined },
          {
            ...(event.payload as OrchestrationV2ContextHandoff),
            history: undefined,
            delivery: undefined,
          },
        );
      }),
  );

  it.effect("migration 083 creates the side table as the stored-once code declares it, twice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const schema = sql<{ readonly sql: string | null }>`
        SELECT sql FROM sqlite_schema WHERE tbl_name = 'context_handoff_payload_parts' ORDER BY name`;
      const before = yield* schema;
      yield* migrate083;
      assert.deepEqual(yield* schema, before);
      assert.equal(
        before[0]?.sql,
        PAYLOAD_PARTS_TABLE_SQL.replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE"),
      );
      // The copy command records the migration by this id and name.
      assert.deepInclude(migrationManifest, [
        PAYLOAD_PARTS_MIGRATION.id,
        PAYLOAD_PARTS_MIGRATION.name,
      ]);
    }),
  );
});

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const threadCreated = (thread: string): OrchestrationV2DomainEvent => {
  const threadId = ThreadId.make(thread);
  const payload: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make(`project:${thread}`),
    title: `Thread ${thread}`,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    id: EventId.make(`thread-created:${++serial}`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: now,
    payload,
  };
};

const layerStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(Sqlite.layerMemory),
);
const layerProjection = Layer.mergeAll(
  layerStores,
  EventSink.layer.pipe(Layer.provide(layerStores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(layerStores)),
);

const handoffProjectionRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return JSON.stringify(
    yield* sql`SELECT rowid AS __rowid, * FROM orchestration_v2_projection_context_handoffs ORDER BY rowid`,
  );
});

it.layer(layerProjection)("stored-once handoffs in projections and on the wire", (it) => {
  it.effect(
    "rebuilds the same projection rows, keeps every handoff event and part, sends full events",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const sql = yield* SqlClient.SqlClient;
        const thread = "handoff-projection";
        yield* sink.write({ events: [threadCreated(thread)] });
        const handoffs = [
          handoffEvent(thread),
          handoffEvent(thread, { deliveryStatus: "injected" }),
          handoffEvent(thread, {
            id: ContextHandoffId.make("handoff:second"),
            deliveryStatus: "inline",
          }),
        ];
        for (const event of handoffs) yield* sink.write({ events: [event] });
        const stored = yield* rawRows(thread);
        assert.isTrue(stored.slice(1).every((row) => row.payload_json.includes('"_storedParts"')));

        // Projection rows written from the full events in the live path...
        const live = yield* handoffProjectionRows;
        assert.include(live, "handoff-projection:item:4999");
        // ...equal the rows a rebuild writes from the stored-once log.
        assert.isTrue((yield* maintenance.rebuild).valid);
        assert.strictEqual(yield* handoffProjectionRows, live);

        // Background compaction leaves every handoff event and every part.
        const parts = yield* sql`SELECT * FROM context_handoff_payload_parts ORDER BY hash`;
        yield* maintenance.compactEventStore;
        assert.deepEqual(yield* rawRows(thread), stored);
        assert.deepEqual(
          yield* sql`SELECT * FROM context_handoff_payload_parts ORDER BY hash`,
          parts,
        );

        // Clients and other machines get the same event as the one written.
        const read = yield* eventStore
          .read({ threadId: ThreadId.make(thread), eventType: "context-handoff.updated" })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          read.map((row) => row.event),
          handoffs,
        );
        assert.deepEqual(
          read.map((row) => projectDomainEventForWire(row.event)),
          handoffs.map(projectDomainEventForWire),
        );
      }),
  );
});
