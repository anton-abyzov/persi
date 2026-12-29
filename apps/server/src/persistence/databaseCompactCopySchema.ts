// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite is the database driver, as in nodeSqliteClient.
/**
 * What `db compact-copy` reads from its input before it writes anything: the
 * schema it can copy exactly, and the handoff payload lists it can store once.
 *
 * Anything it does not understand refuses the copy: virtual tables and their
 * shadow tables, generated or hidden columns, an internal table other than
 * `sqlite_sequence` and `sqlite_stat1`, a column that hides the rowid, an
 * encoding other than UTF-8, or an object that is not a table, index,
 * trigger or view.
 *
 * @module databaseCompactCopySchema
 */
import type * as NodeSqlite from "node:sqlite";

import {
  CONTEXT_HANDOFF_EVENT_TYPE,
  PAYLOAD_PARTS_MIGRATION,
  PAYLOAD_PARTS_TABLE,
  payloadPartOf,
  type StoredPartsMarker,
} from "./contextHandoffPayloadParts.ts";

export const EVENTS_TABLE = "orchestration_events";
export const MIGRATIONS_TABLE = "effect_sql_migrations";

/** The input cannot be copied as it is; nothing was written. */
export class CompactCopyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompactCopyRefused";
  }
}

export const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export interface CopyTable {
  readonly name: string;
  readonly sql: string;
  readonly withoutRowid: boolean;
  readonly columns: ReadonlyArray<string>;
  /** Primary key columns in key order; used to match rows of a WITHOUT ROWID table. */
  readonly primaryKey: ReadonlyArray<string>;
}

export interface CopySchemaObject {
  readonly type: "index" | "trigger" | "view";
  readonly name: string;
  readonly sql: string;
}

export interface CopyPlan {
  /** User tables in schema order, the internal ones left out. */
  readonly tables: ReadonlyArray<CopyTable>;
  /** Explicit indexes, then triggers, then views, each in schema order. */
  readonly objects: ReadonlyArray<CopySchemaObject>;
  readonly hasSequence: boolean;
  readonly hasStat1: boolean;
  readonly hasParts: boolean;
  /**
   * True when the input's migration history ends at the migration before the
   * parts table: the copy then records that migration in the output, so the
   * migration runner of an older build logs that the history diverges.
   */
  readonly recordsPartsMigration: boolean;
  readonly pageSize: number;
  readonly autoVacuum: number;
  readonly userVersion: number;
  readonly applicationId: number;
  readonly fileBytes: number;
  readonly freeListBytes: number;
}

const first = (row: unknown): unknown => Object.values((row ?? {}) as Record<string, unknown>)[0];
const pragmaNumber = (db: NodeSqlite.DatabaseSync, pragma: string): number =>
  Number(first(db.prepare(`PRAGMA ${pragma}`).get()));

const ALLOWED_INTERNAL_TABLES = new Set(["sqlite_sequence", "sqlite_stat1", "sqlite_schema"]);
const ROWID_NAMES = new Set(["rowid", "oid", "_rowid_"]);

/**
 * Whether the output must gain the parts migration's row. An input that has
 * the row keeps it. An input whose history ends just before it gets it, so
 * the output is what this build's migrations would have made. Any other
 * history is refused: recording the row there would make a newer build skip
 * the migrations in between, and leaving it out would let an older build open
 * the output without any sign.
 */
function readPartsMigration(db: NodeSqlite.DatabaseSync, tables: ReadonlyArray<CopyTable>) {
  const table = tables.find((candidate) => candidate.name === MIGRATIONS_TABLE);
  if (
    table === undefined ||
    table.withoutRowid ||
    !["migration_id", "name"].every((column) => table.columns.includes(column))
  ) {
    throw new CompactCopyRefused(
      `The input has no ${MIGRATIONS_TABLE} table with migration_id and name; it is not a Persi database.`,
    );
  }
  const recorded = db
    .prepare(`SELECT name FROM ${quoteName(MIGRATIONS_TABLE)} WHERE migration_id = ?`)
    .get(PAYLOAD_PARTS_MIGRATION.id) as { name: unknown } | undefined;
  if (recorded !== undefined) {
    if (recorded.name !== PAYLOAD_PARTS_MIGRATION.name) {
      throw new CompactCopyRefused(
        `The input records migration ${PAYLOAD_PARTS_MIGRATION.id} as ${String(recorded.name)}, not ${PAYLOAD_PARTS_MIGRATION.name}; it was written by another build.`,
      );
    }
    return false;
  }
  const latest = Number(
    first(db.prepare(`SELECT MAX(migration_id) FROM ${quoteName(MIGRATIONS_TABLE)}`).get()),
  );
  if (latest !== PAYLOAD_PARTS_MIGRATION.id - 1) {
    throw new CompactCopyRefused(
      `The input's migration history ends at ${latest}; the copy needs one that ends at ${PAYLOAD_PARTS_MIGRATION.id - 1} or records ${PAYLOAD_PARTS_MIGRATION.id}. Open a copy of it once with the current build, then compact that.`,
    );
  }
  return true;
}

