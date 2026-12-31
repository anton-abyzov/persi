// @effect-diagnostics nodeBuiltinImport:off - builds real database files on disk and a process that holds one open.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as NetService from "@specweave-studio/shared/Net";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import {
  ContextHandoffId,
  EventId,
  type OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Store from "../persistence/OrchestrationEventStore.ts";
import { compactCopy, type CompactCopyOptions } from "../persistence/databaseCompactCopy.ts";
import { formatCompactCopy, openHoldersOf } from "./dbCompact.ts";

const now = DateTime.makeUnsafe("2026-12-29T12:00:00Z");
const encodeEvent = Schema.encodeSync(OrchestrationV2DomainEventJson);
let serial = 0;

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => TurnItemId.make(`${prefix}:${index}`));

function handoff(thread: string, status: "pending" | "injected" | "inline", lists = 3000) {
  const threadId = ThreadId.make(thread);
  return {
    id: EventId.make(`compact-copy-event:${++serial}`),
    type: "context-handoff.updated",
    threadId,
    runId: RunId.make(`run:${thread}`),
    occurredAt: now,
    payload: {
      id: ContextHandoffId.make(`handoff:${thread}`),
      threadId,
      targetRunId: RunId.make(`run:${thread}`),
      fromProviderThreadIds: [ProviderThreadId.make("provider:a")],
      toProviderThreadId: ProviderThreadId.make("provider:b"),
      coveredRunOrdinals: { from: 1, to: 2 },
      strategy: "full_thread_summary",
      status: "ready",
      summaryMessageId: null,
      summaryText: 'Summary "quoted" \u2028 \ud83e\uddea',
      history: {
        messages: [],
        coverage: "previous",
        omittedItems: lists,
        omittedItemIds: ids(`${thread}:h`, lists),
      },
      delivery: {
        nativeThreadId: "native",
        status,
        itemIds: [],
        omittedItemIds: ids(`${thread}:d`, lists),
      },
      createdByProviderInstanceId: null,
      createdAt: now,
      updatedAt: now,
    },
  } satisfies OrchestrationV2DomainEvent;
}

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "studio-compact-copy-"));

/**
 * A database as the app leaves it: every migration, handoff events written
 * whole by the previous version (raw inserts) and, with `storedOnce`, more
 * written by this version, plus the shapes the copy must keep: rowid gaps, a
 * WITHOUT ROWID table, AUTOINCREMENT past the last row, triggers, partial
 * and expression indexes, a view, sqlite_stat1, user_version and
 * application_id, and REAL, BLOB and NOCASE cells.
 */
interface Fixture {
  readonly storedOnce?: boolean;
  /** The last migration the database has, as a released build leaves it; every one by default. */
  readonly migratedThrough?: number;
}

