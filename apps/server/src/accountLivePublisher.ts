// @effect-diagnostics nodeBuiltinImport:off - one pure path check, as accountLivePaths.ts.
/**
 * When this home publishes the folders it keeps for the other account homes' sweeps (2005,
 * accountLivePaths.ts): at start, on every full sweep, a few seconds after a chat gets,
 * changes or gets back a folder, and at stop when such a publish is still due. Without the
 * third, a folder bound since the hourly publish would be unprotected from another home's
 * sweep for up to an hour; without the last, for good: a stopped extra account's file is
 * trusted however old it is.
 *
 * A terminal does not ask for a publish: every sweep's check of process working folders sees
 * its shell. A minute's look publishes when the other homes or this home's projects changed:
 * another account then learns within a minute that a folder it adds is a project here, and a
 * home that started before the second account existed publishes once it appears.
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
import * as Semaphore from "effect/Semaphore";

import { otherAccountHomes, publishLivePaths } from "./accountLivePaths.ts";
import type { WorktreeBindings } from "./git/worktreeOwnership.ts";
import { cloneSweepLivePaths } from "./mergedCloneSweep.ts";
import type { ScratchLivePath } from "./scratchPrune.ts";

/** Events of one burst (a chat created with its worktree) publish once. */
export const LIVE_PATHS_PUBLISH_DEBOUNCE_MS = 3_000;
/** How often the other homes and this home's projects are compared with the last publish. */
export const LIVE_PATHS_LOOK_INTERVAL_MS = 60_000;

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
    // The look, the burst loop and the hourly sweep publish in turn: an older read written last
    // would mark a newer state as published.
    const writing = yield* Semaphore.make(1);
    /** Requests made, and the last one a finished publish covers. */
    const requests = { made: 0, published: 0 };
    /** The homes and project roots the last publish was made for. */
    let published: { homes: string; projects: string } | null = null;
    const projectsKey = (bindings: WorktreeBindings) =>
      JSON.stringify(bindings.projects.map(({ paths }) => paths).toSorted());
    /** Publishes now, when another account home exists. Never fails. */
    const publishFor = (onlyIfChanged: boolean) =>
      Effect.gen(function* () {
        const covers = requests.made;
        const homes = (yield* Effect.sync(() => otherAccountHomes(baseDir))).join(",");
        if (homes === "") return;
        const ownPaths = yield* own;
        const projects = projectsKey(ownPaths.bindings);
        if (onlyIfChanged && published?.homes === homes && published.projects === projects) return;
        const livePaths = ownLivePaths(ownPaths, yield* recorded);
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.try(() => publishLivePaths(baseDir, livePaths, now));
        requests.published = covers;
        published = { homes, projects };
      }).pipe(
        writing.withPermits(1),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not publish the folders this account uses", { cause }),
        ),
      );
    const publish = publishFor(false);
    /** Skips this home's database while there is no other home to publish for. */
    const look = Effect.sleep(Duration.millis(LIVE_PATHS_LOOK_INTERVAL_MS)).pipe(
      Effect.andThen(publishFor(true)),
      Effect.forever,
    );
    return {
      publish,
      /** Asks for a publish a few seconds from now. */
      request: Effect.sync(() => {
        requests.made += 1;
      }).pipe(Effect.andThen(Queue.offer(wake, true)), Effect.asVoid),
      /**
       * Publishes once, then after each burst of requests and on a minute's look. Runs until
       * interrupted; a request no publish has covered yet is published then, before the
       * server's records go.
       */
      run: publish.pipe(
        Effect.andThen(
          Effect.raceFirst(
            Queue.take(wake).pipe(
              Effect.andThen(Effect.sleep(Duration.millis(LIVE_PATHS_PUBLISH_DEBOUNCE_MS))),
              Effect.andThen(publish),
              Effect.forever,
            ),
            look,
          ),
        ),
        Effect.onInterrupt(() => (requests.published < requests.made ? publish : Effect.void)),
      ),
    };
  });