/** Reads the input's schema and refuses what the copy could not reproduce exactly. */
export function readCopyPlan(db: NodeSqlite.DatabaseSync): CopyPlan {
  const encoding = String(first(db.prepare("PRAGMA encoding").get()));
  if (encoding !== "UTF-8") {
    throw new CompactCopyRefused(`The input is encoded as ${encoding}; only UTF-8 is copied.`);
  }
  const schema = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY rowid")
    .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
  for (const row of schema) {
    if (!["table", "index", "trigger", "view"].includes(row.type)) {
      throw new CompactCopyRefused(
        `The input has a schema object of unknown type ${row.type} (${row.name}).`,
      );
    }
  }
  const listed = db
    .prepare("SELECT name, type, wr FROM pragma_table_list WHERE schema = 'main'")
    .all() as Array<{ name: string; type: string; wr: number }>;
  const kinds = new Map(listed.map((row) => [row.name, row]));
  for (const row of listed) {
    if (row.type === "virtual" || row.type === "shadow") {
      throw new CompactCopyRefused(
        `The input has the ${row.type} table ${row.name}; virtual tables are not copied.`,
      );
    }
    if (
      row.name.startsWith("sqlite_") &&
      row.type === "table" &&
      !ALLOWED_INTERNAL_TABLES.has(row.name)
    ) {
      throw new CompactCopyRefused(
        `The input has the internal table ${row.name}, which is not copied.`,
      );
    }
  }
  const tables: Array<CopyTable> = [];
  for (const row of schema) {
    if (row.type !== "table" || row.name.startsWith("sqlite_")) continue;
    if (row.sql === null || /^\s*CREATE\s+VIRTUAL\b/i.test(row.sql)) {
      throw new CompactCopyRefused(
        `The input's table ${row.name} is virtual or has no definition.`,
      );
    }
    const kind = kinds.get(row.name);
    if (kind === undefined || kind.type !== "table") {
      throw new CompactCopyRefused(`The input's table ${row.name} is not an ordinary table.`);
    }
    const columns = db
      .prepare("SELECT name, hidden, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid")
      .all(row.name) as Array<{ name: string; hidden: number; pk: number }>;
    const withoutRowid = kind.wr === 1;
    for (const column of columns) {
      if (column.hidden !== 0) {
        throw new CompactCopyRefused(
          `The input's column ${row.name}.${column.name} is generated or hidden; it is not copied.`,
        );
      }
      if (!withoutRowid && ROWID_NAMES.has(column.name.toLowerCase())) {
        throw new CompactCopyRefused(
          `The input's column ${row.name}.${column.name} hides the rowid, which the copy keeps.`,
        );
      }
    }
    tables.push({
      name: row.name,
      sql: row.sql,
      withoutRowid,
      columns: columns.map((column) => column.name),
      primaryKey: columns
        .filter((column) => column.pk > 0)
        .toSorted((left, right) => left.pk - right.pk)
        .map((column) => column.name),
    });
  }
  const events = tables.find((table) => table.name === EVENTS_TABLE);
  if (
    events === undefined ||
    events.withoutRowid ||
    !["sequence", "event_type", "payload_json"].every((column) => events.columns.includes(column))
  ) {
    throw new CompactCopyRefused(
      `The input has no ${EVENTS_TABLE} table with sequence, event_type and payload_json; it is not a Persi database.`,
    );
  }
  const parts = tables.find((table) => table.name === PAYLOAD_PARTS_TABLE);
  if (parts !== undefined && parts.columns.join(",") !== "hash,body,byte_length") {
    throw new CompactCopyRefused(
      `The input's ${PAYLOAD_PARTS_TABLE} table has unexpected columns.`,
    );
  }
  const recordsPartsMigration = readPartsMigration(db, tables);
  const objects = (["index", "trigger", "view"] as const).flatMap((type) =>
    schema.flatMap((row) =>
      row.type === type && row.sql !== null ? [{ type, name: row.name, sql: row.sql }] : [],
    ),
  );
  const pageSize = pragmaNumber(db, "page_size");
  return {
    tables,
    objects,
    hasSequence: kinds.has("sqlite_sequence"),
    hasStat1: kinds.has("sqlite_stat1"),
    hasParts: parts !== undefined,
    recordsPartsMigration,
    pageSize,
    autoVacuum: pragmaNumber(db, "auto_vacuum"),
    userVersion: pragmaNumber(db, "user_version"),
    applicationId: pragmaNumber(db, "application_id"),
    fileBytes: pragmaNumber(db, "page_count") * pageSize,
    freeListBytes: pragmaNumber(db, "freelist_count") * pageSize,
  };
}

export interface NewPart {
  /** Row of the input event the list is read from again when the part is written. */
  readonly rowid: number;
  readonly key: "history" | "delivery";
  readonly byteLength: number;
}

