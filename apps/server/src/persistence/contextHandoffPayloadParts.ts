/**
 * Stores the two large id lists of a `context-handoff.updated` payload once.
 *
 * A handoff is written again on every delivery attempt, and nearly all of each
 * payload is `history.omittedItemIds` and `delivery.omittedItemIds`, which
 * rarely change between those writes. The event store keeps each such list in
 * `context_handoff_payload_parts`, keyed by the SHA-256 of its JSON text, and
 * the stored event keeps the list present but empty plus one marker key:
 *
 *   "history":{..., "omittedItemIds":[]}, ..., "_storedParts":{"v":1,"history":"<hash>"}
 *
 * Every reader of the event store gets the original payload back:
 * `inflateHandoffPayloadSql` puts the lists back and removes the marker in
 * SQL, so the text is the same bytes as `JSON.stringify` of the payload. The
 * contract decoder ignores unknown keys, so an older build that reads a stored
 * row decodes it without error and sees two empty lists.
 *
 * A marker whose part is missing, or that this build does not understand, is
 * left in place by the SQL; `storedPartsLeftIn` then names it and the read
 * fails. A missing part never reads as an empty list.
 *
 * @module contextHandoffPayloadParts
 */
import { sha256 } from "../nodeCrypto.ts";

export const CONTEXT_HANDOFF_EVENT_TYPE = "context-handoff.updated";
export const PAYLOAD_PARTS_TABLE = "context_handoff_payload_parts";
export const STORED_PARTS_KEY = "_storedParts";
/**
 * The migration that creates the side table, as `effect_sql_migrations`
 * records it. A build without it logs that the database's migration history
 * diverges, which is the only sign an older build gets that the lists it reads
 * as empty are stored elsewhere. Keep equal to its entry in Migrations.ts.
 */
export const PAYLOAD_PARTS_MIGRATION = { id: 83, name: "ContextHandoffPayloadParts" } as const;
/** Lists shorter than this as JSON text stay inline: a reference would save little. */
export const MIN_STORED_PART_BYTES = 1024;

/**
 * The side table, as migration 083 creates it. The migration repeats this
 * text inline (the update helper reads migration sources); a test keeps both
 * equal. No `thread_id` or `project_id` column: tools that prune or copy rows
 * by thread or project must leave parts alone, since parts are shared.
 */
