// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite is the database driver, as in nodeSqliteClient.
/**
 * `db compact-copy`: writes a new database file in which handoff payload
 * lists are stored once, and never changes its input.
 *
 * The input is opened `mode=ro&immutable=1`, so SQLite writes nothing beside
 * it (no `-wal`, `-shm` or `-journal`) and takes no lock. Immutable means
 * SQLite trusts that nothing changes the file, so the copy refuses an input
 * that a process has open, that has a `-wal` with content, a `-shm` or a
 * `-journal`, or that is the live database of the data folder; and it checks
 * at the end that the input's identity, size and modification time did not
 * change.
 *
 * The output is refused anywhere in the live database's folder, under any
 * name and through symlinks: a file named like the live database's `-wal`,
 * `-shm` or `-journal` would be taken for its own, and the copy's partial and
 * temporary files have no place beside a database in use.
 *
 * The output is written in one pass, never "copy, rewrite, VACUUM", which
 * would need the database's size twice: the tables are created from the
 * input's own CREATE text, rows are copied with `INSERT ... SELECT` from the
 * attached input in rowid order (rowids kept, so readers that order by rowid
 * see the same order), handoff events are stored once on the way, then
 * indexes, triggers and views are created, and `sqlite_sequence`,
 * `sqlite_stat1`, `user_version` and `application_id` are copied. Lists are
 * hashed in JavaScript one row at a time (a SQL function over a long scan ran
 * out of memory) and their markers staged in a TEMP table.
 *
 * SQLite's temporary files go to the output's folder, whose free space is
 * checked, and the folder must allow hard links, which saving needs; both
 * are settled before the copy starts. An input that is the migration before
 * the parts table gets that migration recorded in the output, so an older
 * build that opens it logs that the history diverges.
 *
 * Before it is published the output is checked against the input
 * (databaseCompactCopyVerify.ts). Any failure or stop removes only this run's
 * partial file and its sidecars.
 *
 * @module databaseCompactCopy
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { randomBytes } from "../nodeCrypto.ts";
import {
  PAYLOAD_PARTS_MIGRATION,
  PAYLOAD_PARTS_TABLE,
  PAYLOAD_PARTS_TABLE_SQL,
  payloadPartOf,
} from "./contextHandoffPayloadParts.ts";
import {
  CompactCopyRefused,
  type CopyPlan,
  type CopyTable,
  estimateOutputBytes,
  EVENTS_TABLE,
  type HandoffScan,
  MIGRATIONS_TABLE,
  quoteName,
  readCopyPlan,
  scanHandoffEvents,
} from "./databaseCompactCopySchema.ts";
import { type CompactCopyVerification, verifyCompactCopy } from "./databaseCompactCopyVerify.ts";
import { LIVE_DATABASE_SUFFIXES } from "./liveDatabaseGuard.ts";
import {
  freeBytesAt,
  LiveDatabaseSpaceError,
  nameKey,
  NO_HARD_LINKS,
  processIsRunning,
  publishWithoutReplacing,
  removeStalePartials,
  sameFile,
  snapshotHeadroom,
} from "./liveDatabaseSnapshot.ts";

export { CompactCopyRefused } from "./databaseCompactCopySchema.ts";
export { CompactCopyMismatch } from "./databaseCompactCopyVerify.ts";

/** Below this much free space the copy stops between tables rather than fill the disk. */
const MIN_FREE_DURING_COPY = 256 * 1024 ** 2;
const PARTIAL_MARK = ".partial-";

export interface CompactCopyOptions {
  readonly inputPath: string;
  readonly outputPath: string;
  /**
   * The data folder's live database. The input must not be it or one of its
   * sidecars, and the output must be outside its folder.
   */
  readonly liveDatabasePath: string;
  readonly dryRun?: boolean;
  /**
   * Process ids that have `path` open, without this process; null when that
   * cannot be told, which refuses the copy.
   */
  readonly openHolders: (path: string) => Promise<ReadonlyArray<number> | null>;
  readonly freeBytes?: (dir: string) => number;
  /** Aborting stops the copy at the next step and removes its partial file. */
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
  /** Runs on the written partial file before it is checked; tests use it to damage the output. */
  readonly beforeVerify?: (partialPath: string) => void;
  /** Makes a hard link; `NodeFS.linkSync` unless a test supplies a volume without them. */
  readonly link?: (existingPath: string, newPath: string) => void;
}

