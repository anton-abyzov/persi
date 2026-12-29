// @effect-diagnostics nodeBuiltinImport:off -- moves folders with the same node:fs calls as scratchPrune.
/**
 * `specweave-studio scratch prune`: the supported way to clear old folders
 * from `<baseDir>/scratch`, which holds the Scratch project's chat-thread
 * folders as well as agents' probes and run logs, and from the home's other
 * scratch roots (each machine's `<home>/<machine>/scratch`, found as the
 * service finds them in `homeUsage/scratchRoots.ts`). Each line names its
 * root, and the summary totals the apparent size (as `du` reports it) of what
 * would go.
 *
 * It reads the live database read-only, as `worktree owners` does, and keeps
 * every folder a project, a thread (open, archived, or deleted at any time),
 * or a live agent session uses, any folder a checks copy reads Git objects
 * from, plus anything whose age it cannot read. By
 * default it only prints what it would do. `--apply` moves folders into
 * `--archive-to`; deleting needs `--delete` as well.
 *
 * A machine root gets stricter rules than `<baseDir>/scratch`: this command
 * cannot check Git work or media the way the app's own retention does, so
 * there `--delete` keeps every folder and only `--archive-to` moves them
 * (nothing is lost), and a folder a running process works in, or every
 * folder when those working folders cannot be read, stays.
 *
 * Exit codes: 0 done, 1 some folder could not be moved or deleted (or the
 * run stopped after acting on one), 2 refused (no readable database, bad
 * flags). Nothing is removed when it exits 2.
 *
 * Owners are read again right before `--apply` acts, and each folder's age
 * right before it moves. A thread bound to an old folder in the moments
 * between that read and the move is not seen.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { formatStorageFreeSpace } from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import {
  decodeWorktreeBindings,
  pathSpellings,
  WORKTREE_OWNER_PROJECTS_SQL,
  WORKTREE_OWNER_SESSIONS_SQL,
  WORKTREE_OWNER_THREADS_SQL,
  type WorktreeOwnerRows,
  worktreeThreadState,
} from "../git/worktreeOwnership.ts";
import { openLiveDatabaseReadOnly } from "../persistence/liveDatabaseSnapshot.ts";
import {
  archiveFolder,
  casesFoldOn,
  DAY_MS,
  decideScratchPrune,
  errorText,
  newestTreeMtime,
  parseAge,
  pathInside,
  readScratchEntries,
  SCRATCH_PRUNE_DEFAULT_AGE_MS,
  SCRATCH_PRUNE_MIN_AGE_MS,
  type ScratchDecision,
  type ScratchEntry,
  type ScratchLivePath,
  SourcePartlyRemovedError,
} from "../scratchPrune.ts";
import {
  borrowerHomes,
  discoverScratchRoots,
  readScratchBorrowers,
  type ScratchRoot,
  scratchBorrowReason,
} from "../homeUsage/scratchRoots.ts";
import { listProcessCwds } from "../homeUsage/processCwds.ts";
import { walkTreeSync } from "../homeUsage/walkTree.ts";
import { baseDirFlag } from "./config.ts";
import { resolveHome } from "./db.ts";

export class ScratchPruneError extends Schema.TaggedError<ScratchPruneError>()(
  "ScratchPruneError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Exit code when the command refused to run. Nothing was removed. */
export const SCRATCH_PRUNE_REFUSED = 2;

// Every thread that ever recorded a folder, deleted ones included: a Scratch
// chat thread's folder cannot be recreated, so any record of it keeps it.
const ALL_THREAD_FOLDERS_SQL = `
  SELECT thread_id, payload_json, deleted_at, archived_at FROM orchestration_v2_projection_threads
`;

interface StoreRows extends WorktreeOwnerRows {
  readonly allThreads: ReadonlyArray<{
    readonly thread_id: string;
    readonly payload_json: string;
    readonly deleted_at: string | null;
    readonly archived_at: string | null;
  }>;
}

const decodeThreadFolder = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ worktreePath: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
);

const refuse = (reason: string) => new ScratchPruneError({ reason });

