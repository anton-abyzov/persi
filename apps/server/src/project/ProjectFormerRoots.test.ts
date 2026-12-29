import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectFormerRoots from "./ProjectFormerRoots.ts";

const insertEvent = Effect.fn(function* (input: {
  readonly id: string;
  readonly kind?: string;
  readonly streamId: string;
  readonly version: number;
  readonly type: string;
  readonly payload: unknown;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      actor_kind, payload_json, metadata_json
    ) VALUES (
      ${input.id}, ${input.kind ?? "project"}, ${input.streamId}, ${input.version}, ${input.type},
      '2026-11-28T08:05:58.000Z', 'client', ${JSON.stringify(input.payload)}, '{}'
    )
  `;
});

describe("ProjectFormerRoots", () => {
  it.layer(Layer.fresh(SqlitePersistence.layerMemory))((it) => {
    it.effect("lists the folders a project had before, newest first, without the current one", () =>
      Effect.gen(function* () {
        const events = [
          ["project.created", { projectId: "p", workspaceRoot: "/a/specweave" }],
          ["project.meta-updated", { projectId: "p", title: "Renamed" }],
          ["project.meta-updated", { projectId: "p", workspaceRoot: "/b/specweave" }],
          ["project.meta-updated", { projectId: "p", workspaceRoot: null }],
          ["project.meta-updated", { projectId: "p", workspaceRoot: "/a/specweave" }],
          ["project.meta-updated", { projectId: "p", workspaceRoot: "/c/umb" }],
        ] as const;
        for (const [index, [type, payload]] of events.entries())
          yield* insertEvent({ id: `e${index}`, streamId: "p", version: index, type, payload });
        // Another project and a thread stream with the same id stay out.
        yield* insertEvent({
          id: "other",
          streamId: "q",
          version: 0,
          type: "project.created",
          payload: { projectId: "q", workspaceRoot: "/q" },
        });
        yield* insertEvent({
          id: "thread",
          kind: "thread",
          streamId: "p",
          version: 0,
          type: "thread.created",
          payload: { workspaceRoot: "/thread" },
        });

        const read = yield* ProjectFormerRoots.makeReader;
        expect(yield* read({ projectId: "p", currentRoot: "/c/umb" })).toEqual([
          "/a/specweave",
          "/b/specweave",
        ]);
        expect(yield* read({ projectId: "p", currentRoot: null })).toEqual([
          "/c/umb",
          "/a/specweave",
          "/b/specweave",
        ]);
        expect(yield* read({ projectId: "missing", currentRoot: null })).toEqual([]);
      }),
    );
  });

  it.effect("answers none when the history can't be read", () =>
    Effect.gen(function* () {
      // A database without the events table.
      const read = yield* ProjectFormerRoots.makeReader.pipe(
        Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
      expect(yield* read({ projectId: "p", currentRoot: null })).toEqual([]);
      // No database at all.
      const none = yield* ProjectFormerRoots.makeReader;
      expect(yield* none({ projectId: "p", currentRoot: null })).toEqual([]);
    }),
  );
});
