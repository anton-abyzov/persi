/**
 * Keeps this machine's checkouts current with `origin` by themselves (2002), for the
 * projects where "Keep checkouts up to date" is on. Every round fetches each such
 * project's repositories through Sync and moves forward only a checkout that Sync would
 * fast-forward anyway (behind its upstream on `origin`, no commits of its own, no
 * uncommitted or untracked files, no running thread in it, its fetch went through) and
 * that is on `origin`'s default branch. Everything else is fetched only.
 *
 * This module adds no way of its own to move a checkout: the move is Sync's guarded
 * fast-forward (`ProjectSync.run` with the id of the fetch just made), which holds the
 * project's Sync lock, checks the checkout again under Git's lock and reads the result
 * back. With the setting off nothing is fetched or moved here.
 */
import {
  planProjectSyncRepository,
  type ProjectId,
  type ProjectSyncReason,
  type ProjectSyncRepositoryFacts,
} from "@specweave-studio/contracts";
import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServiceUpdateHold from "../serviceUpdate/ServiceUpdateHold.ts";
import { runGit } from "./folderTransfer/git.ts";
import * as ProjectSync from "./ProjectSync.ts";
import { read, SYNC_ENV, type SyncGit } from "./projectSyncGit.ts";

/** How long after the server starts the first round runs. */
export const KEEP_UP_FIRST_ROUND = Duration.minutes(2);
/** The time between the end of one round and the start of the next. */
export const KEEP_UP_EVERY = Duration.minutes(15);

/**
 * Why a fetched checkout is not moved by the job: Sync's own reason when Sync would not
 * fast-forward it, or one of the job's two rules about `origin`'s default branch.
 */
export type KeepUpRefusal = ProjectSyncReason | "default-branch-unknown" | "not-default-branch";

/**
 * Null when the job may move this checkout, else why not. `originDefault` is `origin`'s
 * default branch as the repository knows it (`origin/main`), or null when that is not
 * known. The checkout must be planned `fast-forward` by Sync, and both its branch and its
 * upstream must be that default branch.
 */
export function keepUpRefusal(
  facts: ProjectSyncRepositoryFacts,
  originDefault: string | null,
): KeepUpRefusal | null {
  const plan = planProjectSyncRepository(facts, null);
  if (plan.action !== "fast-forward") return plan.reason;
  // A planned fast-forward has a fetch that went through and a branch; said again here so
  // that a change to the plan can never make the job move more.
  if (facts.fetch !== "ok") return "fetch-failed";
  if (facts.branch === null) return "detached";
  if (originDefault === null) return "default-branch-unknown";
  const tracking = `origin/${facts.branch}`;
  return originDefault === tracking && facts.upstream === tracking ? null : "not-default-branch";
}

/**
 * The paths of the fetched checkouts the job may move. A path missing from
 * `originDefaults` has no known default branch and is not moved.
 */
export function keepUpPaths(
  repositories: ReadonlyArray<ProjectSyncRepositoryFacts>,
  originDefaults: ReadonlyMap<string, string | null>,
): Array<string> {
  return repositories
    .filter((facts) => keepUpRefusal(facts, originDefaults.get(facts.path) ?? null) === null)
    .map((facts) => facts.path);
}

// The way Sync runs Git: no optional locks, no hooks, no replacement objects.
const syncGit: SyncGit = (cwd, args, options) =>
  runGit(cwd, args, { ...options, env: { ...SYNC_ENV, ...options?.env } });

/**
 * `origin`'s default branch as this repository last learned it (`origin/main`, from
 * `refs/remotes/origin/HEAD`), or null when it is not known. A local read, no network.
 */
async function originDefaultBranch(cwd: string): Promise<string | null> {
  // The full ref: the short form would also read `refs/heads/origin/main` as `origin/main`.
  const head = await read(syncGit, cwd, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).catch(
    () => null,
  );
  if (head === null || !head.ok) return null;
  const tracking = "refs/remotes/";
  const ref = head.text;
  return ref.startsWith(`${tracking}origin/`) &&
    ref.length > `${tracking}origin/`.length &&
    !ref.includes("\n")
    ? ref.slice(tracking.length)
    : null;
}