export interface HandoffScan {
  readonly handoffEvents: number;
  /** Events this copy stores once, with the marker each one gets. */
  readonly markers: ReadonlyArray<readonly [rowid: number, marker: string]>;
  /** Handoff events the input already stores once; copied as they are. */
  readonly alreadyStoredOnce: number;
  /** Handoff events left whole: small lists, no lists, or text that is not compact JSON. */
  readonly leftWhole: number;
  readonly movedLists: number;
  readonly movedListBytes: number;
  /** Parts this copy adds, by hash; parts the input already has are not repeated. */
  readonly newParts: ReadonlyMap<string, NewPart>;
  readonly newPartBytes: number;
  /** Bytes the stored-once events save, net of the markers they gain. */
  readonly savedBytes: number;
}

/**
 * Reads every handoff event of the input once, one row at a time, and hashes
 * its lists in JavaScript. A row is stored once only when its text is the
 * compact JSON SQLite would write (`json(p) = p`): then putting the lists back
 * gives the same bytes. The lists are read through `json_extract`, which
 * returns their text as it appears in such a payload.
 */
export function scanHandoffEvents(
  db: NodeSqlite.DatabaseSync,
  plan: CopyPlan,
  schemaName = "main",
): HandoffScan {
  const events = `${schemaName}.${quoteName(EVENTS_TABLE)}`;
  const rows = db
    .prepare(
      `SELECT rowid AS rid,
        length(CAST(payload_json AS BLOB)) AS bytes,
        CASE WHEN json_valid(payload_json) THEN json(payload_json) = payload_json ELSE 0 END AS compact,
        CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$._storedParts') END AS marker,
        CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.history.omittedItemIds') = 'array'
          THEN json_extract(payload_json, '$.history.omittedItemIds') END AS history,
        CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.delivery.omittedItemIds') = 'array'
          THEN json_extract(payload_json, '$.delivery.omittedItemIds') END AS delivery
      FROM ${events} WHERE event_type = ?`,
    )
    .iterate(CONTEXT_HANDOFF_EVENT_TYPE) as Iterable<{
    rid: number;
    bytes: number;
    compact: number;
    marker: string | null;
    history: string | null;
    delivery: string | null;
  }>;
  const existingPart = plan.hasParts
    ? db.prepare(
        `SELECT 1 AS found FROM ${schemaName}.${quoteName(PAYLOAD_PARTS_TABLE)} WHERE hash = ?`,
      )
    : undefined;
  const markers: Array<readonly [number, string]> = [];
  const newParts = new Map<string, NewPart>();
  const knownParts = new Set<string>();
  let handoffEvents = 0;
  let alreadyStoredOnce = 0;
  let leftWhole = 0;
  let movedLists = 0;
  let movedListBytes = 0;
  let newPartBytes = 0;
  let savedBytes = 0;
  for (const row of rows) {
    handoffEvents += 1;
    if (row.marker !== null) {
      alreadyStoredOnce += 1;
      continue;
    }
    const history =
      row.compact === 1 && row.history !== null ? payloadPartOf(row.history) : undefined;
    const delivery =
      row.compact === 1 && row.delivery !== null ? payloadPartOf(row.delivery) : undefined;
    if (history === undefined && delivery === undefined) {
      leftWhole += 1;
      continue;
    }
    const marker: StoredPartsMarker = {
      v: 1,
      ...(history === undefined ? {} : { history: history.hash }),
      ...(delivery === undefined ? {} : { delivery: delivery.hash }),
    };
    const markerJson = JSON.stringify(marker);
    markers.push([row.rid, markerJson]);
    // `,"_storedParts":` plus the marker is added; each moved list becomes `[]`.
    savedBytes -= markerJson.length + 16;
    for (const [key, part] of [
      ["history", history],
      ["delivery", delivery],
    ] as const) {
      if (part === undefined) continue;
      movedLists += 1;
      movedListBytes += part.byteLength;
      savedBytes += part.byteLength - 2;
      if (knownParts.has(part.hash)) continue;
      knownParts.add(part.hash);
      if (existingPart?.get(part.hash) !== undefined) continue;
      newParts.set(part.hash, { rowid: row.rid, key, byteLength: part.byteLength });
      newPartBytes += part.byteLength;
    }
  }
  return {
    handoffEvents,
    markers,
    alreadyStoredOnce,
    leftWhole,
    movedLists,
    movedListBytes,
    newParts,
    newPartBytes,
    savedBytes,
  };
}

/**
 * Bytes the copy is expected to take: the input's pages less its free list
 * and the bytes saved, plus the new parts and an eighth of them for their
 * pages and keys. Copied tables are packed tighter than the input, so this
 * is an upper estimate.
 */
export const estimateOutputBytes = (plan: CopyPlan, scan: HandoffScan): number =>
  Math.max(
    plan.pageSize * 4,
    plan.fileBytes - plan.freeListBytes - scan.savedBytes + Math.ceil(scan.newPartBytes * 1.125),
  );