export const PAYLOAD_PARTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS context_handoff_payload_parts (
    hash TEXT PRIMARY KEY NOT NULL CHECK (length(hash) = 64),
    body TEXT NOT NULL,
    byte_length INTEGER NOT NULL
  )`;

export interface StoredPayloadPart {
  readonly hash: string;
  readonly body: string;
  readonly byteLength: number;
}

export interface StoredPartsMarker {
  readonly v: 1;
  readonly history?: string;
  readonly delivery?: string;
}

export interface SplitHandoffPayload {
  /** The payload as stored: moved lists are `[]`, the marker is the last key. */
  readonly storedJson: string;
  readonly marker: StoredPartsMarker;
  readonly parts: ReadonlyArray<StoredPayloadPart>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A part for the list's JSON text, or undefined when the list stays inline. */
export function payloadPartOf(body: string): StoredPayloadPart | undefined {
  const byteLength = Buffer.byteLength(body, "utf8");
  if (byteLength < MIN_STORED_PART_BYTES) return undefined;
  return { hash: sha256([body], "hex"), body, byteLength };
}

const movableList = (section: unknown) => {
  if (!isRecord(section) || !Array.isArray(section.omittedItemIds)) return undefined;
  return payloadPartOf(JSON.stringify(section.omittedItemIds));
};

/**
 * The stored form of an encoded handoff payload, or undefined when no list is
 * large enough to move (or the payload already has a marker key, which the
 * contract never produces). Keys keep their order: replacing a key's value in
 * a spread copy keeps its position, and the marker is appended last.
 */
export function splitHandoffPayload(payload: unknown): SplitHandoffPayload | undefined {
  if (!isRecord(payload) || Object.hasOwn(payload, STORED_PARTS_KEY)) return undefined;
  const history = movableList(payload.history);
  const delivery = movableList(payload.delivery);
  if (history === undefined && delivery === undefined) return undefined;
  const marker: StoredPartsMarker = {
    v: 1,
    ...(history === undefined ? {} : { history: history.hash }),
    ...(delivery === undefined ? {} : { delivery: delivery.hash }),
  };
  const stored: Record<string, unknown> = { ...payload };
  if (history !== undefined) {
    stored.history = { ...(payload.history as Record<string, unknown>), omittedItemIds: [] };
  }
  if (delivery !== undefined) {
    stored.delivery = { ...(payload.delivery as Record<string, unknown>), omittedItemIds: [] };
  }
  stored[STORED_PARTS_KEY] = marker;
  const parts = [history, delivery].filter((part) => part !== undefined);
  return {
    storedJson: JSON.stringify(stored),
    marker,
    parts: parts.filter((part, index) => parts.findIndex((p) => p.hash === part.hash) === index),
  };
}

/**
 * SQL that turns a stored payload back into the original text. `payload` and
 * `eventType` are SQL expressions; `partsTable` names the side table (it may
 * be schema-qualified, for a copy that reads an attached database). Rows that
 * are not stored-once handoff events come back unchanged. A marker whose
 * parts are all present and whose lists are in place is replaced; any other
 * marker is left for `storedPartsLeftIn` to report.
 */
export function inflateHandoffPayloadSql(input: {
  readonly payload: string;
  readonly eventType: string;
  readonly partsTable: string;
}): string {
  const p = input.payload;
  const parts = input.partsTable;
  const ref = (key: "history" | "delivery") => `json_extract(${p}, '$.${STORED_PARTS_KEY}.${key}')`;
  const has = (key: "history" | "delivery") =>
    `json_type(${p}, '$.${STORED_PARTS_KEY}.${key}') IS NULL`;
  const ready = (key: "history" | "delivery") =>
    `(${has(key)} OR (json_type(${p}, '$.${key}.omittedItemIds') = 'array' AND EXISTS (SELECT 1 FROM ${parts} WHERE hash = ${ref(key)})))`;
  const body = (key: "history" | "delivery") =>
    `json((SELECT body FROM ${parts} WHERE hash = ${ref(key)}))`;
  const withHistory = `CASE WHEN ${has("history")} THEN ${p} ELSE json_set(${p}, '$.history.omittedItemIds', ${body("history")}) END`;
  const withBoth = `CASE WHEN ${has("delivery")} THEN ${withHistory} ELSE json_set(${withHistory}, '$.delivery.omittedItemIds', ${body("delivery")}) END`;
  return `CASE WHEN ${input.eventType} = '${CONTEXT_HANDOFF_EVENT_TYPE}'
      AND instr(${p}, '"${STORED_PARTS_KEY}"') > 0
      AND json_type(${p}, '$.${STORED_PARTS_KEY}') = 'object'
      AND json_extract(${p}, '$.${STORED_PARTS_KEY}.v') IS 1
      AND ${ready("history")}
      AND ${ready("delivery")}
    THEN json_remove(${withBoth}, '$.${STORED_PARTS_KEY}')
    ELSE ${p} END`;
}

/**
 * The marker a read handoff payload still carries after inflation: its parts
 * are missing or this build cannot read it. Undefined for any other payload.
 */
export function storedPartsLeftIn(eventType: string, payload: unknown): string | undefined {
  if (eventType !== CONTEXT_HANDOFF_EVENT_TYPE || !isRecord(payload)) return undefined;
  if (!Object.hasOwn(payload, STORED_PARTS_KEY)) return undefined;
  const marker = payload[STORED_PARTS_KEY];
  if (!isRecord(marker)) return "an unreadable stored-parts marker";
  const names = (["history", "delivery"] as const).flatMap((key) =>
    typeof marker[key] === "string" ? [`${key} ${marker[key]}`] : [],
  );
  return marker.v === 1
    ? `stored payload parts that are missing (${names.join(", ") || "none named"})`
    : `a stored-parts marker of unknown version ${String(marker.v)}`;
}
