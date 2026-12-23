// @effect-diagnostics nodeBuiltinImport:off - one pure path check, as accountLivePaths.ts.
/**
 * When this home publishes the folders it keeps for the other account homes' sweeps (2005,
 * accountLivePaths.ts): at start, on every full sweep, and a few seconds after a chat gets,
 * changes or gets back a folder. Without the last, a folder bound since the hourly publish
 * would be unprotected from another home's sweep for up to an hour.
 *
 * With one account nothing is read or written.
 *
 * @module accountLivePublisher
 */
import * as NodePath from "node:path";

import type { OrchestrationV2DomainEvent } from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import { otherAccountHomes, publishLivePaths } from "./accountLivePaths.ts";
import type { WorktreeBindings } from "./git/worktreeOwnership.ts";
import { cloneSweepLivePaths } from "./mergedCloneSweep.ts";
import type { ScratchLivePath } from "./scratchPrune.ts";

/** Events of one burst (a chat created with its worktree) publish once. */
export const LIVE_PATHS_PUBLISH_DEBOUNCE_MS = 3_000;

/** Events that can bind a folder to a chat or a session, or bring an archived chat back. */
const FOLDER_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "thread.created",
  "thread.unarchived",
  "thread.metadata-updated",
  "thread.provider-switched",
  "provider-session.attached",
]);

export const publishesLivePathsAfter = (event: OrchestrationV2DomainEvent): boolean =>
  FOLDER_EVENTS.has(event.type);

/**
 * What this home keeps: what its merged-clone sweep keeps, and every stored chat's worktree,
 * archived and deleted ones included, which its orphan sweep keeps. Another home's sweeps then
 * leave those folders as this home's own would.
 */
export const ownLivePaths = (
  own: {
    readonly bindings: WorktreeBindings;
    readonly terminalPaths: ReadonlyArray<ScratchLivePath>;
  },
  recorded: ReadonlyArray<{ readonly worktreePath: unknown }>,
): ReadonlyArray<ScratchLivePath> => [
  ...cloneSweepLivePaths(own.bindings, []),
  ...own.terminalPaths,
  ...recorded.flatMap(({ worktreePath }) =>
    typeof worktreePath === "string" && NodePath.isAbsolute(worktreePath)
      ? [{ paths: [worktreePath], owner: "stored thread" }]
      : [],
  ),
];

export const makeLivePathsPublisher = <E1, R1, E2, R2>(
  baseDir: string,
  own: Effect.Effect<
    { readonly bindings: WorktreeBindings; readonly terminalPaths: ReadonlyArray<ScratchLivePath> },
    E1,
    R1
  >,
  recorded: Effect.Effect<ReadonlyArray<{ readonly worktreePath: unknown }>, E2, R2>,
) =>
  Effect.gen(function* () {
    const wake = yield* Queue.sliding<true>(1);
    /** Publishes now, when another account home exists. Never fails. */
    const publish = Effect.gen(function* () {
      if ((yield* Effect.sync(() => otherAccountHomes(baseDir))).length === 0) return;
      const livePaths = ownLivePaths(yield* own, yield* recorded);
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.try(() => publishLivePaths(baseDir, livePaths, now));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("could not publish the folders this account uses", { cause }),
      ),
    );
    return {
      publish,
      /** Asks for a publish a few seconds from now. */
      request: Queue.offer(wake, true).pipe(Effect.asVoid),
      /** Publishes once, then after each burst of requests. Runs until interrupted. */
      run: publish.pipe(
        Effect.andThen(
          Queue.take(wake).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(LIVE_PATHS_PUBLISH_DEBOUNCE_MS))),
            Effect.andThen(publish),
            Effect.forever,
          ),
        ),
      ),
    };
  });
