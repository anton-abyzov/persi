// @effect-diagnostics nodeBuiltinImport:off - plain async so the cleanup worker and a CLI can both call it.
/**
 * Which folders lost their installed dependencies and build output to the
 * idle-rebuildable cleanup rule, so the next turn of a chat working there is
 * told to install them again instead of failing on a missing package.
 *
 * Kept in `pruned-dependencies.json` in the state folder. The cleanup pass
 * notes a folder after it removed something; a turn start peeks at what lies
 * in its folder and clears it once a provider start carried the note. Both sides are plain async and never throw: a lost note
 * costs one confusing build, while a throw here would cost a cleanup pass or
 * a turn. A corrupt or unreadable file reads as empty.
 *
 * @module prunedDependencyNotice
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ServerConfig from "./config.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as IdAllocator from "./orchestration-v2/IdAllocator.ts";
import type { ProviderAdapterV2SessionRuntime } from "./orchestration-v2/ProviderAdapter.ts";

/** The record's file name in the state folder. */
export const PRUNED_DEPENDENCIES_FILE = "pruned-dependencies.json";
/** Paths kept per folder; the rest is a count. */
export const PRUNED_PATHS_SHOWN = 20;
/** Entries older than this are dropped: the chat has long moved on. */
export const PRUNED_ENTRY_MAX_AGE_MS = 90 * 86_400_000;
/** At most this many folders are kept, newest first. */
export const PRUNED_ENTRIES_MAX = 500;

/** What a turn start is told about one folder. */
export interface PrunedDependencyNotice {
  /** The folder the cleanup pass removed from. */
  readonly folder: string;
  /** Removed paths relative to `folder`, at most {@link PRUNED_PATHS_SHOWN}. */
  readonly paths: ReadonlyArray<string>;
  /** Removed paths not listed in `paths`. */
  readonly morePaths: number;
  /** Epoch milliseconds of the newest removal. */
  readonly removedAt: number;
}

interface FileShape {
  readonly schemaVersion: 1;
  readonly entries: ReadonlyArray<PrunedDependencyNotice>;
}

/** One write or take at a time per state folder, so a note never overwrites a take. */
const queues = new Map<string, Promise<unknown>>();

function serialized<A>(stateDir: string, task: () => Promise<A>): Promise<A> {
  const key = NodePath.resolve(stateDir);
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

function isEntry(value: unknown): value is PrunedDependencyNotice {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.folder === "string" &&
    NodePath.isAbsolute(entry.folder) &&
    typeof entry.removedAt === "number" &&
    Number.isFinite(entry.removedAt) &&
    typeof entry.morePaths === "number" &&
    Number.isInteger(entry.morePaths) &&
    entry.morePaths >= 0 &&
    Array.isArray(entry.paths) &&
    entry.paths.every((path) => typeof path === "string" && isRelativeInside(path))
  );
}

/** A relative path that stays inside its folder: never absolute, never `..`. */
function isRelativeInside(path: string): boolean {
  if (path === "" || NodePath.isAbsolute(path)) return false;
  const back = NodePath.relative(NodePath.resolve("/r"), NodePath.resolve("/r", path));
  return back !== "" && !back.startsWith("..") && !NodePath.isAbsolute(back);
}

async function readEntries(stateDir: string): Promise<Array<PrunedDependencyNotice>> {
  try {
    const parsed: unknown = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, PRUNED_DEPENDENCIES_FILE), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return [];
    const file = parsed as Partial<FileShape>;
    if (file.schemaVersion !== 1 || !Array.isArray(file.entries)) return [];
    return file.entries.filter(isEntry);
  } catch {
    return [];
  }
}

/** Drops old and surplus entries; a removal dated in the future counts as now. */
function kept(entries: ReadonlyArray<PrunedDependencyNotice>, now: number) {
  return entries
    .filter((entry) => now - Math.min(entry.removedAt, now) <= PRUNED_ENTRY_MAX_AGE_MS)
    .toSorted((a, b) => b.removedAt - a.removedAt)
    .slice(0, PRUNED_ENTRIES_MAX);
}

async function writeEntries(
  stateDir: string,
  entries: ReadonlyArray<PrunedDependencyNotice>,
): Promise<void> {
  const target = NodePath.join(stateDir, PRUNED_DEPENDENCIES_FILE);
  if (entries.length === 0) {
    await NodeFSP.rm(target, { force: true });
    return;
  }
  await NodeFSP.mkdir(stateDir, { recursive: true });
  const temp = `${target}.${NodeCrypto.randomUUID()}.tmp`;
  const file: FileShape = { schemaVersion: 1, entries };
  try {
    await NodeFSP.writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await NodeFSP.rename(temp, target);
  } finally {
    await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
  }
}

