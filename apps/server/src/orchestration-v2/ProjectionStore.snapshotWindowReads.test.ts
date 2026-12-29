import { assert, it } from "@effect/vitest";
import {
  EventId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// The bounded thread snapshot reads three sets of rows with an OR across a live status
// and id lists: the retained nodes, the messages and the checkpoints. An OR makes SQLite
// read every row of the thread, which for a coordinator with 1,500 runs cost about 700 ms
// on a cold cache. The reads now take one index seek per condition. This checks they
// return the rows the previous statements returned, and that their plans use the seeks.

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const THREAD = ThreadId.make("thread:window-reads");
const OTHER = "thread:window-reads-other";
const RUNS = 60;

const PREVIOUS_RETAINED = `
  WITH RECURSIVE retained(node_id) AS (
    SELECT value FROM json_each(?1)
    UNION
    SELECT node_id FROM orchestration_v2_projection_nodes
    WHERE thread_id = ?2 AND status IN ('pending','starting','running','waiting')
    UNION
    SELECT root_node_id FROM orchestration_v2_projection_run_attempts
    WHERE thread_id = ?2 AND (
      status IN ('pending','starting','running','waiting')
      OR run_id IN (SELECT value FROM json_each(?3))
      OR run_id = ?4)
    UNION
    SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
    WHERE thread_id = ?2 AND (
      status IN ('queued','preparing','starting','running','waiting')
      OR run_id IN (SELECT value FROM json_each(?3))
      OR run_id = ?4)
    UNION
    SELECT node_id FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = ?2 AND status IN ('pending','waiting')
    UNION
    SELECT parent_node_id FROM orchestration_v2_projection_subagents
    WHERE thread_id = ?2 AND status IN ('pending','starting','running','waiting')
    UNION
    SELECT node_id FROM orchestration_v2_projection_provider_turns
    WHERE thread_id = ?2 AND status IN ('starting','running','waiting')
    UNION
    SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
    INNER JOIN retained ON parent.node_id = retained.node_id
    WHERE parent.thread_id = ?2 AND parent.parent_node_id IS NOT NULL
  )
  SELECT node_id FROM retained WHERE node_id IS NOT NULL ORDER BY node_id`;
const PREVIOUS_MESSAGES = `
  SELECT payload_json FROM orchestration_v2_projection_messages AS message
  WHERE message.thread_id = ?1
    AND (
      message.message_id IN (SELECT value FROM json_each(?2))
      OR message.run_id IN (
        SELECT run_id FROM orchestration_v2_projection_runs
        WHERE thread_id = ?1
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      )
    )
  ORDER BY created_at ASC, message_id ASC`;
const PREVIOUS_CHECKPOINTS = `
  SELECT payload_json FROM orchestration_v2_projection_checkpoints
  WHERE thread_id = ?1
    AND (status IN ('pending','capturing')
      OR checkpoint_id IN (SELECT value FROM json_each(?2))
      OR run_id IN (SELECT value FROM json_each(?3))
      OR node_id IN (SELECT value FROM json_each(?4)))
  ORDER BY scope_id ASC, ordinal_within_scope ASC`;

const PREVIOUS_RUNS = `
  SELECT payload_json FROM orchestration_v2_projection_runs
  WHERE thread_id = ?1
    AND (status IN ('queued','preparing','starting','running','waiting')
      OR run_id IN (SELECT value FROM json_each(?2))
      OR run_id = ?3)
  ORDER BY ordinal ASC`;
const PREVIOUS_ATTEMPTS = `
  SELECT payload_json FROM orchestration_v2_projection_run_attempts
  WHERE thread_id = ?1
    AND (status IN ('pending','starting','running','waiting')
      OR run_id IN (SELECT value FROM json_each(?2)))
  ORDER BY run_id ASC, attempt_ordinal ASC`;
const PREVIOUS_SUBAGENTS = `
  SELECT payload_json FROM orchestration_v2_projection_subagents
  WHERE thread_id = ?1
    AND (status IN ('pending','starting','running','waiting')
      OR run_id IN (SELECT value FROM json_each(?2))
      OR parent_node_id IN (SELECT value FROM json_each(?3)))
  ORDER BY COALESCE(started_at, ''), subagent_id ASC`;
const PREVIOUS_TURNS = `
  SELECT payload_json FROM orchestration_v2_projection_provider_turns
  WHERE thread_id = ?1
    AND (status IN ('starting','running','waiting')
      OR provider_turn_id IN (SELECT value FROM json_each(?2))
      OR node_id IN (SELECT value FROM json_each(?3)))
  ORDER BY provider_thread_id ASC, ordinal ASC`;

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") statements.push(query);
      };
      return span;
    },
  });
  return { statements, tracer };
};
const squash = (statement: string) => statement.replace(/\s+/g, " ").trim();