/** One read-only snapshot of every owner. Any failure refuses the whole run. */
const readStore = (dbPath: string) =>
  Effect.try({
    try: (): StoreRows => {
      if (!NodeFS.existsSync(dbPath)) throw new Error(`no database at ${dbPath}`);
      const database = openLiveDatabaseReadOnly(dbPath);
      try {
        const all = <Row>(sql: string) => database.prepare(sql).all() as unknown as Array<Row>;
        return {
          projects: all(WORKTREE_OWNER_PROJECTS_SQL),
          threads: all(WORKTREE_OWNER_THREADS_SQL),
          sessions: all(WORKTREE_OWNER_SESSIONS_SQL),
          allThreads: all(ALL_THREAD_FOLDERS_SQL),
        };
      } finally {
        database.close();
      }
    },
    catch: (cause) => refuse(`cannot read the database, so nothing is pruned: ${errorText(cause)}`),
  });

const livePathsOf = Effect.fn("cli.scratch.live_paths")(function* (rows: StoreRows) {
  const bindings = yield* decodeWorktreeBindings(rows);
  const live: Array<ScratchLivePath> = [
    ...bindings.projects.map((owner) => ({
      paths: owner.paths,
      owner: `project ${owner.workspaceRoot}`,
    })),
    ...bindings.threads.map((owner) => ({
      paths: owner.paths,
      owner: `thread ${owner.threadId} (${worktreeThreadState(owner)})`,
    })),
    ...bindings.sessions.map((owner) => ({
      paths: owner.paths,
      owner: `agent session${owner.threadId === null ? "" : ` of thread ${owner.threadId}`}`,
    })),
  ];
  for (const row of rows.allThreads) {
    const folder = (yield* decodeThreadFolder(row.payload_json)).worktreePath ?? null;
    if (folder === null) continue;
    const state =
      row.deleted_at !== null ? "deleted" : row.archived_at !== null ? "archived" : "recorded";
    live.push({ paths: yield* pathSpellings(folder), owner: `thread ${row.thread_id} (${state})` });
  }
  return live;
});

/**
 * The real path `target` would have: the real path of its nearest existing
 * parent plus the rest, so it can be checked before anything is created.
 */
function realPathToBe(target: string): string {
  let existing = target;
  while (!NodeFS.existsSync(existing)) {
    const parent = NodePath.dirname(existing);
    if (parent === existing) return target;
    existing = parent;
  }
  return NodePath.join(NodeFS.realpathSync(existing), NodePath.relative(existing, target));
}

const iso = (ms: number | null) =>
  ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms));