export const make = Effect.gen(function* () {
  const sync = yield* ProjectSync.ProjectSync;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  /** True while a round runs: a second one asked for meanwhile does not start. */
  const running = yield* Ref.make(false);

  const keepUpProject = Effect.fn("ProjectKeepUp.project")(function* (projectId: ProjectId) {
    // Read for each project: turning the setting off stops the job at the next project.
    const settings = yield* serverSettings.getSettings;
    if (!resolveProjectSettings(settings, projectId).settings.keepCheckoutsCurrent) return;
    const fetched = yield* sync.fetch({ projectId });
    const due = fetched.repositories.filter(
      (facts) => planProjectSyncRepository(facts, null).action === "fast-forward",
    );
    const originDefaults = new Map<string, string | null>();
    if (due.length > 0) {
      const found = yield* sync.repositories(projectId);
      const folders = new Map(
        found.repositories.map((repository) => [repository.path, repository.cwd]),
      );
      for (const facts of due) {
        const cwd = folders.get(facts.path);
        originDefaults.set(
          facts.path,
          cwd === undefined ? null : yield* Effect.promise(() => originDefaultBranch(cwd)),
        );
      }
    }
    for (const facts of fetched.repositories) {
      const refusal = keepUpRefusal(facts, originDefaults.get(facts.path) ?? null);
      if (refusal !== null && refusal !== "up-to-date")
        yield* Effect.logDebug("Keep checkouts up to date: left a checkout as it is", {
          projectId,
          path: facts.path,
          reason: refusal,
        });
    }
    const paths = keepUpPaths(fetched.repositories, originDefaults);
    if (paths.length === 0 || fetched.fetchId === undefined) return;
    // A fetch can take minutes. The setting is read again, so turning it off meanwhile
    // leaves every checkout where it is.
    const now = yield* serverSettings.getSettings;
    if (!resolveProjectSettings(now, projectId).settings.keepCheckoutsCurrent) return;
    const run = yield* sync.run({
      projectId,
      fetchId: fetched.fetchId,
      fastForward: paths.map((path) => ({ path, otherBranch: null })),
      clone: [],
    });
    const asked = new Set(paths);
    for (const step of run.repositories) {
      if (!asked.has(step.path)) {
        // Sync's own note about a clone's leftover folder, swept by the same run.
        yield* Effect.logDebug("Keep checkouts up to date: Sync left a folder as it is", {
          projectId,
          path: step.path,
          detail: step.detail,
        });
        continue;
      }
      if (step.action === "fast-forward" && step.moved > 0) {
        yield* Effect.logInfo("Keep checkouts up to date: moved a checkout forward to origin", {
          projectId,
          path: step.path,
          branch: step.branch,
          commits: step.moved,
          ...(step.detail === null ? {} : { detail: step.detail }),
        });
        continue;
      }
      // Sync declined, or could not confirm, a move the plan allowed: something changed
      // since the fetch. The checkout is left to the person; the next round looks again.
      yield* Effect.logWarning("Keep checkouts up to date: Sync did not move a checkout", {
        projectId,
        path: step.path,
        reason: step.reason,
        detail: step.detail,
        unverified: step.movedUnverified === true,
      });
    }
  });

  /** One project at a time. A project or repository that fails never stops the others. */
  const everyProject = Effect.gen(function* () {
    const snapshot = yield* projects.snapshot;
    for (const project of snapshot.projects) {
      // Sync refuses both; they are not even asked.
      if (project.workspaceRoot === null || isPersonalAssistantProject(project)) continue;
      yield* keepUpProject(project.id).pipe(
        Effect.catchTags({
          // A folder that is gone or not a repository, a project Sync does not take: skipped.
          ProjectSyncError: (error) =>
            Effect.logDebug("Keep checkouts up to date: skipped a project", {
              projectId: project.id,
              code: error.code,
              reason: error.reason,
            }),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Keep checkouts up to date: could not check a project", {
            projectId: project.id,
            cause,
          }),
        ),
      );
    }
  });

  /**
   * One round over every project. True when it ran, false when another round was still
   * running: two rounds never run at once, whoever asks for them.
   */
  const round: Effect.Effect<boolean> = Effect.uninterruptibleMask((restore) =>
    Ref.modify(running, (busy) => [!busy, true]).pipe(
      Effect.flatMap((claimed) =>
        claimed
          ? restore(everyProject).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Keep checkouts up to date: the round failed", { cause }),
              ),
              Effect.ensuring(Ref.set(running, false)),
              Effect.as(true),
            )
          : Effect.succeed(false),
      ),
    ),
  );

  /**
   * The background loop: the first round `KEEP_UP_FIRST_ROUND` after start, then one
   * `KEEP_UP_EVERY` after the previous one ended. No round runs while an app update holds
   * the service.
   */
  const start = (): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      const hold = yield* ServiceUpdateHold.optional;
      yield* forkParked(
        Effect.sleep(KEEP_UP_FIRST_ROUND).pipe(
          Effect.andThen(
            ServiceUpdateHold.skipWhileHeld(hold)(round).pipe(
              Effect.repeat(Schedule.spaced(KEEP_UP_EVERY)),
            ),
          ),
        ),
      );
    });

  return { round, start };
});
