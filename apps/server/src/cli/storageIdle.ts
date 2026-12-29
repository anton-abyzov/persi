// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- checks the database file exists before the read-only open, as clones sweep does; the synchronous apply guard reads the time.
/**
 * `specweave-studio storage idle`: list what the idle rule of the storage
 * cleanup would remove (Git-ignored `node_modules` and generated output in
 * worktree folders nobody used for three days), with the reason each folder
 * stays or goes and its size. The rules are in idleRebuildablePrune.ts; the
 * running service applies them (Settings: `storageCleanup.removeIdleRebuildable`).
 *
 * It only prints the plan. `--apply --only <folder>` removes from that one
 * folder, after the same checks ran again, and only while the setting is on.
 *
 * It reads the live database read-only, as `clones sweep` does. It sees a
 * chat's runs, pending questions and sessions there, but not a queue of
 * messages the app holds in memory, so the service stays the one that applies
 * the rule to every folder.
 *
 * Sizes are apparent: what a disk usage walk reports. Files a volume shares
 * between copies count in full, so the free space gained can be smaller.
 *
 * Exit codes: 0 done, 1 the named folder lost nothing, 2 refused (no readable
 * database, the setting off with --apply, bad flags). Nothing is removed when
 * it exits 2.
 */
import * as NodeFS from "node:fs";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { otherHomeUses, readOtherHomesLivePaths } from "../accountLivePaths.ts";
import {
  decodeWorktreeBindings,
  pathSpellings,
  withBusyThreads,
  WORKTREE_OWNER_BUSY_SQL,
  WORKTREE_OWNER_PROJECTS_SQL,
  WORKTREE_OWNER_SESSIONS_SQL,
  WORKTREE_OWNER_THREADS_SQL,
  type WorktreeOwnerRows,
  worktreeOwnersOf,
  worktreeSessionAtRest,
} from "../git/worktreeOwnership.ts";
import { listProcessCwds } from "../homeUsage/processCwds.ts";
import { discoverScratchRoots } from "../homeUsage/scratchRoots.ts";
import {
  idleFolderUse,
  type IdleFolderUse,
  type IdleRebuildableContext,
  type IdleRebuildableDecision,
  planIdleRebuildable,
  pruneIdleRebuildable,
} from "../idleRebuildablePrune.ts";
import { isSafeManagedWorktreeRoot } from "../mergedCloneSweep.ts";
import { openLiveDatabaseReadOnly } from "../persistence/liveDatabaseSnapshot.ts";
import { notePrunedDependencies } from "../prunedDependencyNotice.ts";
import { casesFoldOn, errorText } from "../scratchPrune.ts";
import { recordStorageCleanupFreed } from "../storageCleanupLedger.ts";
import { findAnotherInstanceDatabaseSync } from "../verifyDependencyPrune.ts";
import { readWorktreeRoots } from "./clones.ts";
import { baseDirFlag } from "./config.ts";
import { resolveHome } from "./db.ts";