const createThread = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* store.apply({
    id: EventId.make(`event:${THREAD}:created`),
    type: "thread.created",
    threadId: THREAD,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: THREAD,
      projectId: ProjectId.make("project:window-reads"),
      title: "Window reads",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
});

/** The production statements of one bounded snapshot, by what they read. */
const captureWindowStatements = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { statements, tracer } = traceSqlStatements();
  yield* store
    .getThreadSnapshotWindow(THREAD, { rowLimit: 50, userTurnLimit: 10, boundLongTurns: true })
    .pipe(Effect.withTracer(tracer));
  const find = (label: string, test: (statement: string) => boolean) => {
    const found = statements.find((statement) => test(squash(statement)));
    assert.isDefined(found, `the snapshot reads ${label}`);
    return found!;
  };
  return {
    retained: find("retained nodes", (s) => s.startsWith("WITH RECURSIVE retained(node_id)")),
    messages: find("messages", (s) =>
      s.startsWith("SELECT payload_json FROM orchestration_v2_projection_messages AS message"),
    ),
    checkpoints: find("checkpoints", (s) =>
      s.startsWith(
        "SELECT payload_json FROM orchestration_v2_projection_checkpoints WHERE +thread_id = ? -- Rows",
      ),
    ),
    runs: find("runs", (s) =>
      s.startsWith(
        "SELECT payload_json FROM orchestration_v2_projection_runs WHERE +thread_id = ? -- Rows",
      ),
    ),
    attempts: find("run attempts", (s) =>
      s.startsWith(
        "SELECT payload_json FROM orchestration_v2_projection_run_attempts WHERE +thread_id = ? -- Rows",
      ),
    ),
    subagents: find("subagents", (s) =>
      s.startsWith(
        "SELECT payload_json FROM orchestration_v2_projection_subagents WHERE +thread_id = ? -- Rows",
      ),
    ),
    turns: find("provider turns", (s) =>
      s.startsWith(
        "SELECT payload_json FROM orchestration_v2_projection_provider_turns WHERE +thread_id = ? -- Rows",
      ),
    ),
  };
});

const statusOf = (statuses: readonly string[], n: number) => statuses[n % statuses.length]!;
const RUN_STATUSES = ["completed", "running", "failed", "queued", "waiting", "cancelled"];
const LIVE_STATUSES = ["completed", "pending", "running", "failed", "waiting", "starting"];
const CHECKPOINT_STATUSES = ["ready", "pending", "missing", "capturing", "error"];

