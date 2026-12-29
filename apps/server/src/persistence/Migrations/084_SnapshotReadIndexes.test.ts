import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import Migration0084 from "./084_SnapshotReadIndexes.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

const LIVE = "status IN ('pending','starting','running','waiting')";
/** Each index, its table and columns, the read it serves, and the rows that read finds. */
const INDEXES: Record<string, readonly [string, readonly string[], string, number]> = {
  orchestration_v2_projection_run_attempts_live_idx: [
    "run_attempts",
    ["thread_id"],
    `thread_id = 't1' AND ${LIVE}`,
    1,
  ],
  orchestration_v2_projection_subagents_live_idx: [
    "subagents",
    ["thread_id"],
    `thread_id = 't1' AND ${LIVE}`,
    1,
  ],
  orchestration_v2_projection_provider_turns_live_idx: [
    "provider_turns",
    ["thread_id"],
    "thread_id = 't1' AND status IN ('starting','running','waiting')",
    1,
  ],
  orchestration_v2_projection_subagents_run_idx: ["subagents", ["run_id"], "run_id = 'r1'", 1],
  orchestration_v2_projection_provider_turns_node_idx: [
    "provider_turns",
    ["node_id"],
    "node_id = 'n2'",
    1,
  ],
  orchestration_v2_projection_checkpoints_live_idx: [
    "checkpoints",
    ["thread_id"],
    "thread_id = 't1' AND status IN ('pending','capturing')",
    1,
  ],
  orchestration_v2_projection_checkpoints_run_idx: ["checkpoints", ["run_id"], "run_id = 'r1'", 1],
  orchestration_v2_projection_checkpoints_node_idx: [
    "checkpoints",
    ["node_id"],
    "node_id = 'n1'",
    1,
  ],
};

layer("084_SnapshotReadIndexes", (it) => {
  it.effect("adds the snapshot read indexes over populated tables and keeps every row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 83 });

      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id,
         status, payload_json)
        VALUES ('a1', 't1', 'r1', 0, 'n1', 'codex', 'p1', 'running', '{}'),
               ('a2', 't1', 'r2', 0, 'n2', 'codex', 'p1', 'completed', 'not json')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
         payload_json)
        VALUES ('s1', 't1', 'r1', 'n1', 'codex', 'tool', 'running', '2026-12-29T00:00:00Z', '{}'),
               ('s2', 't1', NULL, 'n2', 'codex', 'tool', 'completed', '2026-12-29T00:00:00Z', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
        VALUES ('pt1', 't1', 'p1', 'n1', 0, 'running', '{}'),
               ('pt2', 't1', 'p1', 'n2', 1, 'completed', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, run_id, node_id, ordinal_within_scope, status,
         captured_at, payload_json)
        VALUES ('c1', 't1', 'sc', 'r1', 'n1', 0, 'pending', '2026-12-29T00:00:00Z', '{}'),
               ('c2', 't1', 'sc', NULL, 'n2', 1, 'ready', '2026-12-29T00:00:00Z', '{}')`;

      yield* runMigrations({ toMigrationInclusive: 84 });
      // Idempotent on re-run.
      yield* Migration0084;

      for (const table of ["run_attempts", "subagents", "provider_turns", "checkpoints"]) {
        const rows = yield* sql<{ readonly count: number }>`
          SELECT count(*) AS count FROM ${sql(`orchestration_v2_projection_${table}`)}`;
        assert.equal(rows[0]!.count, 2, table);
      }
      for (const [name, [table, columns, where, expected]] of Object.entries(INDEXES)) {
        const cols = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_index_info(${name}) ORDER BY seqno`;
        assert.deepStrictEqual(
          cols.map((col) => col.name),
          columns,
          name,
        );
        const from = `FROM orchestration_v2_projection_${table} INDEXED BY ${name} WHERE ${where}`;
        const found = yield* sql.unsafe<{ readonly count: number }>(
          `SELECT count(*) AS count ${from}`,
        );
        assert.equal(found[0]!.count, expected, name);
      }
    }),
  );
});