const pruneCommand = Command.make("prune", {
  baseDir: baseDirFlag,
  olderThan: Flag.String("older-than").pipe(
    Flag.withDescription(
      "Only folders with nothing modified for this long, as 14d, 2w or 336h. At least 7d; the default is 14d.",
    ),
    Flag.optional,
  ),
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Act on the folders instead of only listing them."),
    Flag.withDefault(false),
  ),
  archiveTo: Flag.String("archive-to").pipe(
    Flag.withDescription(
      "Move folders into this directory. Required with --apply unless --delete.",
    ),
    Flag.optional,
  ),
  delete: Flag.Boolean("delete").pipe(
    Flag.withDescription("With --apply and no --archive-to: delete folders permanently."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print one JSON line per folder, then a summary line."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "List, archive or delete old folders in <base-dir>/scratch and each machine's scratch folder beside it that no project, thread or live agent session uses. Prints a dry run unless --apply is given.",
  ),
  Command.withHandler(
    Effect.fn("cli.scratch.prune")(
      function* (flags) {
        // Folders acted on so far: a stop after the first one is not "nothing removed".
        progress.acted = 0;
        const olderThanMs = Option.match(flags.olderThan, {
          onNone: () => SCRATCH_PRUNE_DEFAULT_AGE_MS,
          onSome: parseAge,
        });
        if (olderThanMs === null)
          return yield* refuse("--older-than takes a number and a unit: 14d, 2w or 336h.");
        if (olderThanMs < SCRATCH_PRUNE_MIN_AGE_MS)
          return yield* refuse("--older-than must be at least 7d.");
        const archiveDir = Option.getOrNull(flags.archiveTo);
        if (archiveDir !== null && flags.delete)
          return yield* refuse("pass --archive-to or --delete, not both.");
        if (flags.apply && archiveDir === null && !flags.delete)
          return yield* refuse(
            "--apply needs --archive-to DIR, or --delete to remove folders permanently.",
          );

        const { home, paths } = yield* resolveHome(flags.baseDir);
        const rows = yield* readStore(paths.dbPath);
        const scratch = NodePath.resolve(home, "scratch");
        const { roots } = yield* Effect.promise(() => discoverScratchRoots({ baseDir: home }));
        if (roots.length === 0) {
          yield* Console.log(
            flags.json
              ? // @effect-diagnostics-next-line preferSchemaOverJson:off - one output line, like `worktree owners --json`.
                JSON.stringify({ kind: "summary", scratch, applied: flags.apply, removable: 0 })
              : `No scratch folder at ${scratch}.`,
          );
          return;
        }
        const foldCase = casesFoldOn(yield* HostProcessPlatform);
        let archiveReal: string | null = null;
        if (flags.apply && archiveDir !== null) {
          const resolved = NodePath.resolve(archiveDir);
          const inside = (target: string) =>
            roots.some((root) => pathInside(root.path, target, foldCase));
          // Checked before mkdir, so a refused run leaves nothing behind.
          if (inside(realPathToBe(resolved)))
            return yield* refuse("--archive-to must be outside the scratch folder.");
          NodeFS.mkdirSync(resolved, { recursive: true });
          archiveReal = NodeFS.realpathSync(resolved);
          if (inside(archiveReal))
            return yield* refuse("--archive-to must be outside the scratch folder.");
        }

        const livePaths = yield* livePathsOf(rows);
        const now = yield* Clock.currentTimeMillis;
        const homes = borrowerHomes(home);
        const readBorrowers = Effect.promise(() => readScratchBorrowers(homes));
        const borrowers = yield* readBorrowers;
        const planned = roots.map((root) =>
          planRoot(root, livePaths, now, olderThanMs, foldCase, borrowers, flags.delete),
        );
        const decisionCount = planned.reduce((sum, plan) => sum + plan.decisions.length, 0);
        const removable = planned.reduce(
          (sum, plan) =>
            sum + plan.decisions.filter((decision) => decision.action === "remove").length,
          0,
        );
        const removableBytes = planned.reduce(
          (sum, plan) => sum + [...plan.bytes.values()].reduce((total, bytes) => total + bytes, 0),
          0,
        );

        // The walk can take a while: a thread bound to an old folder meanwhile
        // keeps it. A database that stopped being readable refuses as before.
        const latestLivePaths =
          flags.apply && removable > 0
            ? yield* livePathsOf(yield* readStore(paths.dbPath))
            : livePaths;

        let failed = 0;
        const results = { archived: 0, deleted: 0, skipped: 0 };
        for (const { root, entries, decisions, bytes } of planned) {
          if (!flags.json) yield* Console.log(`Scratch folder ${root.path}:`);
          const entryByName = new Map(entries.map((entry) => [entry.name, entry]));
          // Machine roots: running processes' folders, read once before acting there.
          const cwds =
            flags.apply && !root.primary && decisions.some((entry) => entry.action === "remove")
              ? yield* listProcessCwds(yield* HostProcessPlatform)
              : null;
          for (const decision of decisions) {
            let outcome: ScratchOutcome | null = null;
            if (flags.apply && decision.action === "remove") {
              // Read again right before acting: a checks copy made meanwhile keeps the folder.
              const latestBorrowers = yield* readBorrowers;
              outcome = actOnFolder({
                decision,
                entry: entryByName.get(decision.name),
                scratchRoots: root.spellings,
                livePaths: latestLivePaths,
                archiveDir: archiveReal,
                olderThanMs,
                now: yield* Clock.currentTimeMillis,
                foldCase,
                keepReason: (folder) => scratchBorrowReason(latestBorrowers, [folder], foldCase),
                ...(root.primary ? {} : { machineRoot: { processCwds: cwds } }),
              });
              if (outcome.result !== "skipped") progress.acted += 1;
              if (outcome.result === "failed" || outcome.result === "partial") failed += 1;
              else results[outcome.result] += 1;
            }
            yield* Console.log(
              line(decision, outcome, flags.apply, flags.json, root.path, bytes.get(decision.name)),
            );
          }
        }
        const primary = roots.find((root) => root.primary) ?? roots[0]!;
        if (flags.json)
          yield* Console.log(
            // @effect-diagnostics-next-line preferSchemaOverJson:off - one output line, like `worktree owners --json`.
            JSON.stringify({
              kind: "summary",
              scratch: primary.path,
              roots: roots.map((root) => root.path),
              applied: flags.apply,
              olderThanDays: olderThanMs / DAY_MS,
              removable,
              removableApparentBytes: removableBytes,
              kept: decisionCount - removable,
              ...results,
              failed,
            }),
          );
        else
          yield* Console.log(
            flags.apply
              ? `${results.archived} archived, ${results.deleted} deleted, ${results.skipped} skipped, ${failed} failed; ${decisionCount - removable} kept. Apparent size of the folders decided removable: ${formatStorageFreeSpace(removableBytes)}.`
              : `Dry run: ${removable} of ${decisionCount} folders in ${roots.length} scratch ${roots.length === 1 ? "folder" : "folders"} would go, ${formatStorageFreeSpace(removableBytes)} apparent size. Pass --apply --archive-to DIR to move them.`,
          );
        if (failed > 0) process.exitCode = 1;
      },
      Effect.catchCause((cause) => {
        // Ctrl-C stays an interrupt, not a refusal.
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        const error = Cause.squash(cause);
        return Console.error(
          `scratch prune: ${error instanceof Error ? error.message : String(error)}`,
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = progress.acted > 0 ? 1 : SCRATCH_PRUNE_REFUSED;
            }),
          ),
        );
      }),
    ),
  ),
);

