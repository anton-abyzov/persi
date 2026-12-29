// @effect-diagnostics nodeBuiltinImport:off - shared with the CLI, which removes machines without a server.
/**
 * Machines the owner removed from this one's list, and so from this machine's Persi
 * (1448 AC-07). The removal writes a dated note before anything else, so a server that
 * stops, or a removal made from the command line while no server runs, never leaves the
 * removed machine on the link. While a note waits, this machine shares nothing of Persi
 * with that machine. `PersonalShare.forgetRemoved` takes the machine out of the confirmed
 * list and the link, then marks the note done.
 *
 * A done note stays, for a link does not remember a machine it did not list: it keeps
 * the machine from coming back through another member's list, until its owner turns
 * Persi on there again after the removal (`removalStands`) or confirms it here again.
 *
 * Small files per machine, so two removals never overwrite each other: the removal's
 * time, and the time of the removal that is done. A note is ended by its own time, never
 * deleted, so ending one cannot take away a later removal written at the same moment.
 *
 * @module personalRemovalNotes
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId } from "@specweave-studio/contracts";
import type { PairReach } from "@specweave-studio/shared/linkedPairSync";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";

const FOLDER = "personal-removals";
const NOTED = "machine-";
const DONE = "done-";
/** After the time in a done file: the owner's newer word ended that removal. */
const ENDED = " ended";

/** One removal: which machine, when, and whether it is still to be carried out here. */
export interface PersonalRemovalNote {
  readonly environmentId: EnvironmentId;
  readonly removedAt: string;
  readonly waiting: boolean;
}

/** The notes could not be read or written; callers then share nothing. */
export class PersonalRemovalNotesError extends Data.TaggedError("PersonalRemovalNotesError")<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Could not read which machines were removed from Persi on this machine.";
  }
}

const fileOf = (stateDir: string, prefix: string, environmentId: string) =>
  NodePath.join(stateDir, FOLDER, `${prefix}${encodeURIComponent(environmentId)}`);

/** Writes one file whole: a reader sees the old text or the new one, never a part. */
async function writeWhole(stateDir: string, target: string, text: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.join(stateDir, FOLDER), { recursive: true, mode: 0o700 });
  const draft = NodePath.join(stateDir, FOLDER, `writing-${NodeCrypto.randomUUID()}`);
  try {
    const file = await NodeFSP.open(draft, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(draft, target);
  } catch (error) {
    await NodeFSP.rm(draft, { force: true });
    throw error;
  }
}

/** Null when there is no such file. */
const readOf = (path: string) =>
  NodeFSP.readFile(path, "utf8").catch((error: unknown) => {
    if ((error as { readonly code?: unknown }).code === "ENOENT") return null;
    throw error;
  });

/** Notes that the owner removed `environmentId` at `removedAt`; on disk once this returns. */
export const notePersonalRemoval = (
  stateDir: string,
  environmentId: string,
  removedAt: string,
): Promise<void> => writeWhole(stateDir, fileOf(stateDir, NOTED, environmentId), removedAt);

/** Every removal this machine remembers; none when no machine was ever removed. */
export async function readPersonalRemovals(
  stateDir: string,
): Promise<ReadonlyArray<PersonalRemovalNote>> {
  const names = await NodeFSP.readdir(NodePath.join(stateDir, FOLDER)).catch((error: unknown) => {
    if ((error as { readonly code?: unknown }).code === "ENOENT") return [];
    throw error;
  });
  const notes: PersonalRemovalNote[] = [];
  for (const name of names) {
    if (!name.startsWith(NOTED)) continue;
    const environmentId = EnvironmentId.make(decodeURIComponent(name.slice(NOTED.length)));
    const removedAt = await readOf(fileOf(stateDir, NOTED, environmentId));
    if (removedAt === null) continue;
    const done = await readOf(fileOf(stateDir, DONE, environmentId));
    if (done === `${removedAt}${ENDED}`) continue;
    notes.push({ environmentId, removedAt, waiting: done !== removedAt });
  }
  return notes;
}

const waitingOf = (notes: ReadonlyArray<PersonalRemovalNote>): ReadonlySet<EnvironmentId> =>
  new Set(notes.filter((note) => note.waiting).map((note) => note.environmentId));

/** The machines whose removal is not carried out here yet. */
export const pendingPersonalRemovals = (stateDir: string): Promise<ReadonlySet<EnvironmentId>> =>
  readPersonalRemovals(stateDir).then(waitingOf);

/** The notes of one server, as effects. */
export interface PersonalRemovalNotes {
  readonly all: Effect.Effect<ReadonlyArray<PersonalRemovalNote>, PersonalRemovalNotesError>;
  /** The machines whose removal is not carried out here yet. */
  readonly pending: Effect.Effect<ReadonlySet<EnvironmentId>, PersonalRemovalNotesError>;
  /** The removal is carried out here; a later one of the same machine waits again. */
  readonly settle: (note: PersonalRemovalNote) => Effect.Effect<void, PersonalRemovalNotesError>;
  /** The owner's newer word ends this removal, but not one made after it was read. */
  readonly drop: (note: PersonalRemovalNote) => Effect.Effect<void, PersonalRemovalNotesError>;
}

export const makePersonalRemovalNotes = (stateDir: string): PersonalRemovalNotes => {
  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new PersonalRemovalNotesError({ cause }),
    });
  const mark = (note: PersonalRemovalNote, text: string) =>
    attempt(() => writeWhole(stateDir, fileOf(stateDir, DONE, note.environmentId), text));
  const all = attempt(() => readPersonalRemovals(stateDir));
  return {
    all,
    pending: all.pipe(Effect.map(waitingOf)),
    settle: (note) => mark(note, note.removedAt),
    drop: (note) => mark(note, `${note.removedAt}${ENDED}`),
  };
};

/** No notes at all: a part under test without a server folder. */
export const noPersonalRemovalNotes: PersonalRemovalNotes = {
  all: Effect.succeed([]),
  pending: Effect.succeed(new Set<EnvironmentId>()),
  settle: () => Effect.void,
  drop: () => Effect.void,
};

/** This server's notes, from its folder; none without a server configuration (a test of one part). */
export const personalRemovalNotes: Effect.Effect<PersonalRemovalNotes> = Effect.serviceOption(
  ServerConfig.ServerConfig,
).pipe(
  Effect.map(
    Option.match({
      onNone: () => noPersonalRemovalNotes,
      onSome: (config) => makePersonalRemovalNotes(config.stateDir),
    }),
  ),
);

/** Whether this machine still has to take `environmentId` out of its Persi; unreadable counts as yes. */
export const removalPending = (
  notes: Pick<PersonalRemovalNotes, "pending">,
  environmentId: EnvironmentId,
) =>
  notes.pending.pipe(
    Effect.map((ids) => ids.has(environmentId)),
    Effect.orElseSucceed(() => true),
  );

/** `reach`, but a machine the owner removed is called by no one here, though still on the link. */
export const reachUnlessRemoved =
  (notes: PersonalRemovalNotes, reach: (peer: EnvironmentId) => Effect.Effect<PairReach>) =>
  (peer: EnvironmentId): Effect.Effect<PairReach> =>
    removalPending(notes, peer).pipe(
      Effect.flatMap((removed) =>
        removed ? Effect.succeed({ selfCanCall: false, peerCanCall: false }) : reach(peer),
      ),
    );