export interface CompactCopyResult {
  readonly dryRun: boolean;
  readonly inputPath: string;
  readonly outputPath: string;
  readonly inputBytes: number;
  readonly estimatedBytes: number;
  readonly neededFreeBytes: number;
  /** Size of the published output; null for a dry run. */
  readonly outputBytes: number | null;
  readonly scan: HandoffScan;
  /** The output records (or, in a dry run, would record) the parts migration the input lacked. */
  readonly recordsPartsMigration: boolean;
  readonly verification: CompactCopyVerification | null;
  readonly elapsedMs: number;
}

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

const identityOf = (path: string): FileIdentity => {
  const stat = NodeFS.statSync(path, { bigint: true });
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
};

const sameIdentity = (left: FileIdentity, right: FileIdentity) =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs;

/** Sidecars SQLite could have left beside `path`, with their sizes. */
const sidecarsOf = (path: string) =>
  LIVE_DATABASE_SUFFIXES.filter((suffix) => suffix !== "").flatMap((suffix) => {
    const stat = NodeFS.lstatSync(`${path}${suffix}`, { throwIfNoEntry: false });
    return stat === undefined ? [] : [{ suffix, size: stat.size }];
  });

const immutableUri = (path: string) => `${NodeURL.pathToFileURL(path).href}?mode=ro&immutable=1`;

/**
 * Refuses an output folder on a volume without hard links before any work:
 * the finished copy is saved through one so that it never replaces a file.
 */
function requireHardLinks(partial: string, dir: string, link: (from: string, to: string) => void) {
  const probe = `${partial}-link`;
  NodeFS.writeFileSync(partial, "", { flag: "wx", mode: 0o600 });
  try {
    link(partial, probe);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && NO_HARD_LINKS.has(code)) {
      throw new CompactCopyRefused(
        `${dir} is on a volume without hard links (${code}); the copy is saved through one so that it never replaces another file. Choose a folder on a volume that has them.`,
      );
    }
    throw error;
  } finally {
    NodeFS.rmSync(probe, { force: true });
    NodeFS.rmSync(partial, { force: true });
  }
}

const sqlText = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * Points SQLite's temporary files (index sorts, the TEMP marker table) at
 * `dir`, the output's folder, whose free space the copy checks, instead of the
 * system temporary folder, which may be on a fuller volume. The setting is
 * process wide; the returned function puts back the previous one. So one
 * process runs one copy at a time and opens no other database meanwhile, as
 * the command does; a server would have to run the copy in a child process.
 */
function useTempDirectory(dir: string): () => void {
  const read = (db: NodeSqlite.DatabaseSync) =>
    String(
      (db.prepare("PRAGMA temp_store_directory").get() as Record<string, unknown> | undefined)
        ?.temp_store_directory ?? "",
    );
  const db = new NodeSqlite.DatabaseSync(":memory:");
  let previous: string;
  try {
    previous = read(db);
    db.exec(`PRAGMA temp_store_directory = ${sqlText(dir)}`);
  } finally {
    db.close();
  }
  return () => {
    const restore = new NodeSqlite.DatabaseSync(":memory:");
    try {
      restore.exec(`PRAGMA temp_store_directory = ${sqlText(previous)}`);
    } catch {
      // The previous folder is gone; SQLite's default is the safe fallback.
      restore.exec("PRAGMA temp_store_directory = ''");
    } finally {
      restore.close();
    }
  };
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The input's real path: a symlink is followed, so the sidecar checks, the
 * immutable open and the holder check all look beside the file itself.
 */
function realInputPath(inputPath: string): string {
  const resolved = NodePath.resolve(inputPath);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    throw new CompactCopyRefused(`No database file at ${resolved}.`);
  }
}

const MAX_SYMLINK_HOPS = 40;

/**
 * `path` with every folder that exists resolved through symlinks, and the
 * names that do not exist yet kept. A symlink whose target does not exist yet
 * is followed too, since creating the output's folder would create its target;
 * a relative target is read from the folder the symlink really is in, as the
 * system reads it.
 */
