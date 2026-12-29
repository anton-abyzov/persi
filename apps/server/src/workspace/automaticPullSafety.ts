import { DEFAULT_SERVER_SETTINGS, type Project } from "@specweave-studio/contracts";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import * as Effect from "effect/Effect";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/**
 * Background work fetches refs; it does not move a checkout. There is no reliable
 * exclusive ownership signal for external native agents or terminals, even on a
 * clean default branch. The one thing that moves a checkout by itself is the
 * keep-up job of fleet/ProjectKeepUp.ts, and only when "Keep checkouts up to date"
 * is on for the project: it moves a clean checkout on origin's default branch
 * through Sync's guarded fast-forward, never by a pull or a merge. Otherwise
 * updating the checkout remains an explicit fast-forward pull or Sync.
 * The persisted defaultAutoPull flag is retained for compatibility and controls
 * this startup refresh; it never authorizes a background checkout mutation.
 */
export const refreshProjectUpstreams = Effect.fn("refreshProjectUpstreams")(function* (
  projects: ReadonlyArray<Pick<Project, "id" | "workspaceRoot">>,
  settings = DEFAULT_SERVER_SETTINGS,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoots = [
    ...new Set(
      projects
        .filter((project) => resolveProjectSettings(settings, project.id).settings.defaultAutoPull)
        .map((project) => project.workspaceRoot)
        // A project with no folder has nothing to pull.
        .filter((root): root is string => root !== null),
    ),
  ];
  yield* Effect.forEach(
    workspaceRoots,
    (cwd) =>
      git
        .statusDetailsRemote(cwd)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Automatic project upstream refresh failed", { cwd, cause }),
          ),
        ),
    { concurrency: 4, discard: true },
  );
});