/** One scratch root's folders, decisions and the apparent size of each removable one. */
interface RootPlan {
  readonly root: ScratchRoot;
  readonly entries: ReadonlyArray<ScratchEntry>;
  readonly decisions: ReadonlyArray<ScratchDecision>;
  readonly bytes: ReadonlyMap<string, number>;
}

/** A walk this long or this large stops; the folders it did not finish count as unmeasured (0). */
const SIZE_WALK_DEADLINE_MS = 10 * 60_000;
const SIZE_WALK_MAX_ENTRIES = 5_000_000;

/** Why `--delete` keeps a folder in a machine root. */
export const MACHINE_ROOT_DELETE_REASON =
  "in a machine scratch folder: only --archive-to moves folders there, --delete keeps them";

/**
 * Decides one root's folders: the shared rules, then a folder a checks copy
 * reads Git objects from stays, and with `--delete` every folder of a
 * machine root stays. Removable folders are measured as the home
 * folder walk measures them (allocated size, links once, never followed).
 */
function planRoot(
  root: ScratchRoot,
  livePaths: ReadonlyArray<ScratchLivePath>,
  now: number,
  olderThanMs: number,
  foldCase: boolean,
  borrowers: Parameters<typeof scratchBorrowReason>[0],
  deleting: boolean,
): RootPlan {
  const entries = readScratchEntries(root.path, root.spellings.slice(1));
  const decisions = decideScratchPrune({
    scratchRoots: root.spellings,
    entries,
    livePaths,
    now,
    olderThanMs,
    foldCase,
  }).map((decision): ScratchDecision => {
    if (decision.action !== "remove") return decision;
    if (deleting && !root.primary)
      return { ...decision, action: "keep", reason: MACHINE_ROOT_DELETE_REASON };
    const reason = scratchBorrowReason(borrowers, [decision.path], foldCase);
    return reason === null ? decision : { ...decision, action: "keep", reason };
  });
  const names = decisions
    .filter((decision) => decision.action === "remove")
    .map((decision) => decision.name);
  const bytes = new Map<string, number>();
  if (names.length > 0) {
    const startedAt = performance.now();
    const walk = walkTreeSync(
      {
        root: root.path,
        parts: [{ key: "scratch", paths: [root.path], children: true, onlyChildren: names }],
        maxEntries: SIZE_WALK_MAX_ENTRIES,
        deadlineMs: SIZE_WALK_DEADLINE_MS,
        measureRest: false,
      },
      NodeFS,
      NodePath,
      () => false,
      () => performance.now() - startedAt,
    );
    for (const child of walk.parts[0]?.children ?? []) bytes.set(child.name, child.bytes);
  }
  return { root, entries, decisions, bytes };
}