/** Two threads of runs, nodes, attempts, subagents, turns, messages and checkpoints. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const run = (statement: string) => sql.unsafe(statement);
  for (const [t, thread] of [THREAD, OTHER].entries()) {
    for (let r = 0; r < RUNS; r += 1) {
      const runId = `run:${t}:${r}`;
      const root = `node:${t}:${r}:root`;
      const at = `2026-01-01T00:${String(r).padStart(2, "0")}:00.000Z`;
      yield* run(`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('${runId}', '${thread}', ${r}, 'codex', '${statusOf(RUN_STATUSES, r * 7 + t)}',
          '${at}', json_object('rootNodeId', '${root}', 'id', '${runId}'))`);
      yield* run(`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
         provider_thread_id, status, payload_json)
        VALUES ('attempt:${t}:${r}', '${thread}', '${runId}', 0, '${root}:attempt', 'codex',
          'pt:${t}', '${statusOf(LIVE_STATUSES, r * 5 + t)}', json_object('a', 'attempt:${t}:${r}'))`);
      for (let n = 0; n < 4; n += 1) {
        const node = n === 0 ? root : `node:${t}:${r}:${n}`;
        const parent = n === 0 ? null : n === 1 ? root : `node:${t}:${r}:${n - 1}`;
        yield* run(`INSERT INTO orchestration_v2_projection_nodes
          (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json)
          VALUES ('${node}', '${thread}', '${runId}', ${parent === null ? "NULL" : `'${parent}'`},
            '${root}', '${n === 0 ? "root_turn" : "tool"}',
            '${statusOf(LIVE_STATUSES, r * 3 + n + t)}', '{}')`);
      }
      yield* run(`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
         payload_json)
        VALUES ('subagent:${t}:${r}', '${thread}', ${r % 3 === 0 ? "NULL" : `'${runId}'`}, 'node:${t}:${r}:2', 'codex',
          'tool', '${statusOf(LIVE_STATUSES, r * 11 + t)}', '${at}', json_object('s', 'subagent:${t}:${r}'))`);
      yield* run(`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
        VALUES ('turn:${t}:${r}', '${thread}', 'pt:${t}', 'node:${t}:${r}:3', ${r},
          '${statusOf(LIVE_STATUSES, r * 13 + t)}', json_object('p', 'turn:${t}:${r}'))`);
      for (let m = 0; m < 3; m += 1) {
        yield* run(`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('message:${t}:${r}:${m}', '${thread}', ${m === 2 ? "NULL" : `'${runId}'`},
            'assistant', 0, '${at}', '${at}', json_object('m', 'message:${t}:${r}:${m}'))`);
      }
      yield* run(`INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, run_id, node_id, ordinal_within_scope, status,
         captured_at, payload_json)
        VALUES ('checkpoint:${t}:${r}', '${thread}', 'scope:${t}', ${r % 4 === 0 ? "NULL" : `'${runId}'`},
          'node:${t}:${r}:1', ${r}, '${statusOf(CHECKPOINT_STATUSES, r * 3 + t)}', '${at}',
          json_object('c', 'checkpoint:${t}:${r}'))`);
    }
    yield* run(`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request:${t}', '${thread}', 'node:${t}:7:3', 'approval', 'pending',
        '2026-01-01T00:00:00.000Z', '{}')`);
  }
});

/** Id lists that mix this thread's rows, the other thread's and ids that match nothing. */
const cohorts = () => {
  const list = (ids: readonly string[]) => JSON.stringify(ids);
  const pick = (prefix: string, step: number, offset: number, suffix = "") =>
    Array.from({ length: Math.ceil(RUNS / step) }, (_, i) => i * step + offset)
      .filter((r) => r < RUNS)
      .flatMap((r) => [`${prefix}:0:${r}${suffix}`, `${prefix}:1:${r + 1}${suffix}`]);
  return [
    {
      nodes: list([]),
      runs: list([]),
      required: null,
      messages: list([]),
      checkpoints: list([]),
      turns: list([]),
    },
    {
      nodes: list([...pick("node", 9, 2, ":3"), "node:none"]),
      runs: list([...pick("run", 7, 1), "run:none"]),
      required: "run:0:30",
      messages: list([...pick("message", 5, 0, ":2"), "message:none"]),
      checkpoints: list([...pick("checkpoint", 6, 3), "checkpoint:none"]),
      turns: list([...pick("turn", 8, 2), "turn:none"]),
    },
    {
      nodes: list(pick("node", 4, 1, ":1")),
      runs: list(pick("run", 3, 0)),
      required: "run:1:5",
      messages: list(pick("message", 2, 1, ":0")),
      checkpoints: list(pick("checkpoint", 2, 0)),
      turns: list(pick("turn", 3, 1)),
    },
  ];
};

/** Binds a captured statement's "?" placeholders, in order, to these values. */
const bindInOrder = (statement: string, values: readonly unknown[]) => {
  assert.equal(statement.split("?").length - 1, values.length, "placeholder count");
  return values;
};

const explain = (sql: SqlClient.SqlClient, statement: string, params: readonly unknown[]) =>
  sql
    .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, params)
    .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

