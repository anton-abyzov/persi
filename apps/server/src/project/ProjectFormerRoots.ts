/**
 * The folders a project had before its current one, read from its event
 * history (`project.created` and `project.meta-updated` carry
 * `workspaceRoot`). Restore uses them to find the repository that owns a
 * thread's worktree after the project folder changed.
 *
 * Read-only, and never fails: without a database, or when the history can't
 * be read, the answer is no former folders.
 *
 * @module ProjectFormerRoots
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

export type ReadFormerRoots = (input: {
  readonly projectId: string;
  /** Left out of the answer; null leaves nothing out. */
  readonly currentRoot: string | null;
}) => Effect.Effect<ReadonlyArray<string>>;

/** Past folders of one project, newest first, each once. */
const formerRoots = (sql: SqlClient.SqlClient): ReadFormerRoots =>
  Effect.fn("ProjectFormerRoots.read")(function* (input) {
    const rows = yield* sql<{ readonly root: string }>`
      SELECT json_extract(payload_json, '$.workspaceRoot') AS root
      FROM orchestration_events
      WHERE aggregate_kind = 'project'
        AND stream_id = ${input.projectId}
        AND event_type IN ('project.created', 'project.meta-updated')
        AND json_type(payload_json, '$.workspaceRoot') = 'text'
      ORDER BY sequence DESC
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("could not read the project's former folders", { cause }).pipe(
          Effect.as([] as ReadonlyArray<{ readonly root: string }>),
        ),
      ),
    );
    const seen = new Set<string>(input.currentRoot === null ? [] : [input.currentRoot]);
    const roots: Array<string> = [];
    for (const { root } of rows) {
      if (typeof root !== "string" || root === "" || seen.has(root)) continue;
      seen.add(root);
      roots.push(root);
    }
    return roots;
  });

/**
 * A reader bound to the database the caller's layer was built with. Services
 * call it once while they are made, so it adds no requirement to their layer.
 */
export const makeReader: Effect.Effect<ReadFormerRoots> = Effect.map(
  Effect.serviceOption(SqlClient.SqlClient),
  (sql): ReadFormerRoots =>
    Option.isSome(sql) ? formerRoots(sql.value) : () => Effect.succeed([]),
);