/** The folder's real path when it can be read, else its resolved path. */
async function canonical(folder: string): Promise<string> {
  const resolved = NodePath.resolve(folder);
  return NodeFSP.realpath(resolved).catch(() => resolved);
}

function samePathOrNested(a: string, b: string): boolean {
  if (a === b) return true;
  const inside = (child: string, parent: string) =>
    child.startsWith(parent.endsWith(NodePath.sep) ? parent : `${parent}${NodePath.sep}`);
  return inside(a, b) || inside(b, a);
}

/**
 * Records that the cleanup pass removed `paths` (absolute, or relative to
 * `folder`) from `folder`. Merges with an earlier entry for the same folder.
 * Never throws.
 */
export async function notePrunedDependencies(
  stateDir: string,
  input: { readonly folder: string; readonly paths: ReadonlyArray<string>; readonly now: number },
): Promise<void> {
  try {
    if (input.paths.length === 0 || !Number.isFinite(input.now)) return;
    const folder = await canonical(input.folder);
    const lexical = NodePath.resolve(input.folder);
    const removed = input.paths
      .map((path) => {
        const absolute = NodePath.resolve(lexical, path);
        const fromLexical = NodePath.relative(lexical, absolute);
        return isRelativeInside(fromLexical) ? fromLexical : NodePath.relative(folder, absolute);
      })
      .filter(isRelativeInside);
    if (removed.length === 0) return;
    await serialized(stateDir, async () => {
      const entries = await readEntries(stateDir);
      const earlier = entries.find((entry) => entry.folder === folder);
      const all = [...new Set([...removed, ...(earlier?.paths ?? [])])];
      const entry: PrunedDependencyNotice = {
        folder,
        paths: all.slice(0, PRUNED_PATHS_SHOWN),
        morePaths:
          all.length - Math.min(all.length, PRUNED_PATHS_SHOWN) + (earlier?.morePaths ?? 0),
        removedAt: Math.max(input.now, earlier?.removedAt ?? 0),
      };
      await writeEntries(
        stateDir,
        kept([entry, ...entries.filter((other) => other !== earlier)], input.now),
      );
    });
  } catch {
    // Best effort: the next turn simply is not told.
  }
}