const makeAppDatabase = (path: string, options: Fixture = {}) =>
  Effect.gen(function* () {
    yield* runMigrations(
      options.migratedThrough === undefined
        ? {}
        : { toMigrationInclusive: options.migratedThrough },
    );
    const sql = yield* SqlClient.SqlClient;
    const insertWhole = (event: OrchestrationV2DomainEvent) => sql`
      INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
        event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind,
        payload_json, metadata_json, application_event_version)
      VALUES (${event.id}, 'thread', ${event.threadId},
        COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${event.threadId}), 0),
        ${event.type}, ${encodeEvent(event).occurredAt}, NULL, NULL, NULL, 'server',
        ${JSON.stringify(encodeEvent(event).payload)}, ${JSON.stringify({ runId: event.runId })}, 2)`;
    for (const status of ["pending", "injected", "pending", "inline"] as const) {
      yield* insertWhole(handoff("thread-a", status));
      yield* insertWhole(handoff("thread-b", status, 2));
    }
    if (options.storedOnce === true) {
      const store = yield* Store.OrchestrationEventStore;
      yield* store.appendAgentEvents({
        events: [handoff("thread-c", "pending"), handoff("thread-c", "injected")],
      });
    }
    yield* insertWhole(handoff("thread-a", "inline"));
    // AUTOINCREMENT keeps the deleted sequence; the copy must too.
    yield* sql`DELETE FROM orchestration_events WHERE sequence = (SELECT MAX(sequence) FROM orchestration_events)`;
  }).pipe(
    Effect.provide(
      Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: path }))),
    ),
    Effect.andThen(
      Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(path);
        try {
          db.exec(`
            CREATE TABLE gaps (name TEXT COLLATE NOCASE, amount REAL, raw BLOB);
            INSERT INTO gaps VALUES ('One', 0.1, x'00ff'), ('two', 1e300, NULL), ('Three', -0.0, x''), ('four', 3, 'text');
            DELETE FROM gaps WHERE name = 'two';
            INSERT INTO gaps VALUES ('five', 0.30000000000000004, x'01');
            CREATE TABLE keyed (key TEXT PRIMARY KEY, value INTEGER) WITHOUT ROWID;
            INSERT INTO keyed VALUES ('b', 2), ('a', 1);
            CREATE INDEX gaps_positive ON gaps(amount) WHERE amount > 0;
            CREATE INDEX gaps_lower ON gaps(lower(name));
            CREATE TRIGGER gaps_touch AFTER INSERT ON gaps BEGIN UPDATE keyed SET value = value + 1 WHERE key = 'a'; END;
            CREATE VIEW handoff_events AS SELECT sequence FROM orchestration_events WHERE event_type = 'context-handoff.updated';
            ANALYZE;
            PRAGMA user_version = 7;
            PRAGMA application_id = 42;
          `);
        } finally {
          db.close();
        }
      }),
    ),
  );

const fileState = (path: string) => ({
  sha256: NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex"),
  mtimeMs: NodeFS.statSync(path).mtimeMs,
  folder: NodeFS.readdirSync(NodePath.dirname(path)).toSorted(),
});

const options = (
  input: string,
  output: string,
  extra: Partial<CompactCopyOptions> = {},
): CompactCopyOptions => ({
  inputPath: input,
  outputPath: output,
  liveDatabasePath: NodePath.join(NodePath.dirname(input), "live", "statev2.sqlite"),
  openHolders: () => Promise.resolve([]),
  ...extra,
});

/** Every event of a copy of `path` once this build's migrations have run on it. */
const migratedAppEvents = (path: string) =>
  Effect.gen(function* () {
    const copy = `${path}.migrated`;
    NodeFS.copyFileSync(path, copy);
    const ran = yield* runMigrations().pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: copy })),
    );
    const events = yield* appEvents(copy);
    NodeFS.rmSync(copy);
    return { ran, events };
  });

/** SQLite's process-wide folder for temporary files; empty means its default. */
const tempDirectoryNow = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    return String(db.prepare("PRAGMA temp_store_directory").get()?.temp_store_directory ?? "");
  } finally {
    db.close();
  }
};

const run = (input: CompactCopyOptions) => Effect.promise(() => compactCopy(input));
const refusal = (input: CompactCopyOptions) =>
  Effect.promise(() =>
    compactCopy(input).then(
      (): Error => {
        throw new Error("The copy was expected to refuse.");
      },
      (cause: unknown) => cause as Error,
    ),
  );

/** Every event as the app reads it, through the event store. */
const appEvents = (path: string) =>
  Effect.gen(function* () {
    const store = yield* Store.OrchestrationEventStore;
    return yield* store.readAgentEvents().pipe(Stream.runCollect);
  }).pipe(
    Effect.provide(
      Store.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: path, readonly: true })),
      ),
    ),
  );

const withFixture = <A, E, R>(
  use: (paths: {
    readonly dir: string;
    readonly input: string;
    readonly output: string;
  }) => Effect.Effect<A, E, R>,
  fixture: Fixture = {},
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const root = tempDir();
      const dir = NodePath.join(root, "in");
      NodeFS.mkdirSync(dir);
      const input = NodePath.join(dir, "snapshot.sqlite");
      yield* makeAppDatabase(input, fixture);
      return { root, dir, input, output: NodePath.join(root, "out", "compacted.sqlite") };
    }),
    use,
    ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