function realPathThroughParents(path: string, hopsSoFar = { count: 0 }): string {
  const missing: Array<string> = [];
  let current = NodePath.resolve(path);
  for (;;) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...missing);
    } catch {
      // Not there, or a symlink to something that is not there.
    }
    let target: string | undefined;
    try {
      target = NodeFS.readlinkSync(current);
    } catch {
      target = undefined;
    }
    if (target !== undefined) {
      if (++hopsSoFar.count > MAX_SYMLINK_HOPS) {
        throw new CompactCopyRefused(`${path} goes through too many symbolic links.`);
      }
      current = NodePath.resolve(
        realPathThroughParents(NodePath.dirname(current), hopsSoFar),
        target,
      );
      continue;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return NodePath.join(current, ...missing);
    missing.unshift(NodePath.basename(current));
    current = parent;
  }
}

const folderIdentity = (path: string): { dev: bigint; ino: bigint } | undefined => {
  try {
    const stat = NodeFS.statSync(path, { bigint: true, throwIfNoEntry: false });
    // An ID of 0 means the volume has none; such a folder is compared by path only.
    return stat === undefined || stat.ino === 0n ? undefined : { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
};

const startsWithNames = (names: ReadonlyArray<string>, prefix: ReadonlyArray<string>) =>
  prefix.length <= names.length &&
  prefix.every((name, index) => nameKey(name) === nameKey(names[index]!));

/**
 * Whether `path` is `folder` or anywhere below it. Real paths are compared,
 * and so are the folders themselves: one folder can have two real paths (a
 * macOS firmlink such as /System/Volumes/Data/Users for /Users, a bind
 * mount), which no path comparison sees. So every existing folder above
 * `path` is also compared, by device and file ID, with the deepest existing
 * folder of `folder`.
 */
function isInsideFolder(path: string, folder: string): boolean {
  const realFolder = realPathThroughParents(folder);
  const realPath = realPathThroughParents(path);
  const relative = NodePath.relative(nameKey(realFolder), nameKey(realPath));
  if (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  ) {
    return true;
  }
  // The deepest folder of `folder` that exists, and the names below it that do not yet.
  const folderMissing: Array<string> = [];
  let base = realFolder;
  let baseIdentity = folderIdentity(base);
  while (baseIdentity === undefined) {
    const parent = NodePath.dirname(base);
    if (parent === base) return false;
    folderMissing.unshift(NodePath.basename(base));
    base = parent;
    baseIdentity = folderIdentity(base);
  }
  const below: Array<string> = [];
  for (let current = realPath; ;) {
    const identity = folderIdentity(current);
    if (
      identity !== undefined &&
      identity.dev === baseIdentity.dev &&
      identity.ino === baseIdentity.ino &&
      startsWithNames(below, folderMissing)
    ) {
      return true;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return false;
    below.unshift(NodePath.basename(current));
    current = parent;
  }
}

/** Refuses an output that is, or lies beside or below, the data folder's live database. */
function refuseLiveOutput(output: string, liveDatabasePath: string) {
  const liveDir = NodePath.dirname(NodePath.resolve(liveDatabasePath));
  const refused = () =>
    new CompactCopyRefused(
      `The output ${output} is in the live data folder ${liveDir}, where the app keeps its database and that database's -wal, -shm and -journal. Choose a folder outside it.`,
    );
  for (const suffix of LIVE_DATABASE_SUFFIXES) {
    if (sameFile(output, `${liveDatabasePath}${suffix}`)) throw refused();
  }
  if (isInsideFolder(output, liveDir)) throw refused();
}

async function refuseUnsafeInput(input: string, output: string, options: CompactCopyOptions) {
  const stat = NodeFS.statSync(input, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) {
    throw new CompactCopyRefused(`No database file at ${input}.`);
  }
  if (stat.nlink > 1) {
    // A -wal or -journal beside another name of the same file would not be seen.
    throw new CompactCopyRefused(
      `${input} has ${stat.nlink} hard links, and SQLite may have left a -wal beside another of its names. Copy it to a file of its own first.`,
    );
  }
  refuseLiveOutput(output, options.liveDatabasePath);
  for (const suffix of LIVE_DATABASE_SUFFIXES) {
    if (sameFile(input, `${options.liveDatabasePath}${suffix}`)) {
      throw new CompactCopyRefused(
        `${input} is the data folder's live database. Copy it first with \`db snapshot <file>\` and compact that copy.`,
      );
    }
    if (sameFile(output, `${input}${suffix}`)) {
      throw new CompactCopyRefused(
        `The output ${output} would be the input or one of its sidecars.`,
      );
    }
  }
  if (!options.dryRun) {
    if (NodeFS.lstatSync(output, { throwIfNoEntry: false }) !== undefined) {
      throw new CompactCopyRefused(`${output} already exists; choose a new file for the copy.`);
    }
    const taken = sidecarsOf(output);
    if (taken.length > 0) {
      throw new CompactCopyRefused(
        `${output}${taken[0]!.suffix} already exists; SQLite would take it for the copy's own. Choose a new file.`,
      );
    }
  }
  for (const sidecar of sidecarsOf(input)) {
    if (sidecar.suffix === "-wal" && sidecar.size === 0) continue;
    throw new CompactCopyRefused(
      `${input}${sidecar.suffix} exists${sidecar.suffix === "-wal" ? ` and holds ${sidecar.size} bytes` : ""}: the input is in use or was not closed cleanly. Copy it with \`db snapshot\` first.`,
    );
  }
  const holders = await options.openHolders(input);
  if (holders === null) {
    throw new CompactCopyRefused(
      `Could not tell whether a process has ${input} open, so it is not read as unchanging.`,
    );
  }
  if (holders.length > 0) {
    throw new CompactCopyRefused(
      `${input} is open in process ${holders.join(", ")}; close it or copy it with \`db snapshot\` first.`,
    );
  }
}

const insertColumns = (table: CopyTable) =>
  [...(table.withoutRowid ? [] : ["rowid"]), ...table.columns.map(quoteName)].join(", ");

function copyTableSql(table: CopyTable): string {
  const name = quoteName(table.name);
  const columns = insertColumns(table);
  if (table.name !== EVENTS_TABLE) {
    return `INSERT INTO main.${name} (${columns}) SELECT ${columns} FROM src.${name}${table.withoutRowid ? "" : " ORDER BY rowid"}`;
  }
  // Moved lists become [] in place and the marker is appended, as the event store writes them.
  const history = `CASE WHEN json_type(m.marker, '$.history') IS NULL THEN e.payload_json
    ELSE json_set(e.payload_json, '$.history.omittedItemIds', json('[]')) END`;
  const both = `CASE WHEN json_type(m.marker, '$.delivery') IS NULL THEN ${history}
    ELSE json_set(${history}, '$.delivery.omittedItemIds', json('[]')) END`;
  const values = [
    "e.rowid",
    ...table.columns.map((column) =>
      column === "payload_json"
        ? `CASE WHEN m.rid IS NULL THEN e.payload_json ELSE json_set(${both}, '$._storedParts', json(m.marker)) END`
        : `e.${quoteName(column)}`,
    ),
  ];
  return `INSERT INTO main.${name} (${columns}) SELECT ${values.join(", ")}
    FROM src.${name} AS e LEFT JOIN temp.compact_copy_markers AS m ON m.rid = e.rowid
    ORDER BY e.rowid`;
}

const listPath = (key: "history" | "delivery") => `$.${key}.omittedItemIds`;

async function writeOutput(
  partial: string,
  input: string,
  plan: CopyPlan,
  scan: HandoffScan,
  options: CompactCopyOptions,
  step: () => Promise<void>,
): Promise<void> {
  const log = options.log ?? (() => {});
  const db = new NodeSqlite.DatabaseSync(partial, { enableForeignKeyConstraints: false });
  try {
    db.exec(
      `PRAGMA page_size = ${plan.pageSize}; PRAGMA auto_vacuum = ${plan.autoVacuum};
       PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -262144;`,
    );
    db.prepare("ATTACH DATABASE ? AS src").run(immutableUri(input));
    for (const table of plan.tables) db.exec(table.sql);
    if (!plan.hasParts) db.exec(PAYLOAD_PARTS_TABLE_SQL);
    // The events go last, once their parts and markers are in place.
    for (const table of plan.tables) {
      if (table.name === EVENTS_TABLE) continue;
      await step();
      const started = performance.now();
      db.exec(copyTableSql(table));
      log(`Copied ${table.name} in ${Math.round(performance.now() - started)} ms.`);
    }
    if (plan.recordsPartsMigration) {
      db.prepare(
        `INSERT INTO main.${quoteName(MIGRATIONS_TABLE)} (migration_id, name) VALUES (?, ?)`,
      ).run(PAYLOAD_PARTS_MIGRATION.id, PAYLOAD_PARTS_MIGRATION.name);
    }
    await step();
    // Parts after the input's own, each read again from the event it was found in.
    const readList = (key: "history" | "delivery") =>
      db.prepare(
        `SELECT json_extract(payload_json, '${listPath(key)}') AS list FROM src.${quoteName(EVENTS_TABLE)} WHERE rowid = ?`,
      );
    const readers = { history: readList("history"), delivery: readList("delivery") };
    const insertPart = db.prepare(
      `INSERT INTO main.${quoteName(PAYLOAD_PARTS_TABLE)} (hash, body, byte_length) VALUES (?, ?, ?) ON CONFLICT (hash) DO NOTHING`,
    );
    for (const [hash, source] of scan.newParts) {
      const list = (readers[source.key].get(source.rowid) as { list: string | null } | undefined)
        ?.list;
      const part = typeof list === "string" ? payloadPartOf(list) : undefined;
      if (part === undefined || part.hash !== hash) {
        throw new Error(`The input changed while it was copied (event ${source.rowid}).`);
      }
      insertPart.run(part.hash, part.body, part.byteLength);
    }
    log(`Wrote ${scan.newParts.size} payload parts.`);
    await step();
    db.exec(
      "CREATE TEMP TABLE compact_copy_markers (rid INTEGER PRIMARY KEY, marker TEXT NOT NULL)",
    );
    const insertMarker = db.prepare(
      "INSERT INTO temp.compact_copy_markers (rid, marker) VALUES (?, ?)",
    );
    for (const [rowid, marker] of scan.markers) insertMarker.run(rowid, marker);
    const events = plan.tables.find((table) => table.name === EVENTS_TABLE)!;
    const started = performance.now();
    db.exec(copyTableSql(events));
    log(
      `Stored ${scan.markers.length} handoff events once in ${Math.round(performance.now() - started)} ms.`,
    );
    db.exec("DROP TABLE temp.compact_copy_markers");
    await step();
    if (plan.hasSequence) {
      db.exec(
        "DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence (rowid, name, seq) SELECT rowid, name, seq FROM src.sqlite_sequence ORDER BY rowid",
      );
    }
    for (const object of plan.objects) {
      await step();
      db.exec(object.sql);
      if (object.type === "index") log(`Created index ${object.name}.`);
    }
    if (plan.hasStat1) {
      // ANALYZE of the schema table creates sqlite_stat1 without measuring any table.
      db.exec(
        "ANALYZE main.sqlite_schema; DELETE FROM main.sqlite_stat1; INSERT INTO main.sqlite_stat1 (rowid, tbl, idx, stat) SELECT rowid, tbl, idx, stat FROM src.sqlite_stat1 ORDER BY rowid",
      );
    }
    db.exec(
      `PRAGMA main.user_version = ${plan.userVersion}; PRAGMA main.application_id = ${plan.applicationId};`,
    );
    db.exec("DETACH DATABASE src; PRAGMA journal_mode = DELETE;");
  } finally {
    db.close();
  }
}

/**
 * Copies `inputPath` to `outputPath` with handoff payload lists stored once.
 * Refusals (`CompactCopyRefused`) write nothing. A failure after the partial
 * file exists removes it and rethrows with that said.
 */
export async function compactCopy(options: CompactCopyOptions): Promise<CompactCopyResult> {
  const started = performance.now();
  const log = options.log ?? (() => {});
  const input = realInputPath(options.inputPath);
  const output = NodePath.resolve(options.outputPath);
  await refuseUnsafeInput(input, output, options);
  const identity = identityOf(input);
  const inputSidecars = JSON.stringify(sidecarsOf(input));

  const source = new NodeSqlite.DatabaseSync(immutableUri(input), { readOnly: true });
  let plan: CopyPlan;
  let scan: HandoffScan;
  try {
    plan = readCopyPlan(source);
    log(`Reading the handoff events of ${input}.`);
    scan = scanHandoffEvents(source, plan);
  } finally {
    source.close();
  }
  const estimatedBytes = estimateOutputBytes(plan, scan);
  const neededFreeBytes = estimatedBytes + snapshotHeadroom(estimatedBytes);
  const result = {
    inputPath: input,
    outputPath: output,
    inputBytes: Number(identity.size),
    estimatedBytes,
    neededFreeBytes,
    scan,
    recordsPartsMigration: plan.recordsPartsMigration,
  };
  if (options.dryRun) {
    return {
      ...result,
      dryRun: true,
      outputBytes: null,
      verification: null,
      elapsedMs: performance.now() - started,
    };
  }
  const dir = NodePath.dirname(output);
  const freeBytes = options.freeBytes ?? freeBytesAt;
  const free = freeBytes(dir);
  if (free < neededFreeBytes) {
    throw new LiveDatabaseSpaceError({ databaseBytes: estimatedBytes, free, dir });
  }

  // The scan above can take minutes, and a symlink made meanwhile can turn the
  // output's folder into the live one. Checked again before the folder is
  // made, once it exists, and before the copy is saved.
  refuseLiveOutput(output, options.liveDatabasePath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  refuseLiveOutput(output, options.liveDatabasePath);
  // A partial left by an earlier run may be this run's input; it is only read.
  removeStalePartials(output, processIsRunning, (path) => sameFile(path, input));
  const partial = `${output}${PARTIAL_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
  const link = options.link ?? NodeFS.linkSync;
  requireHardLinks(partial, dir, link);
  const step = async () => {
    await yieldToEventLoop();
    if (options.signal?.aborted === true)
      throw new Error("The copy was stopped before it finished.");
    if (freeBytes(dir) < MIN_FREE_DURING_COPY) {
      throw new Error(
        `Less than 256 MB is free in ${dir}; the copy stopped before it filled the disk.`,
      );
    }
  };
  const restoreTempDirectory = useTempDirectory(dir);
  try {
    await writeOutput(partial, input, plan, scan, options, step);
    options.beforeVerify?.(partial);
    await step();
    log("Checking the copy against the input.");
    const checker = new NodeSqlite.DatabaseSync(`${NodeURL.pathToFileURL(partial).href}?mode=ro`, {
      readOnly: true,
    });
    let verification: CompactCopyVerification;
    try {
      checker.prepare("ATTACH DATABASE ? AS src").run(immutableUri(input));
      verification = verifyCompactCopy(checker, plan, scan.markers.length);
    } finally {
      checker.close();
    }
    if (
      !sameIdentity(identity, identityOf(input)) ||
      JSON.stringify(sidecarsOf(input)) !== inputSidecars
    ) {
      throw new Error(`${input} changed while it was copied; the copy cannot be trusted.`);
    }
    const fd = NodeFS.openSync(partial, "r");
    try {
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.chmodSync(partial, 0o600);
    if (sidecarsOf(output).length > 0) {
      throw new Error(`A sidecar of ${output} appeared while copying; choose a new file.`);
    }
    refuseLiveOutput(output, options.liveDatabasePath);
    publishWithoutReplacing(partial, output, link);
    return {
      ...result,
      dryRun: false,
      outputBytes: NodeFS.statSync(output).size,
      verification,
      elapsedMs: performance.now() - started,
    };
  } catch (cause) {
    for (const suffix of LIVE_DATABASE_SUFFIXES) {
      NodeFS.rmSync(`${partial}${suffix}`, { force: true });
    }
    const reason = cause instanceof Error ? cause.message : String(cause);
    const failure = new Error(
      `${reason} Removed the partial output ${partial}; ${input} was only read.`,
      { cause },
    );
    failure.name = cause instanceof Error ? cause.name : "Error";
    throw failure;
  } finally {
    restoreTempDirectory();
  }
}