export class StorageIdleError extends Schema.TaggedError<StorageIdleError>()("StorageIdleError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Exit code when the command refused to run. Nothing was removed. */
export const STORAGE_IDLE_REFUSED = 2;

const refuse = (reason: string) => new StorageIdleError({ reason });

/**
 * Reads `storageCleanup.removeIdleRebuildable` from `settings.json`. True when
 * the file or the key is absent, as the settings default it; a file that
 * cannot be read or parsed is no answer, so nothing is removed.
 */
export function readRemoveIdleRebuildableSetting(
  settingsPath: string,
):
  | { readonly ok: true; readonly enabled: boolean }
  | { readonly ok: false; readonly reason: string } {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(settingsPath, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, enabled: true };
    return { ok: false, reason: `cannot read ${settingsPath}: ${errorText(cause)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return { ok: false, reason: `cannot parse ${settingsPath}: ${errorText(cause)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return { ok: false, reason: `invalid settings JSON in ${settingsPath}` };
  const cleanup = (parsed as { readonly storageCleanup?: unknown }).storageCleanup;
  if (cleanup === undefined) return { ok: true, enabled: true };
  if (typeof cleanup !== "object" || cleanup === null || Array.isArray(cleanup))
    return { ok: false, reason: `invalid storageCleanup setting in ${settingsPath}` };
  const flag = (cleanup as { readonly removeIdleRebuildable?: unknown }).removeIdleRebuildable;
  if (flag === undefined) return { ok: true, enabled: true };
  if (typeof flag !== "boolean")
    return { ok: false, reason: `invalid removeIdleRebuildable setting in ${settingsPath}` };
  return { ok: true, enabled: flag };
}

/** Why an apply may not remove anything now, or null when it may. */
function settingRefusal(settingsPath: string): string | null {
  const setting = readRemoveIdleRebuildableSetting(settingsPath);
  if (!setting.ok) return `cannot read settings, so nothing is removed: ${setting.reason}`;
  if (!setting.enabled)
    return "storageCleanup.removeIdleRebuildable is disabled in settings.json; nothing was removed.";
  return null;
}

/** Chats waiting for an answer or an approval. */
const PENDING_REQUESTS_SQL = `
  SELECT DISTINCT thread_id FROM orchestration_v2_projection_runtime_requests
  WHERE status = 'pending'
`;
/** The newest stored sign of use of each chat. */
const THREAD_ACTIVITY_SQL = `
  SELECT t.thread_id, t.created_at,
    (SELECT MAX(r.requested_at) FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = t.thread_id) AS requested_at,
    (SELECT MAX(r.completed_at) FROM orchestration_v2_projection_runs r
      WHERE r.thread_id = t.thread_id) AS completed_at,
    (SELECT MAX(m.created_at) FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = t.thread_id AND m.role = 'user') AS user_message_at
  FROM orchestration_v2_projection_threads t
`;

interface ActivityRow {
  readonly thread_id: string;
  readonly created_at: string | null;
  readonly requested_at: string | null;
  readonly completed_at: string | null;
  readonly user_message_at: string | null;
}

interface StoreRows extends WorktreeOwnerRows {
  readonly pending: ReadonlyArray<{ readonly thread_id: string }>;
  readonly activity: ReadonlyArray<ActivityRow>;
}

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
          threads: withBusyThreads(all(WORKTREE_OWNER_THREADS_SQL), all(WORKTREE_OWNER_BUSY_SQL)),
          sessions: all(WORKTREE_OWNER_SESSIONS_SQL),
          pending: all(PENDING_REQUESTS_SQL),
          activity: all(THREAD_ACTIVITY_SQL),
        };
      } finally {
        database.close();
      }
    },
    catch: (cause) =>
      refuse(`cannot read the database, so nothing is removed: ${errorText(cause)}`),
  });

/**
 * The newest of a chat's stored times; null when it has none that parses, or
 * when one is unreadable: an unknown time never counts as long ago.
 */
export function storedChatActivityAt(row: ActivityRow | undefined): number | null {
  if (row === undefined) return null;
  let newest: number | null = null;
  for (const value of [row.created_at, row.requested_at, row.completed_at, row.user_message_at]) {
    if (value === null || value === undefined) continue;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) return null;
    newest = newest === null ? at : Math.max(newest, at);
  }
  return newest;
}

/** The projects whose worktree cleanup is off in settings.json; null when it cannot be read. */
function cleanupOffProjects(settingsPath: string): ReadonlySet<string> | null {
  let text: string;
  try {
    text = NodeFS.readFileSync(settingsPath, "utf8");
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? new Set() : null;
  }
  try {
    const parsed = JSON.parse(text) as { readonly projectSettingsOverrides?: unknown };
    const overrides = parsed?.projectSettingsOverrides;
    const off = new Set<string>();
    if (overrides && typeof overrides === "object")
      for (const [projectId, value] of Object.entries(overrides as Record<string, unknown>)) {
        const mode = (value as { readonly worktreeCleanup?: { readonly mode?: unknown } } | null)
          ?.worktreeCleanup?.mode;
        if (mode === "off") off.add(projectId);
      }
    return off;
  } catch {
    return null;
  }
}

const json = (value: unknown): string => JSON.stringify(value);

const GIB = 1024 ** 3;
const gib = (bytes: number) => `${(bytes / GIB).toFixed(2)} GiB`;

const bytesOf = (decision: IdleRebuildableDecision) =>
  decision.targets.reduce((total, target) => total + (target.apparentBytes ?? 0), 0);

/** The part in files with no other hard link: an upper bound on what removing it frees. */
const unsharedOf = (decision: IdleRebuildableDecision) =>
  decision.targets.reduce((total, target) => total + (target.unsharedBytes ?? 0), 0);

function line(decision: IdleRebuildableDecision, json: boolean): string {
  if (json)
    return JSON.stringify({
      folder: decision.folder,
      rule: decision.rule,
      action: decision.action,
      reason: decision.reason,
      lastUsedAt: decision.lastUsedAt === null ? null : new Date(decision.lastUsedAt).toISOString(),
      apparentBytes: bytesOf(decision),
      unsharedBytes: unsharedOf(decision),
      targets: decision.targets.map((target) => ({
        path: target.path,
        kind: target.kind,
        apparentBytes: target.apparentBytes,
      })),
    });
  const size =
    decision.action === "prune"
      ? `  ${gib(bytesOf(decision))} apparent, ${gib(unsharedOf(decision))} not hard-linked`
      : "";
  return `${decision.action === "prune" ? "would remove" : "keep".padEnd(12)} ${decision.rule.padEnd(18)} ${decision.folder}${size}: ${decision.reason}`;
}