describe("db compact-copy", () => {
  it.effect(
    "copies every table exactly, stores handoff lists once and leaves the input untouched",
    () =>
      withFixture(({ input, output }) =>
        Effect.gen(function* () {
          const before = fileState(input);
          const lines: Array<string> = [];
          const result = yield* run(options(input, output, { log: (line) => lines.push(line) }));
          assert.deepEqual(fileState(input), before);
          assert.isFalse(result.dryRun);
          assert.equal(result.scan.handoffEvents, 8);
          // thread-a's four events move both lists; thread-b's lists are too small to move.
          assert.equal(result.scan.markers.length, 4);
          assert.equal(result.scan.leftWhole, 4);
          assert.equal(result.scan.newParts.size, 2);
          assert.equal(result.verification?.eventsChecked, 8);
          assert.isBelow(result.outputBytes!, result.inputBytes);
          assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(output)), ["compacted.sqlite"]);

          const db = new NodeSqlite.DatabaseSync(output, { readOnly: true });
          try {
            const all = (query: string) => db.prepare(query).all();
            assert.deepEqual(
              all("SELECT rowid, name FROM gaps ORDER BY rowid").map((row) => row.rowid),
              [1, 3, 4, 5],
            );
            assert.deepEqual(all("SELECT key FROM keyed"), [{ key: "a" }, { key: "b" }]);
            assert.isAbove(
              Number(
                all("SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'")[0]?.seq,
              ),
              Number(all("SELECT MAX(sequence) AS max FROM orchestration_events")[0]?.max),
            );
            assert.equal(all("PRAGMA user_version")[0]?.user_version, 7);
            assert.equal(all("PRAGMA application_id")[0]?.application_id, 42);
            assert.equal(all("PRAGMA journal_mode")[0]?.journal_mode, "delete");
            assert.isAbove(all("SELECT * FROM sqlite_stat1").length, 0);
            assert.equal(all("SELECT COUNT(*) AS n FROM handoff_events")[0]?.n, 8);
            const triggersAndViews = (database: NodeSqlite.DatabaseSync) =>
              database
                .prepare(
                  "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('trigger', 'view') ORDER BY name",
                )
                .all();
            const source = new NodeSqlite.DatabaseSync(input, { readOnly: true });
            const expected = triggersAndViews(source);
            source.close();
            assert.deepEqual(triggersAndViews(db), expected);
            assert.includeMembers(
              expected.map((row) => row.name),
              ["gaps_touch", "handoff_events", "auth_session_principal_generation"],
            );
            assert.equal(all("SELECT COUNT(*) AS n FROM context_handoff_payload_parts")[0]?.n, 2);
          } finally {
            db.close();
          }
          // The app reads the same events from both files.
          const fromInput = yield* appEvents(input);
          const fromOutput = yield* appEvents(output);
          assert.equal(fromOutput.length, 8);
          assert.deepEqual(fromOutput, fromInput);
          assert.include(lines.join("\n"), "Stored 4 handoff events once");
        }),
      ),
  );

  it.effect(
    "copies an input that already stores events once, and a second copy keeps the content",
    () =>
      withFixture(
        ({ dir, input, output }) =>
          Effect.gen(function* () {
            const first = yield* run(options(input, output));
            assert.equal(first.scan.alreadyStoredOnce, 2);
            assert.equal(first.verification?.storedOnceEvents, 6);
            const again = NodePath.join(dir, "again.sqlite");
            const second = yield* run(options(output, again));
            assert.equal(second.scan.markers.length, 0);
            assert.equal(second.scan.alreadyStoredOnce, 6);
            assert.equal(second.scan.newParts.size, 0);
            // Verification proved `again` equal to `output` table by table, parts included.
            assert.equal(second.verification?.eventsChecked, 10);
            assert.deepEqual(yield* appEvents(again), yield* appEvents(input));
          }),
        { storedOnce: true },
      ),
  );

  it.effect("dry run reads the input, writes nothing and gives the space needed", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        const before = fileState(input);
        const result = yield* run(options(input, output, { dryRun: true }));
        assert.isTrue(result.dryRun);
        assert.equal(result.scan.markers.length, 4);
        assert.isAbove(result.neededFreeBytes, result.estimatedBytes);
        assert.deepEqual(fileState(input), before);
        assert.isFalse(NodeFS.existsSync(NodePath.dirname(output)));
      }),
    ),
  );

  it.effect("refuses an existing output or sidecar, an input in use and the live database", () =>
    withFixture(({ dir, input, output }) =>
      Effect.gen(function* () {
        const before = fileState(input);
        NodeFS.mkdirSync(NodePath.dirname(output));
        NodeFS.writeFileSync(output, "keep");
        assert.include((yield* refusal(options(input, output))).message, "already exists");
        assert.equal(NodeFS.readFileSync(output, "utf8"), "keep");
        NodeFS.rmSync(output);
        NodeFS.writeFileSync(`${output}-journal`, "");
        assert.include((yield* refusal(options(input, output))).message, "-journal already exists");
        NodeFS.rmSync(`${output}-journal`);

        NodeFS.writeFileSync(`${input}-wal`, "x");
        assert.include(
          (yield* refusal(options(input, output))).message,
          "-wal exists and holds 1 bytes",
        );
        NodeFS.writeFileSync(`${input}-wal`, "");
        NodeFS.writeFileSync(`${input}-shm`, "");
        assert.include((yield* refusal(options(input, output))).message, "-shm exists");
        NodeFS.rmSync(`${input}-shm`);
        NodeFS.rmSync(`${input}-wal`);

        assert.include(
          (yield* refusal(options(input, output, { openHolders: () => Promise.resolve([4242]) })))
            .message,
          "open in process 4242",
        );
        assert.include(
          (yield* refusal(options(input, output, { openHolders: () => Promise.resolve(null) })))
            .message,
          "Could not tell",
        );
        assert.include(
          (yield* refusal(options(input, output, { liveDatabasePath: input }))).message,
          "live database",
        );
        assert.include(
          (yield* refusal(options(input, output, { freeBytes: () => 4096 }))).message,
          "Not enough free disk space",
        );
        assert.deepEqual(fileState(input), before);
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(output)), []);
        assert.deepEqual(NodeFS.readdirSync(dir), ["snapshot.sqlite"]);
      }),
    ),
  );

  it.effect("refuses an output in the live data folder, by any name and through symlinks", () =>
    withFixture(({ dir, input, output }) =>
      Effect.gen(function* () {
        const root = NodePath.dirname(dir);
        const liveDir = NodePath.join(root, "home", "userdata");
        const live = NodePath.join(liveDir, "statev2.sqlite");
        NodeFS.mkdirSync(liveDir, { recursive: true });
        NodeFS.writeFileSync(live, "live");
        const linkedHome = NodePath.join(root, "linked-home");
        NodeFS.symlinkSync(NodePath.join(root, "home"), linkedHome);
        const linkedDir = NodePath.join(root, "linked-userdata");
        NodeFS.symlinkSync(liveDir, linkedDir);
        // Points into the live folder at a name that does not exist yet.
        const dangling = NodePath.join(root, "dangling");
        NodeFS.symlinkSync(NodePath.join(liveDir, "later"), dangling);
        const before = fileState(input);
        const outputs = [
          `${live}-journal`,
          `${live}-wal`,
          `${live}-shm`,
          NodePath.join(liveDir, "compacted.sqlite"),
          NodePath.join(liveDir, "new-folder", "compacted.sqlite"),
          NodePath.join(linkedHome, "userdata", "statev2.sqlite-journal"),
          NodePath.join(linkedHome, "userdata", "statev2.sqlite-wal"),
          NodePath.join(linkedDir, "compacted.sqlite"),
          NodePath.join(dangling, "compacted.sqlite"),
          NodePath.join(root, "out", "..", "home", "userdata", "compacted.sqlite"),
        ];
        for (const target of outputs) {
          for (const dryRun of [false, true]) {
            assert.include(
              (yield* refusal(options(input, target, { liveDatabasePath: live, dryRun }))).message,
              "live data folder",
              `${target} (dry run: ${dryRun})`,
            );
          }
        }
        // The live path reached through a symlink names the same folder.
        assert.include(
          (yield* refusal(
            options(input, NodePath.join(liveDir, "compacted.sqlite"), {
              liveDatabasePath: NodePath.join(linkedDir, "statev2.sqlite"),
            }),
          )).message,
          "live data folder",
        );
        // The live file itself, before the app has ever created it.
        NodeFS.rmSync(live);
        assert.include(
          (yield* refusal(options(input, live, { liveDatabasePath: live, dryRun: true }))).message,
          "live data folder",
        );
        assert.deepEqual(NodeFS.readdirSync(liveDir), []);
        assert.deepEqual(fileState(input), before);
        assert.isFalse(NodeFS.existsSync(NodePath.dirname(output)));

        // macOS reaches the same folder under a second real path, which no path comparison sees.
        const alias = (path: string) =>
          NodePath.join("/System/Volumes/Data", NodeFS.realpathSync(path));
        if (NodeFS.existsSync(alias(liveDir))) {
          const missingLive = NodePath.join(root, "later-home", "userdata", "statev2.sqlite");
          for (const [target, liveDatabasePath] of [
            [NodePath.join(alias(liveDir), "compacted.sqlite"), live],
            [NodePath.join(alias(liveDir), "statev2.sqlite-journal"), live],
            [NodePath.join(alias(liveDir), "new-folder", "compacted.sqlite"), live],
            [
              NodePath.join(liveDir, "compacted.sqlite"),
              NodePath.join(alias(liveDir), "statev2.sqlite"),
            ],
            // A live folder that does not exist yet, reached through the other path of its parent.
            [NodePath.join(alias(root), "later-home", "userdata", "compacted.sqlite"), missingLive],
            [
              NodePath.join(alias(root), "later-home", "userdata", "statev2.sqlite-wal"),
              missingLive,
            ],
          ] as const) {
            for (const dryRun of [false, true]) {
              assert.include(
                (yield* refusal(options(input, target, { liveDatabasePath, dryRun }))).message,
                "live data folder",
                `${target} (dry run: ${dryRun})`,
              );
            }
          }
          assert.isFalse(NodeFS.existsSync(NodePath.join(root, "later-home")));
          // Beside a live folder that does not exist yet, through the same second path.
          yield* run(
            options(input, NodePath.join(alias(root), "later-home", "copies", "compacted.sqlite"), {
              liveDatabasePath: missingLive,
              dryRun: true,
            }),
          );
        }
        assert.deepEqual(NodeFS.readdirSync(liveDir), []);

        // A folder beside the live one, even with the same first letters, is allowed.
        const beside = NodePath.join(root, "home", "userdata-copies", "compacted.sqlite");
        yield* run(options(input, beside, { liveDatabasePath: live }));
        assert.isTrue(NodeFS.statSync(beside).isFile());
        assert.deepEqual(NodeFS.readdirSync(liveDir), []);
      }),
    ),
  );

  it.effect("refuses an output that becomes the live folder while the copy runs", () =>
    withFixture(({ dir, input }) =>
      Effect.gen(function* () {
        const root = NodePath.dirname(dir);
        // The live folder does not exist at the start; a symlink made later puts it on the output's folder.
        const live = NodePath.join(root, "later-home", "userdata", "statev2.sqlite");
        const outDir = NodePath.join(root, "work", "userdata");
        const target = NodePath.join(outDir, "compacted.sqlite");
        const becomeLive = () => {
          if (!NodeFS.existsSync(NodePath.join(root, "later-home"))) {
            NodeFS.mkdirSync(NodePath.join(root, "work"), { recursive: true });
            NodeFS.symlinkSync(NodePath.join(root, "work"), NodePath.join(root, "later-home"));
          }
        };
        // Before the output's folder is made: nothing is created in it.
        const early = yield* refusal(
          options(input, target, {
            liveDatabasePath: live,
            freeBytes: () => {
              becomeLive();
              return Number.MAX_SAFE_INTEGER;
            },
          }),
        );
        assert.include(early.message, "live data folder");
        assert.isFalse(NodeFS.existsSync(outDir));
        NodeFS.rmSync(NodePath.join(root, "later-home"));

        // After the copy is written and before it is saved: the partial is removed.
        const late = yield* refusal(
          options(input, target, { liveDatabasePath: live, beforeVerify: becomeLive }),
        );
        assert.include(late.message, "live data folder");
        assert.include(late.message, "Removed the partial output");
        assert.deepEqual(NodeFS.readdirSync(outDir), []);
      }),
    ),
  );

  it.effect(
    "refuses the same symlinked and second-path outputs in a dry run as in a real run",
    () =>
      withFixture(({ dir, input }) =>
        Effect.gen(function* () {
          const root = NodePath.dirname(dir);
          const liveDir = NodePath.join(root, "home", "userdata");
          const live = NodePath.join(liveDir, "statev2.sqlite");
          NodeFS.mkdirSync(liveDir, { recursive: true });
          // `door` is reached through a symlinked folder, and its relative target
          // only leads into the live folder from the folder it really is in.
          NodeFS.mkdirSync(NodePath.join(root, "a", "b"), { recursive: true });
          NodeFS.symlinkSync(NodePath.join(root, "a", "b"), NodePath.join(root, "shortcut"));
          NodeFS.symlinkSync(
            NodePath.join("..", "..", "home", "userdata", "later"),
            NodePath.join(root, "a", "b", "door"),
          );
          const throughDoor = NodePath.join(root, "shortcut", "door", "compacted.sqlite");
          assert.include(
            (yield* refusal(options(input, throughDoor, { liveDatabasePath: live, dryRun: true })))
              .message,
            "live data folder",
          );
          assert.include(
            (yield* refusal(options(input, throughDoor, { liveDatabasePath: live }))).message,
            "live data folder",
          );
          assert.deepEqual(NodeFS.readdirSync(liveDir), []);

          // The input's own sidecar names, through the second real path macOS gives its folder.
          const alias = NodePath.join("/System/Volumes/Data", NodeFS.realpathSync(dir));
          if (NodeFS.existsSync(alias)) {
            for (const suffix of ["-journal", "-wal", "-shm"]) {
              for (const dryRun of [false, true]) {
                assert.include(
                  (yield* refusal(
                    options(input, NodePath.join(alias, `snapshot.sqlite${suffix}`), {
                      liveDatabasePath: live,
                      dryRun,
                    }),
                  )).message,
                  "the input or one of its sidecars",
                  `${suffix} (dry run: ${dryRun})`,
                );
              }
            }
          }
          assert.deepEqual(NodeFS.readdirSync(dir), ["snapshot.sqlite"]);
        }),
      ),
  );

  it.effect("refuses virtual tables and generated columns", () =>
    Effect.gen(function* () {
      for (const extra of [
        "CREATE VIRTUAL TABLE notes USING fts5(body)",
        "CREATE TABLE totals (a INTEGER, b INTEGER AS (a + 1))",
      ]) {
        yield* withFixture(({ input, output }) =>
          Effect.gen(function* () {
            const db = new NodeSqlite.DatabaseSync(input);
            db.exec(extra);
            db.close();
            const error = yield* refusal(options(input, output));
            assert.equal(error.name, "CompactCopyRefused");
            assert.match(error.message, /virtual|shadow|generated/);
            assert.isFalse(NodeFS.existsSync(output));
          }),
        );
      }
    }),
  );

  it.effect("removes only its own partial output when the copy differs from the input", () =>
    withFixture(({ dir, input, output }) =>
      Effect.gen(function* () {
        const before = fileState(input);
        const error = yield* refusal(
          options(input, output, {
            beforeVerify: (partial) => {
              const db = new NodeSqlite.DatabaseSync(partial);
              db.exec("UPDATE gaps SET amount = 0.1000000000000001 WHERE rowid = 1");
              db.close();
            },
          }),
        );
        assert.include(error.message, "gaps: 1 of 4 rows differ");
        assert.include(error.message, "Removed the partial output");
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(output)), []);
        assert.deepEqual(fileState(input), before);
        assert.deepEqual(NodeFS.readdirSync(dir), ["snapshot.sqlite"]);
      }),
    ),
  );

  it.effect("stops when asked and removes its partial output", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        const controller = new AbortController();
        const error = yield* refusal(
          options(input, output, {
            signal: controller.signal,
            log: (line) => {
              if (line.startsWith("Copied")) controller.abort();
            },
          }),
        );
        assert.include(error.message, "stopped before it finished");
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(output)), []);
      }),
    ),
  );

  it.effect(
    "records the parts migration in a copy of a database that ends before it, and refuses other histories",
    () =>
      Effect.gen(function* () {
        yield* withFixture(
          ({ input, output }) =>
            Effect.gen(function* () {
              const lines: Array<string> = [];
              const result = yield* run(options(input, output));
              assert.isTrue(result.recordsPartsMigration);
              assert.equal(result.scan.markers.length, 4);
              const migrations = (path: string) => {
                const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
                try {
                  return db
                    .prepare(
                      "SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 82 ORDER BY migration_id",
                    )
                    .all()
                    .map((row) => `${String(row.migration_id)}:${String(row.name)}`);
                } finally {
                  db.close();
                }
              };
              assert.deepEqual(migrations(input), ["82:ShareGrantsAndEvents"]);
              assert.deepEqual(migrations(output), [
                "82:ShareGrantsAndEvents",
                "83:ContextHandoffPayloadParts",
              ]);
              // This build runs no parts migration on the output and reads the events the
              // input holds. Later migrations run on both, as on any database.
              const fromOutput = yield* migratedAppEvents(output);
              const fromInput = yield* migratedAppEvents(input);
              assert.isFalse(fromOutput.ran.some(([id]) => id <= 83));
              assert.deepEqual(
                fromInput.ran.map(([id]) => id).filter((id) => id <= 83),
                [83],
              );
              assert.equal(fromOutput.events.length, 8);
              assert.deepEqual(fromOutput.events, fromInput.events);
              lines.push(...formatCompactCopy(result));
              assert.isTrue(
                lines.some(
                  (line) =>
                    line.includes("migration 83 (ContextHandoffPayloadParts) or newer") &&
                    line.includes("the output records it"),
                ),
              );
            }),
          { migratedThrough: 82 },
        );
        yield* withFixture(
          ({ input, output }) =>
            Effect.gen(function* () {
              const error = yield* refusal(options(input, output));
              assert.equal(error.name, "CompactCopyRefused");
              assert.include(error.message, "migration history ends at 81");
              assert.isFalse(NodeFS.existsSync(NodePath.dirname(output)));
            }),
          { migratedThrough: 81 },
        );
      }),
  );

  it.effect("reads a symlinked or hard-linked input through its real file and its sidecars", () =>
    withFixture(({ dir, input, output }) =>
      Effect.gen(function* () {
        const before = fileState(input);
        const symlink = NodePath.join(dir, "link.sqlite");
        NodeFS.symlinkSync(input, symlink);
        // A -wal with content beside the real file, as a crash leaves it.
        NodeFS.writeFileSync(`${input}-wal`, "x");
        assert.include(
          (yield* refusal(options(symlink, output))).message,
          "-wal exists and holds 1 bytes",
        );
        NodeFS.rmSync(`${input}-wal`);
        NodeFS.rmSync(symlink);
        const hardLink = NodePath.join(dir, "hard.sqlite");
        NodeFS.linkSync(input, hardLink);
        assert.include((yield* refusal(options(hardLink, output))).message, "2 hard links");
        NodeFS.rmSync(hardLink);
        assert.deepEqual(fileState(input), before);
        assert.isFalse(NodeFS.existsSync(output));
      }),
    ),
  );

  it.effect("never removes its own input when the input looks like a stale partial output", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        // The process id of a finished process, as a killed copy leaves in the name.
        const finished = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
        NodeFS.mkdirSync(NodePath.dirname(output));
        const leftover = `${output}.partial-${finished}-ab12`;
        NodeFS.copyFileSync(input, leftover);
        const before = fileState(leftover);
        const result = yield* run(options(leftover, output));
        assert.equal(result.verification?.integrityCheck, "ok");
        assert.isTrue(NodeFS.existsSync(leftover));
        assert.equal(fileState(leftover).sha256, before.sha256);
      }),
    ),
  );

  it.effect("refuses a volume without hard links before it copies anything", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        const before = fileState(input);
        const lines: Array<string> = [];
        const error = yield* refusal(
          options(input, output, {
            log: (line) => lines.push(line),
            link: () => {
              throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
            },
          }),
        );
        assert.equal(error.name, "CompactCopyRefused");
        assert.include(error.message, "without hard links (ENOTSUP)");
        assert.isFalse(lines.some((line) => line.startsWith("Copied")));
        assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(output)), []);
        assert.deepEqual(fileState(input), before);
      }),
    ),
  );

  it.effect("puts SQLite's temporary files in the output folder while it copies", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        const previous = tempDirectoryNow();
        let during: string | undefined;
        yield* run(
          options(input, output, {
            log: (line) => {
              if (during === undefined && line.startsWith("Copied")) during = tempDirectoryNow();
            },
          }),
        );
        assert.equal(during, NodePath.dirname(output));
        assert.equal(tempDirectoryNow(), previous);
      }),
    ),
  );

  it.live("refuses an input another process has open", () =>
    withFixture(({ input, output }) =>
      Effect.gen(function* () {
        const platform = yield* HostProcessPlatform;
        if (platform === "win32") return;
        const holder = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            "require('fs').openSync(process.argv[1], 'r'); console.log('ready'); setInterval(() => {}, 1000);",
            input,
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        try {
          yield* Effect.callback<void>((resume) => {
            holder.stdout.once("data", () => resume(Effect.void));
          });
          const error = yield* refusal(
            options(input, output, { openHolders: openHoldersOf(platform) }),
          );
          assert.include(error.message, `open in process ${holder.pid}`);
        } finally {
          holder.kill();
        }
        // With the holder gone the same check lets the copy run.
        yield* Effect.callback<void>((resume) => {
          if (holder.exitCode !== null || holder.signalCode !== null) resume(Effect.void);
          else holder.once("exit", () => resume(Effect.void));
        });
        const result = yield* run(options(input, output, { openHolders: openHoldersOf(platform) }));
        assert.equal(result.verification?.integrityCheck, "ok");
      }),
    ),
  );

  it.effect(
    "runs from the CLI, refuses the data folder's live database and prints the result",
    () =>
      withFixture(({ dir, input, output }) =>
        Effect.gen(function* () {
          const runCli = (args: ReadonlyArray<string>) =>
            Command.runWith(cli, { version: "0.0.0" })(args).pipe(
              Effect.provide(
                Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer),
              ),
            );
          const home = NodePath.join(dir, "home");
          NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
          const live = NodePath.join(home, "userdata", "statev2.sqlite");
          NodeFS.copyFileSync(input, live);
          const refused = yield* Effect.flip(
            runCli(["db", "compact-copy", "--base-dir", home, live, output]),
          );
          assert.include(String(refused), "live database");
          yield* runCli(["db", "compact-copy", "--base-dir", home, "--dry-run", input, output]);
          yield* runCli(["db", "compact-copy", "--base-dir", home, input, output]);
          const lines = (yield* TestConsole.logLines).map(String);
          assert.isTrue(lines.some((line) => line.startsWith("Dry run in")));
          assert.isTrue(
            lines.some((line) => line.startsWith("Handoff events stored once: 4 (8 lists")),
          );
          assert.isTrue(lines.some((line) => line.startsWith(`Output ${output}:`)));
          assert.isTrue(lines.some((line) => line.includes("integrity_check ok")));
          assert.isTrue(lines.some((line) => line.startsWith("Done in")));
        }),
      ),
  );
});