async function exists(path: string): Promise<boolean> {
  return NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * One recorded entry's share of a notice: the paths of the entry that lie in
 * the turn's folder, and whether that is all of the entry. A clear removes
 * exactly these, so another folder's paths in the same entry stay.
 */
export interface PrunedDependencySource {
  readonly folder: string;
  readonly removedAt: number;
  /** Paths relative to `folder` that this notice covers. */
  readonly paths: ReadonlyArray<string>;
  /** Unlisted removals told as a count; only when the whole entry lies in the turn's folder. */
  readonly morePaths: number;
}

/** A notice with the entry shares it covers, for {@link clearPrunedDependencyNotice}. */
export interface PrunedDependencyClaim extends PrunedDependencyNotice {
  readonly sources: ReadonlyArray<PrunedDependencySource>;
}

/** `paths` minus `taken`; the entry, or null when no listed path is left. */
function withoutPaths(
  entry: PrunedDependencyNotice,
  taken: ReadonlyArray<string>,
  morePaths: number,
): PrunedDependencyNotice | null {
  const paths = entry.paths.filter((path) => !taken.includes(path));
  if (paths.length === 0) return null;
  return { ...entry, paths, morePaths: Math.max(0, entry.morePaths - morePaths) };
}

/**
 * Finds what to tell a turn in the first of `folders` that has anything: every
 * recorded entry equal to it, inside it, or around it, each path re-expressed
 * relative to that folder. From an entry around the folder only the paths
 * inside the folder count; a sibling worktree's paths stay for its own chat.
 * Paths that exist again (someone reinstalled) are cleared silently. Nothing
 * else is cleared: call {@link clearPrunedDependencyNotice} once the note was
 * delivered. Never throws; null when there is nothing to tell.
 */
export async function peekPrunedDependencyNotice(
  stateDir: string,
  folders: ReadonlyArray<string>,
  now: number,
): Promise<PrunedDependencyClaim | null> {
  try {
    const wanted = await Promise.all(
      folders.map(async (folder) => [
        ...new Set([await canonical(folder), NodePath.resolve(folder)]),
      ]),
    );
    return await serialized(stateDir, async () => {
      const stored = await readEntries(stateDir);
      if (stored.length === 0) return null;
      let entries = kept(stored, now);
      let changed = entries.length !== stored.length;
      let found: PrunedDependencyClaim | null = null;
      for (const candidates of wanted) {
        const sources: Array<PrunedDependencySource> = [];
        const shown: Array<string> = [];
        let turnFolder = candidates[0]!;
        const next: Array<PrunedDependencyNotice> = [];
        for (const entry of entries) {
          const folder = candidates.find((candidate) => samePathOrNested(entry.folder, candidate));
          const claimed =
            folder === undefined
              ? []
              : entry.paths.flatMap((path) => {
                  const inTurn = NodePath.relative(folder, NodePath.join(entry.folder, path));
                  return isRelativeInside(inTurn) ? [{ path, inTurn }] : [];
                });
          if (folder === undefined || claimed.length === 0) {
            next.push(entry);
            continue;
          }
          const back = await Promise.all(
            claimed.map(({ path }) => exists(NodePath.join(entry.folder, path))),
          );
          const missing = claimed.filter((_, index) => !back[index]);
          if (missing.length === 0) {
            // Reinstalled: the claimed paths go without a word.
            const rest = withoutPaths(
              entry,
              claimed.map(({ path }) => path),
              0,
            );
            if (rest !== null) next.push(rest);
            changed = true;
            continue;
          }
          next.push(entry);
          turnFolder = folder;
          const whole = claimed.length === entry.paths.length;
          shown.push(...missing.map(({ inTurn }) => inTurn));
          sources.push({
            folder: entry.folder,
            removedAt: entry.removedAt,
            paths: claimed.map(({ path }) => path),
            morePaths: whole ? entry.morePaths : 0,
          });
        }
        entries = next;
        if (sources.length === 0) continue;
        const paths = [...new Set(shown)];
        found = {
          folder: turnFolder,
          paths: paths.slice(0, PRUNED_PATHS_SHOWN),
          morePaths:
            Math.max(0, paths.length - PRUNED_PATHS_SHOWN) +
            sources.reduce((sum, source) => sum + source.morePaths, 0),
          removedAt: Math.max(...sources.map((source) => source.removedAt)),
          sources,
        };
        break;
      }
      if (changed) await writeEntries(stateDir, entries);
      return found;
    });
  } catch {
    return null;
  }
}

/**
 * Clears what `claim` covers, once the note reached the agent. An entry noted
 * again since the peek (a newer removal) stays, so that removal is told too.
 * Never throws.
 */
export async function clearPrunedDependencyNotice(
  stateDir: string,
  claim: PrunedDependencyClaim,
): Promise<void> {
  try {
    await serialized(stateDir, async () => {
      const entries = await readEntries(stateDir);
      let changed = false;
      const next = entries.flatMap((entry) => {
        const source = claim.sources.find(
          (candidate) =>
            candidate.folder === entry.folder && candidate.removedAt === entry.removedAt,
        );
        if (source === undefined) return [entry];
        changed = true;
        const rest = withoutPaths(entry, source.paths, source.morePaths);
        return rest === null ? [] : [rest];
      });
      if (changed) await writeEntries(stateDir, next);
    });
  } catch {
    // Best effort: the next turn is told again.
  }
}

/**
 * {@link peekPrunedDependencyNotice}, then {@link clearPrunedDependencyNotice}
 * at once, for a caller that delivers the notice itself (a CLI or a test).
 */
export async function takePrunedDependencyNotice(
  stateDir: string,
  folders: ReadonlyArray<string>,
  now: number,
): Promise<PrunedDependencyClaim | null> {
  const claim = await peekPrunedDependencyNotice(stateDir, folders, now);
  if (claim !== null) await clearPrunedDependencyNotice(stateDir, claim);
  return claim;
}

/** The sentence both the person and the agent read. */
export function prunedDependencyMessage(notice: PrunedDependencyNotice): string {
  const listed = notice.paths.join(", ");
  const more = notice.morePaths > 0 ? ` and ${notice.morePaths} more` : "";
  return (
    `Cleanup removed node_modules and build output from this folder after 3 idle days: ${listed}${more}. ` +
    "Install the dependencies again before you build or test (for example pnpm install)."
  );
}

/**
 * A command or skill line is read by the provider from the start of the
 * text, so nothing may go in front of it (as in openDecisionNote.ts). Such a
 * turn, and one with no text, leaves the notice for the next turn.
 */
const COMMAND_LINE = /^\s*[/$]/u;

/** Whether a turn with this provider text can carry the note. */
export function canCarryPrunedDependencyNote(text: string): boolean {
  return text.trim() !== "" && !COMMAND_LINE.test(text);
}

/** The provider text with the note for the agent in front; unchanged without a notice. */
export function withPrunedDependencyNote(
  text: string,
  notice: PrunedDependencyNotice | null,
): string {
  if (notice === null || !canCarryPrunedDependencyNote(text)) return text;
  return `${prunedDependencyNote(notice)}\n\n${text}`;
}

/** The note as the agent reads it. */
function prunedDependencyNote(notice: PrunedDependencyNotice): string {
  return `[Persi: ${prunedDependencyMessage(notice)}]`;
}

/**
 * The session with one change: once a provider start succeeds with the note
 * in its text, the claim is cleared. A start that fails, or one whose text
 * was replaced on the way (a restart continuation), leaves the notice for the
 * next turn.
 */
export function clearPrunedDependencyOnDelivery(
  session: ProviderAdapterV2SessionRuntime,
  stateDir: string,
  claim: PrunedDependencyClaim,
): ProviderAdapterV2SessionRuntime {
  const note = prunedDependencyNote(claim);
  let pending = true;
  return {
    ...session,
    startTurn: (turnInput) =>
      session.startTurn(turnInput).pipe(
        Effect.tap(() => {
          if (!pending || !turnInput.message.text.includes(note)) return Effect.void;
          pending = false;
          return Effect.promise(() => clearPrunedDependencyNotice(stateDir, claim));
        }),
      ),
  };
}

/** A turn's provider text, and the session wrapper that clears the notice once delivered. */
export interface PrunedDependencyTurn {
  readonly text: string;
  readonly clearOnDelivery: (
    session: ProviderAdapterV2SessionRuntime,
  ) => ProviderAdapterV2SessionRuntime;
}

const untold = (text: string): PrunedDependencyTurn => ({
  text,
  clearOnDelivery: (session) => session,
});

/**
 * At a turn start in a worktree: peeks at the folder's notice, records it on
 * the run as a system notice for the person, and returns the provider text
 * with the same sentence in front for the agent. The notice is cleared only
 * by the session from `clearOnDelivery`, after a start carried it. Never
 * fails and waits at most two seconds: a turn is never held up by it, and on
 * any failure the text goes out unchanged and the notice stays.
 */
export const makePrunedDependencyTurnNotice = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (input: {
    readonly run: Pick<
      OrchestrationV2Run,
      "id" | "threadId" | "ordinal" | "rootNodeId" | "providerInstanceId"
    >;
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
    readonly worktreePath: string | null;
    readonly text: string;
  }) =>
    Effect.gen(function* () {
      const rootNodeId = input.run.rootNodeId;
      if (
        input.worktreePath === null ||
        rootNodeId === null ||
        !canCarryPrunedDependencyNote(input.text)
      )
        return untold(input.text);
      const now = yield* DateTime.now;
      const folder = input.worktreePath;
      const claim = yield* Effect.promise(() =>
        peekPrunedDependencyNotice(stateDir, [folder], DateTime.toEpochMillis(now)),
      );
      if (claim === null) return untold(input.text);
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
            type: "turn-item.updated",
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: rootNodeId,
            providerInstanceId: input.run.providerInstanceId,
            occurredAt: now,
            payload: {
              // One item per run: a retried start updates it, never adds one.
              id: idAllocator.derive.runSignalTurnItem({
                runId: input.run.id,
                signal: "dependencies-pruned",
              }),
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: rootNodeId,
              providerThreadId: input.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // Before the skipped-folders notice (- 2), imported context (- 1) and the user message.
              ordinal: input.run.ordinal * 100 - 3,
              status: "completed",
              title: "Dependencies were removed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: prunedDependencyMessage(claim),
            },
          },
        ],
      });
      return {
        text: withPrunedDependencyNote(input.text, claim),
        clearOnDelivery: (session) => clearPrunedDependencyOnDelivery(session, stateDir, claim),
      } satisfies PrunedDependencyTurn;
    }).pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.succeed(untold(input.text)),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not tell the chat its dependencies were removed", cause).pipe(
          Effect.as(untold(input.text)),
        ),
      ),
    );
});
