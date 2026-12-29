// @effect-diagnostics nodeBuiltinImport:off - shared with the CLI, which removes machines without a server.
/**
 * Machines the owner removed from this one's list, until they are out of this
 * machine's Persi too (1448 AC-07). The removal writes a note before anything
 * else, so a server that stops, or a removal made from the command line while no
 * server runs, never leaves the removed machine on the link. While a note is
 * there, this machine shares nothing of Persi with that machine;
 * `PersonalShare.forgetRemoved` takes the machine out of the confirmed list and
 * the link, then drops the note.
 *
 * One small file per machine, so two removals never overwrite each other.
 *
 * @module personalRemovalNotes
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId } from "@specweave-studio/contracts";
import type { PairReach } from "@specweave-studio/shared/linkedPairSync";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";

const FOLDER = "personal-removals";
const PREFIX = "machine-";

/** The notes could not be read or written; callers then share nothing. */
export class PersonalRemovalNotesError extends Data.TaggedError("PersonalRemovalNotesError")<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Could not read which machines were removed from Persi on this machine.";
  }
}

const fileOf = (stateDir: string, environmentId: string) =>
  NodePath.join(stateDir, FOLDER, `${PREFIX}${encodeURIComponent(environmentId)}`);

/** Notes that the owner removed `environmentId`; on disk once this returns. */
export async function notePersonalRemoval(stateDir: string, environmentId: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.join(stateDir, FOLDER), { recursive: true, mode: 0o700 });
  const file = await NodeFSP.open(fileOf(stateDir, environmentId), "w", 0o600);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function dropPersonalRemoval(stateDir: string, environmentId: string): Promise<void> {
  await NodeFSP.rm(fileOf(stateDir, environmentId), { force: true });
}

/** The machines whose removal is not finished; none when no machine was ever removed. */
export async function pendingPersonalRemovals(stateDir: string): Promise<ReadonlySet<string>> {
  const names = await NodeFSP.readdir(NodePath.join(stateDir, FOLDER)).catch((error: unknown) => {
    if ((error as { readonly code?: unknown }).code === "ENOENT") return [];
    throw error;
  });
  return new Set(
    names
      .filter((name) => name.startsWith(PREFIX))
      .map((name) => decodeURIComponent(name.slice(PREFIX.length))),
  );
}

/** The notes of one server, as effects. */
export interface PersonalRemovalNotes {
  readonly pending: Effect.Effect<ReadonlySet<EnvironmentId>, PersonalRemovalNotesError>;
  readonly drop: (environmentId: EnvironmentId) => Effect.Effect<void, PersonalRemovalNotesError>;
}

export const makePersonalRemovalNotes = (stateDir: string): PersonalRemovalNotes => {
  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new PersonalRemovalNotesError({ cause }),
    });
  return {
    pending: attempt(() => pendingPersonalRemovals(stateDir)).pipe(
      Effect.map((ids) => new Set([...ids].map((id) => EnvironmentId.make(id)))),
    ),
    drop: (environmentId) => attempt(() => dropPersonalRemoval(stateDir, environmentId)),
  };
};

/** No notes at all: a part under test without a server folder. */
export const noPersonalRemovalNotes: PersonalRemovalNotes = {
  pending: Effect.succeed(new Set<EnvironmentId>()),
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
export const removalPending = (notes: PersonalRemovalNotes, environmentId: EnvironmentId) =>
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