/** How many folders this run has acted on, for the exit code when it stops early. */
const progress = { acted: 0 };

export interface ScratchOutcome {
  readonly result: "archived" | "deleted" | "skipped" | "failed" | "partial";
  readonly detail?: string;
}

/**
 * Acts on one folder decided removable, after checking again that no live
 * path in `livePaths` (read just before) overlaps it and that nothing in it
 * changed since the walk.
 */
export function actOnFolder(input: {
  readonly decision: ScratchDecision;
  readonly entry: ScratchEntry | undefined;
  readonly scratchRoots: ReadonlyArray<string>;
  readonly livePaths: ReadonlyArray<ScratchLivePath>;
  readonly archiveDir: string | null;
  readonly olderThanMs: number;
  readonly now: number;
  readonly foldCase: boolean;
  /** Why the folder must stay besides age and use (a checks copy borrows from it), or null. */
  readonly keepReason?: (path: string) => string | null;
  /**
   * Set for a folder in a machine root: it is only ever moved, and stays when
   * a running process works in it or those folders are unknown (null).
   */
  readonly machineRoot?: { readonly processCwds: ReadonlyArray<string> | null };
}): ScratchOutcome {
  const { decision } = input;
  if (input.entry === undefined) return { result: "skipped", detail: "no longer listed" };
  const age = newestTreeMtime(decision.path);
  const [recheck] = decideScratchPrune({
    scratchRoots: input.scratchRoots,
    entries: [{ ...input.entry, age }],
    livePaths: input.livePaths,
    now: input.now,
    olderThanMs: input.olderThanMs,
    foldCase: input.foldCase,
  });
  if (recheck === undefined || recheck.action !== "remove")
    return { result: "skipped", detail: `changed since the check: ${recheck?.reason ?? "gone"}` };
  const keep = input.keepReason?.(decision.path) ?? null;
  if (keep !== null) return { result: "skipped", detail: `changed since the check: ${keep}` };
  if (input.machineRoot !== undefined) {
    if (input.archiveDir === null) return { result: "skipped", detail: MACHINE_ROOT_DELETE_REASON };
    const cwds = input.machineRoot.processCwds;
    if (cwds === null)
      return { result: "skipped", detail: "running processes' working folders are unknown" };
    const spellings = [decision.path, ...input.entry.paths];
    if (cwds.some((cwd) => spellings.some((spelling) => pathInside(spelling, cwd, input.foldCase))))
      return { result: "skipped", detail: "a running process works in it" };
  }
  try {
    if (input.archiveDir !== null)
      return { result: "archived", detail: archiveFolder(decision.path, input.archiveDir) };
    NodeFS.rmSync(decision.path, { recursive: true });
    return { result: "deleted" };
  } catch (cause) {
    if (cause instanceof SourcePartlyRemovedError)
      return { result: "partial", detail: cause.message };
    return { result: "failed", detail: errorText(cause) };
  }
}

function line(
  decision: ScratchDecision,
  outcome: ScratchOutcome | null,
  apply: boolean,
  json: boolean,
  root: string,
  bytes: number | undefined,
): string {
  if (json)
    return JSON.stringify({
      kind: "folder",
      root,
      name: decision.name,
      path: decision.path,
      action: decision.action,
      reason: decision.reason,
      newest: iso(decision.newestMs),
      ...(bytes === undefined ? {} : { apparentBytes: bytes }),
      ...(outcome === null ? {} : { result: outcome.result }),
      ...(outcome?.detail === undefined ? {} : { detail: outcome.detail }),
    });
  const label =
    decision.action === "keep"
      ? "keep"
      : outcome !== null
        ? outcome.result
        : apply
          ? "remove"
          : "would go";
  const detail = outcome?.detail === undefined ? "" : ` -> ${outcome.detail}`;
  const size = bytes === undefined ? "" : ` (${formatStorageFreeSpace(bytes)})`;
  return `${label.padEnd(9)} ${decision.path}  ${decision.reason}${size}${detail}`;
}

export const scratchCommand = Command.make("scratch").pipe(
  Command.withDescription(
    "Clear old folders from <base-dir>/scratch and each machine's scratch folder safely. Chat-thread folders there cannot be recreated.",
  ),
  Command.withSubcommands([pruneCommand]),
);
