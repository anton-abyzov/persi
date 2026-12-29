import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Side table for the id lists of `context-handoff.updated` events, each list
 * stored once under the SHA-256 of its JSON text (contextHandoffPayloadParts.ts).
 * Only creates the table: no existing event is rewritten. A rowid table,
 * because a part can be over a megabyte. Keep the text equal to
 * PAYLOAD_PARTS_TABLE_SQL.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS context_handoff_payload_parts (
    hash TEXT PRIMARY KEY NOT NULL CHECK (length(hash) = 64),
    body TEXT NOT NULL,
    byte_length INTEGER NOT NULL
  )`;
});
