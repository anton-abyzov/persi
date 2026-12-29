// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite is the database driver, as in nodeSqliteClient.
/**
 * Proves a `db compact-copy` output equal to its input before it is published.
 *
 * Runs on the finished output with the input attached read-only as `src`:
 * - `PRAGMA integrity_check` is ok;
 * - the schema is the input's, plus the parts table when the input had none;
 * - every table has the same row count (the migration history may gain the
 *   parts migration, see `CopyPlan.recordsPartsMigration`), and every row matches its input row
 *   (same rowid, or the same primary key in a WITHOUT ROWID table) in every
 *   column: same type, same value, same bytes;
 * - every event matches, its payload compared after both sides are inflated;
 * - every part's hash is the SHA-256 of its body, and every stored-once event
 *   finds its parts.
 *
 * Rows are matched through a keyed join, never `EXCEPT`, which would need
 * temporary storage the size of each table.
 *
 * @module databaseCompactCopyVerify
 */
import type * as NodeSqlite from "node:sqlite";

import { sha256 } from "../nodeCrypto.ts";
import {
  inflateHandoffPayloadSql,
  PAYLOAD_PARTS_MIGRATION,
  PAYLOAD_PARTS_TABLE,
  PAYLOAD_PARTS_TABLE_SQL,
} from "./contextHandoffPayloadParts.ts";
import {
  type CopyPlan,
  type CopyTable,
  EVENTS_TABLE,
  MIGRATIONS_TABLE,
  quoteName,
} from "./databaseCompactCopySchema.ts";

/** The output differs from the input or fails a check. */
export class CompactCopyMismatch extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactCopyMismatch";
  }
}

export interface CompactCopyVerification {
  readonly integrityCheck: "ok";
  readonly tablesChecked: number;
  readonly rowsChecked: number;
  readonly eventsChecked: number;
  readonly storedOnceEvents: number;
  readonly partsChecked: number;
}

const count = (db: NodeSqlite.DatabaseSync, sql: string): number =>
  Number(Object.values(db.prepare(sql).get() ?? {})[0]);

/** True when the two cells hold the same type, value and bytes. */
const sameCell = (left: string, right: string) =>
  `(typeof(${left}) = typeof(${right}) AND ${left} IS ${right} AND CAST(${left} AS BLOB) IS CAST(${right} AS BLOB))`;

const internalTables = (plan: CopyPlan): ReadonlyArray<CopyTable> => [
  ...(plan.hasSequence
    ? [
        {
          name: "sqlite_sequence",
          sql: "",
          withoutRowid: false,
          columns: ["name", "seq"],
          primaryKey: [],
        },
      ]
    : []),
  ...(plan.hasStat1
    ? [
        {
          name: "sqlite_stat1",
          sql: "",
          withoutRowid: false,
          columns: ["tbl", "idx", "stat"],
          primaryKey: [],
        },
      ]
    : []),
];

const schemaRows = (db: NodeSqlite.DatabaseSync, schema: string) =>
  (
    db.prepare(`SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema`).all() as Array<{
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }>
  ).map((row) => JSON.stringify([row.type, row.name, row.tbl_name, row.sql]));

/** Rows of `table` in the output that equal their input row; with `payload`, that column is compared as given. */
function matchingRows(
  db: NodeSqlite.DatabaseSync,
  table: CopyTable,
  payload?: { readonly column: string; readonly output: string; readonly input: string },
): number {
  const name = quoteName(table.name);
  const key = table.withoutRowid
    ? table.primaryKey
        .map((column) => `a.${quoteName(column)} = b.${quoteName(column)}`)
        .join(" AND ")
    : "a.rowid = b.rowid";
  const cells = table.columns.map((column) =>
    payload !== undefined && column === payload.column
      ? // Each side is inflated once per row: type of the stored cells, bytes of the put-back text.
        `(typeof(a.${quoteName(column)}) = typeof(b.${quoteName(column)}) AND CAST(${payload.output} AS BLOB) IS CAST(${payload.input} AS BLOB))`
      : sameCell(`a.${quoteName(column)}`, `b.${quoteName(column)}`),
  );
  return count(
    db,
    `SELECT COUNT(*) FROM main.${name} AS a JOIN src.${name} AS b ON ${key}
     WHERE ${cells.length === 0 ? "1" : cells.join(" AND ")}`,
  );
}