it.layer(layerTest)("bounded snapshot reads", (it) => {
  it.effect("return the rows the previous statements returned, by index seeks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createThread;
      const captured = yield* captureWindowStatements;
      yield* seed;
      const values = (rows: readonly object[]) =>
        rows.map((row) => Object.values(row)[0] as string);

      for (const cohort of cohorts()) {
        const t = THREAD as string;
        // Each placeholder in the order ProjectionStore interpolates it.
        const retainedParams = bindInOrder(captured.retained, [
          cohort.nodes,
          t,
          t,
          cohort.runs,
          t,
          cohort.required,
          t,
          t,
          cohort.runs,
          t,
          cohort.required,
          t,
          t,
          t,
          t,
          t,
        ]);
        const retained = values(
          yield* sql.unsafe(`SELECT * FROM (${captured.retained}) ORDER BY 1`, retainedParams),
        );
        const previousRetained = values(
          yield* sql.unsafe(PREVIOUS_RETAINED, [cohort.nodes, t, cohort.runs, cohort.required]),
        );
        assert.deepEqual(retained, previousRetained);
        assert.isAbove(previousRetained.length, 0);

        const messageParams = bindInOrder(captured.messages, [t, cohort.messages, t]);
        const messages = values(yield* sql.unsafe(captured.messages, messageParams));
        assert.deepEqual(
          messages,
          values(yield* sql.unsafe(PREVIOUS_MESSAGES, [t, cohort.messages])),
        );
        assert.isAbove(messages.length, 0);

        const checkpointParams = bindInOrder(captured.checkpoints, [
          t,
          t,
          cohort.checkpoints,
          cohort.runs,
          cohort.nodes,
        ]);
        const checkpoints = values(yield* sql.unsafe(captured.checkpoints, checkpointParams));
        assert.deepEqual(
          checkpoints,
          values(
            yield* sql.unsafe(PREVIOUS_CHECKPOINTS, [
              t,
              cohort.checkpoints,
              cohort.runs,
              cohort.nodes,
            ]),
          ),
        );
        assert.isAbove(checkpoints.length, 0);

        for (const [label, statement, params, previous, previousParams] of [
          [
            "runs",
            captured.runs,
            [t, t, cohort.runs, cohort.required],
            PREVIOUS_RUNS,
            [t, cohort.runs, cohort.required],
          ],
          ["attempts", captured.attempts, [t, t, cohort.runs], PREVIOUS_ATTEMPTS, [t, cohort.runs]],
          [
            "subagents",
            captured.subagents,
            [t, t, cohort.runs, cohort.nodes],
            PREVIOUS_SUBAGENTS,
            [t, cohort.runs, cohort.nodes],
          ],
          [
            "turns",
            captured.turns,
            [t, t, cohort.turns, cohort.nodes],
            PREVIOUS_TURNS,
            [t, cohort.turns, cohort.nodes],
          ],
        ] as const) {
          const rows = values(yield* sql.unsafe(statement, bindInOrder(statement, params)));
          assert.deepEqual(rows, values(yield* sql.unsafe(previous, previousParams)), label);
          assert.isAbove(rows.length, 0, label);
        }
      }

      // No read walks a whole thread's rows of these tables through its thread index, also
      // with the statistics a long-lived database has.
      yield* sql.unsafe("ANALYZE");
      const cohort = cohorts()[1]!;
      const t = THREAD as string;
      const plans = [
        ...(yield* explain(sql, captured.retained, [
          cohort.nodes,
          t,
          t,
          cohort.runs,
          t,
          cohort.required,
          t,
          t,
          cohort.runs,
          t,
          cohort.required,
          t,
          t,
          t,
          t,
          t,
        ])),
        ...(yield* explain(sql, captured.messages, [t, cohort.messages, t])),
        ...(yield* explain(sql, captured.runs, [t, t, cohort.runs, cohort.required])),
        ...(yield* explain(sql, captured.attempts, [t, t, cohort.runs])),
        ...(yield* explain(sql, captured.subagents, [t, t, cohort.runs, cohort.nodes])),
        ...(yield* explain(sql, captured.turns, [t, t, cohort.turns, cohort.nodes])),
        ...(yield* explain(sql, captured.checkpoints, [
          t,
          t,
          cohort.checkpoints,
          cohort.runs,
          cohort.nodes,
        ])),
      ];
      assert.isFalse(
        plans.some(
          (line) =>
            line.includes(
              "USING INDEX orchestration_v2_projection_runs_thread_ordinal_idx (thread_id=?)",
            ) ||
            line.includes(
              "USING INDEX orchestration_v2_projection_messages_thread_created_idx (thread_id=?)",
            ),
        ),
        `runs and messages are read by seeks:\n${plans.join("\n")}`,
      );
      for (const table of ["run_attempts", "subagents", "provider_turns", "checkpoints"]) {
        // The thread indexes that walk every row of a thread for these tables.
        assert.isFalse(
          plans.some((line) =>
            line.includes(
              `USING INDEX orchestration_v2_projection_${table}_thread_idx (thread_id=?)`,
            ),
          ),
          `${table} is read by seeks:\n${plans.join("\n")}`,
        );
      }
      for (const index of [
        "orchestration_v2_projection_run_attempts_live_idx",
        "orchestration_v2_projection_subagents_live_idx",
        "orchestration_v2_projection_provider_turns_live_idx",
        "orchestration_v2_projection_checkpoints_live_idx",
        "orchestration_v2_projection_checkpoints_run_idx",
        "orchestration_v2_projection_checkpoints_node_idx",
        "orchestration_v2_projection_messages_run_idx",
        "orchestration_v2_projection_subagents_run_idx",
        "orchestration_v2_projection_provider_turns_node_idx",
      ]) {
        assert.isTrue(
          plans.some((line) => line.includes(index)),
          `${index} is used:\n${plans.join("\n")}`,
        );
      }
    }),
  );
});