const idleCommand = Command.make("idle", {
  baseDir: baseDirFlag,
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Remove from the folder named with --only instead of only listing."),
    Flag.withDefault(false),
  ),
  only: Flag.String("only").pipe(
    Flag.withDescription("Look at this one worktree folder only. Required with --apply."),
    Flag.optional,
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print one JSON line per folder, then a summary line."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "List the Git-ignored node_modules and generated output the storage cleanup would remove from worktree folders unused for three days, with the reason each folder stays or goes. Sizes are apparent. Prints a dry run; --apply --only <folder> removes from that one folder while storageCleanup.removeIdleRebuildable is on.",
  ),
  Command.withHandler(
    Effect.fn("cli.storage.idle")(
      function* (flags) {
        if (flags.apply && Option.isNone(flags.only))
          return yield* refuse(
            "--apply needs --only <folder>: the running app applies the rule to every folder.",
          );
        const { home, paths } = yield* resolveHome(flags.baseDir);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcessPlatform;
        const foldCase = casesFoldOn(platform);
        const stateDir = path.dirname(paths.dbPath);
        const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
        const runPromise = Effect.runPromiseWith(services);

        if (flags.apply) {
          const refusal = settingRefusal(paths.settingsPath);
          if (refusal !== null) return yield* refuse(refusal);
          const sibling = findAnotherInstanceDatabaseSync(home, stateDir, foldCase);
          if (!sibling.ok)
            return yield* refuse(
              `cannot check for sibling app instances, so nothing is removed: ${sibling.reason}`,
            );
          if (sibling.otherDb !== null)
            return yield* refuse(
              `another Persi instance keeps a database at ${sibling.otherDb}, so nothing is removed.`,
            );
        }

        // A listing reads the store once a minute; a removal reads it every time.
        const storeMaxAgeMs = flags.apply ? 0 : 60_000;
        let cached: { readonly at: number; readonly rows: StoreRows } | null = null;
        const store = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (cached !== null && now - cached.at < storeMaxAgeMs) return cached.rows;
          const rows = yield* readStore(paths.dbPath);
          cached = { at: now, rows };
          return rows;
        });
        const usage = (folder: string): Promise<IdleFolderUse> =>
          runPromise(
            Effect.gen(function* () {
              const rows = yield* store;
              const bindings = yield* decodeWorktreeBindings(rows);
              const spellings = yield* pathSpellings(folder);
              const around = yield* worktreeOwnersOf(bindings, spellings, {
                match: "overlapping",
              });
              const within = yield* worktreeOwnersOf(bindings, spellings, { match: "within" });
              const pending = new Set(rows.pending.map((row) => row.thread_id));
              const activity = new Map(rows.activity.map((row) => [row.thread_id, row]));
              const off = cleanupOffProjects(paths.settingsPath);
              const others = readOtherHomesLivePaths(home, yield* Clock.currentTimeMillis);
              return idleFolderUse({
                chats: around.threads.map((owner) => ({
                  title: owner.title,
                  idle: !owner.deleted && owner.busy === false && !pending.has(owner.threadId),
                  activityAt: storedChatActivityAt(activity.get(owner.threadId)),
                  cleanupPending: owner.cleanupPending,
                })),
                workingSession: around.sessions.some((session) => !worktreeSessionAtRest(session)),
                // Terminals live in the app; a shell in the folder shows as a process there.
                terminalOpen: false,
                holdsProject: within.projects.length > 0,
                usedElsewhere: spellings.some((spelling) =>
                  otherHomeUses(others, spelling, foldCase),
                ),
                cleanupOff:
                  off === null ||
                  around.threads.some(
                    (owner) => owner.projectId !== null && off.has(owner.projectId),
                  ),
              });
            }).pipe(
              Effect.orElseSucceed((): IdleFolderUse => ({
                blocker: "Who uses it could not be read.",
                chatActivityAt: null,
              })),
            ),
          );

        // The first read refuses the run when the database cannot be read at all.
        yield* store;
        const roots: Array<string> = [];
        for (const directory of readWorktreeRoots(paths.settingsPath, paths.worktreesDir, path)) {
          if (!isSafeManagedWorktreeRoot(directory, home, foldCase)) continue;
          const root = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => null));
          if (root !== null && !roots.includes(root)) roots.push(root);
        }
        const scratch = yield* Effect.promise(() => discoverScratchRoots({ baseDir: home }));
        const context = {
          roots,
          scratchRoots: scratch.roots.map((root) => root.path),
          now: yield* Clock.currentTimeMillis,
          platform,
          usage,
          processCwds: () => runPromise(listProcessCwds(platform)),
          includeChatWorktrees: true,
        } satisfies IdleRebuildableContext;

        const only = Option.isSome(flags.only)
          ? yield* fs
              .realPath(flags.only.value)
              .pipe(Effect.mapError(() => refuse("--only names no folder that exists.")))
          : undefined;
        const decisions = yield* Effect.promise(() =>
          planIdleRebuildable(context, {
            measure: !flags.apply,
            ...(only === undefined ? {} : { only }),
          }),
        );
        if (only !== undefined && decisions.length === 0)
          return yield* refuse(`${only} is not a folder the idle rule looks at.`);

        if (!flags.apply) {
          const measured = decisions;
          const byRule = new Map<string, { folders: number; bytes: number; unshared: number }>();
          const kept = new Map<string, number>();
          for (const decision of measured) {
            yield* Console.log(line(decision, flags.json));
            if (decision.action === "prune") {
              const total = byRule.get(decision.rule) ?? { folders: 0, bytes: 0, unshared: 0 };
              byRule.set(decision.rule, {
                folders: total.folders + 1,
                bytes: total.bytes + bytesOf(decision),
                unshared: total.unshared + unsharedOf(decision),
              });
            } else kept.set(decision.reason, (kept.get(decision.reason) ?? 0) + 1);
          }
          const totalBytes = [...byRule.values()].reduce((sum, rule) => sum + rule.bytes, 0);
          const totalUnshared = [...byRule.values()].reduce((sum, rule) => sum + rule.unshared, 0);
          if (flags.json)
            yield* Console.log(
              json({
                summary: true,
                apparentBytes: totalBytes,
                unsharedBytes: totalUnshared,
                rules: Object.fromEntries(byRule),
                kept: Object.fromEntries(kept),
              }),
            );
          else
            yield* Console.log(
              [
                "",
                `Would remove ${gib(totalBytes)} (apparent) from ${[...byRule.values()].reduce((sum, rule) => sum + rule.folders, 0)} folders. Nothing was removed.`,
                `${gib(totalUnshared)} of it is in files with no other hard link. A volume that clones files (APFS) still shares those with a package store, so free space can rise by much less.`,
                ...[...byRule].map(
                  ([rule, total]) =>
                    `  ${rule}: ${total.folders} folders, ${gib(total.bytes)} apparent, ${gib(total.unshared)} not hard-linked`,
                ),
                ...[...kept]
                  .toSorted((left, right) => right[1] - left[1])
                  .map(([reason, count]) => `  kept ${count}: ${reason}`),
              ].join("\n"),
            );
          return;
        }

        const decision = decisions[0]!;
        // A chat's folder may have messages queued that only the app sees.
        if (decision.rule === "chat-worktree")
          return yield* refuse(
            "a chat records this folder, so the running app prunes it; nothing was removed.",
          );
        if (decision.action !== "prune") {
          yield* Console.log(line(decision, flags.json));
          process.exitCode = 1;
          return;
        }
        // The setting may have been turned off while the folder was checked.
        const refusal = settingRefusal(paths.settingsPath);
        if (refusal !== null) return yield* refuse(refusal);
        const now = yield* Clock.currentTimeMillis;
        // The service prunes its own chats' folders; here the person named this one.
        const result = yield* pruneIdleRebuildable(decision, { ...context, now }, { fs, path });
        if (result.removed.length > 0) {
          yield* Effect.promise(() =>
            recordStorageCleanupFreed({ stateDir, removals: result.removed, now }),
          );
          yield* Effect.promise(() =>
            notePrunedDependencies(stateDir, {
              folder: decision.folder,
              paths: result.removed.map((removal) => removal.path),
              now,
            }),
          );
        } else process.exitCode = 1;
        const bytes = result.removed.reduce((sum, r) => sum + (r.apparentBytes ?? 0), 0);
        yield* Console.log(
          flags.json
            ? json({ folder: decision.folder, ...result, apparentBytes: bytes })
            : [
                ...result.removed.map(
                  (removal) =>
                    `removed ${removal.path}  ${removal.apparentBytes === null ? "size unknown" : `${gib(removal.apparentBytes)} apparent`}`,
                ),
                ...result.skipped.map((reason) => `kept: ${reason}`),
                `Removed ${gib(bytes)} (apparent) from ${decision.folder}.`,
              ].join("\n"),
        );
      },
      Effect.catchCause((cause) => {
        // Ctrl-C stays an interrupt, not a refusal.
        if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
        const error = Cause.squash(cause);
        return Console.error(
          `storage idle: ${error instanceof Error ? error.message : String(error)}`,
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = STORAGE_IDLE_REFUSED;
            }),
          ),
        );
      }),
    ),
  ),
);

export const storageCommand = Command.make("storage").pipe(
  Command.withDescription("Show what the storage cleanup would remove."),
  Command.withSubcommands([idleCommand]),
);