export function verifyCompactCopy(
  db: NodeSqlite.DatabaseSync,
  plan: CopyPlan,
  expectedStoredOnce: number,
): CompactCopyVerification {
  const integrity = (
    db.prepare("PRAGMA main.integrity_check").all() as Array<Record<string, unknown>>
  )
    .map((row) => String(Object.values(row)[0]))
    .join("; ");
  if (integrity !== "ok") {
    throw new CompactCopyMismatch(
      `The output failed PRAGMA integrity_check: ${integrity.slice(0, 2000)}`,
    );
  }

  const inputSchema = schemaRows(db, "src");
  const outputSchema = new Set(schemaRows(db, "main"));
  const expectedSchema = new Set(inputSchema);
  if (!plan.hasParts) {
    expectedSchema.add(
      JSON.stringify([
        "table",
        PAYLOAD_PARTS_TABLE,
        PAYLOAD_PARTS_TABLE,
        PAYLOAD_PARTS_TABLE_SQL.replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE"),
      ]),
    );
    expectedSchema.add(
      JSON.stringify([
        "index",
        `sqlite_autoindex_${PAYLOAD_PARTS_TABLE}_1`,
        PAYLOAD_PARTS_TABLE,
        null,
      ]),
    );
  }
  const missing = [...expectedSchema].filter((row) => !outputSchema.has(row));
  const extra = [...outputSchema].filter((row) => !expectedSchema.has(row));
  if (missing.length > 0 || extra.length > 0) {
    throw new CompactCopyMismatch(
      `The output schema differs from the input: missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"}.`,
    );
  }
  for (const pragma of ["page_size", "auto_vacuum", "user_version", "application_id", "encoding"]) {
    const output = String(Object.values(db.prepare(`PRAGMA main.${pragma}`).get() ?? {})[0]);
    const input = String(Object.values(db.prepare(`PRAGMA src.${pragma}`).get() ?? {})[0]);
    if (output !== input) {
      throw new CompactCopyMismatch(
        `The output's ${pragma} is ${output}; the input's is ${input}.`,
      );
    }
  }

  let rowsChecked = 0;
  let tablesChecked = 0;
  let eventsChecked = 0;
  for (const table of [...plan.tables, ...internalTables(plan)]) {
    const name = quoteName(table.name);
    const inputRows = count(db, `SELECT COUNT(*) FROM src.${name}`);
    const outputRows = count(db, `SELECT COUNT(*) FROM main.${name}`);
    if (table.name === PAYLOAD_PARTS_TABLE) {
      // The input's parts are kept as they were; this copy may add more after them.
      const kept = matchingRows(db, table);
      if (kept !== inputRows || outputRows < inputRows) {
        throw new CompactCopyMismatch(
          `${table.name}: ${inputRows - kept} of the input's ${inputRows} rows differ in the output.`,
        );
      }
    } else if (table.name === EVENTS_TABLE) {
      const inflate = (schema: string, alias: string, hasParts: boolean) =>
        hasParts
          ? inflateHandoffPayloadSql({
              payload: `${alias}.payload_json`,
              eventType: `${alias}.event_type`,
              partsTable: `${schema}.${quoteName(PAYLOAD_PARTS_TABLE)}`,
            })
          : `${alias}.payload_json`;
      const matched = matchingRows(db, table, {
        column: "payload_json",
        output: `(${inflate("main", "a", true)})`,
        input: `(${inflate("src", "b", plan.hasParts)})`,
      });
      if (inputRows !== outputRows || matched !== inputRows) {
        throw new CompactCopyMismatch(
          `${table.name}: ${inputRows - matched} of ${inputRows} events differ after their payloads are put back (the output has ${outputRows}).`,
        );
      }
      eventsChecked = matched;
    } else if (table.name === MIGRATIONS_TABLE && plan.recordsPartsMigration) {
      // Every input row is kept, and the parts migration is the one row added.
      const matched = matchingRows(db, table);
      const added = count(
        db,
        `SELECT COUNT(*) FROM main.${name} AS a
         WHERE a.migration_id = ${PAYLOAD_PARTS_MIGRATION.id} AND a.name = '${PAYLOAD_PARTS_MIGRATION.name}'
           AND NOT EXISTS (SELECT 1 FROM src.${name} AS b WHERE b.migration_id = a.migration_id)`,
      );
      if (matched !== inputRows || outputRows !== inputRows + 1 || added !== 1) {
        throw new CompactCopyMismatch(
          `${table.name}: the output should keep the input's ${inputRows} rows and add migration ${PAYLOAD_PARTS_MIGRATION.id}; it keeps ${matched} of ${outputRows}.`,
        );
      }
    } else {
      const matched = matchingRows(db, table);
      if (inputRows !== outputRows || matched !== inputRows) {
        throw new CompactCopyMismatch(
          `${table.name}: ${inputRows - matched} of ${inputRows} rows differ in the output (the output has ${outputRows}).`,
        );
      }
    }
    rowsChecked += inputRows;
    tablesChecked += 1;
  }

  const parts = db
    .prepare(`SELECT hash, body, byte_length FROM main.${quoteName(PAYLOAD_PARTS_TABLE)}`)
    .iterate() as Iterable<{ hash: string; body: string; byte_length: number }>;
  let partsChecked = 0;
  for (const part of parts) {
    if (
      sha256([part.body], "hex") !== part.hash ||
      Buffer.byteLength(part.body) !== part.byte_length
    ) {
      throw new CompactCopyMismatch(
        `The output's part ${part.hash} does not match its hash or length.`,
      );
    }
    partsChecked += 1;
  }
  const storedOnce = count(
    db,
    `SELECT COUNT(*) FROM main.${quoteName(EVENTS_TABLE)}
     WHERE event_type = 'context-handoff.updated' AND instr(payload_json, '"_storedParts"') > 0
       AND json_type(payload_json, '$._storedParts') = 'object'`,
  );
  const inputStoredOnce = plan.hasParts
    ? count(
        db,
        `SELECT COUNT(*) FROM src.${quoteName(EVENTS_TABLE)}
         WHERE event_type = 'context-handoff.updated' AND instr(payload_json, '"_storedParts"') > 0
           AND json_type(payload_json, '$._storedParts') = 'object'`,
      )
    : 0;
  if (storedOnce !== expectedStoredOnce + inputStoredOnce) {
    throw new CompactCopyMismatch(
      `The output stores ${storedOnce} handoff events once; ${expectedStoredOnce + inputStoredOnce} were expected.`,
    );
  }
  return {
    integrityCheck: "ok",
    tablesChecked,
    rowsChecked,
    eventsChecked,
    storedOnceEvents: storedOnce,
    partsChecked,
  };
}
