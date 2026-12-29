import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import migrate from "./083_ContextHandoffPayloadParts.ts";

const HASH = "a".repeat(64);

it.effect.each([false, true])(
  "creates the parts table twice and keeps every existing object and row (schema 82: %s)",
  (current) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (current) yield* runMigrations({ toMigrationInclusive: 82 });
      const schema = sql`SELECT * FROM sqlite_schema ORDER BY name`;
      const before = yield* schema;
      const events = current
        ? sql`SELECT COUNT(*) AS n FROM orchestration_events`
        : Effect.succeed([{ n: 0 }]);
      const eventsBefore = yield* events;
      yield* migrate;
      const after = yield* schema;
      expect(after).toEqual(expect.arrayContaining([...before]));
      expect(after.length - before.length).toBe(2);
      expect(yield* events).toEqual(eventsBefore);
      expect(
        (yield* sql`SELECT name FROM pragma_table_info('context_handoff_payload_parts') ORDER BY cid`).map(
          (r) => r.name,
        ),
      ).toEqual(["hash", "body", "byte_length"]);
      yield* sql`INSERT INTO context_handoff_payload_parts (hash, body, byte_length) VALUES (${HASH}, '["a"]', 5)`;
      expect(
        yield* Effect.exit(
          sql`INSERT INTO context_handoff_payload_parts (hash, body, byte_length) VALUES ('short', '[]', 2)`,
        ),
      ).toMatchObject({ _tag: "Failure" });
      yield* migrate;
      expect(yield* schema).toEqual(after);
      expect(yield* sql`SELECT hash, body, byte_length FROM context_handoff_payload_parts`).toEqual(
        [{ hash: HASH, body: '["a"]', byte_length: 5 }],
      );
      if (current)
        expect(yield* runMigrations({ toMigrationInclusive: 83 })).toEqual([
          [83, "ContextHandoffPayloadParts"],
        ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
