// @effect-diagnostics nodeBuiltinImport:off - a project folder is resolved as Git resolves the repository root
/**
 * Whether a project's folder belongs to the repository around it. A folder that only
 * sits inside a checkout, untracked or ignored, has that repository's identity but none
 * of its files are in a clone, so it is neither cloned nor matched as that repository.
 *
 * @module addToMachineTracked
 */
import { realpath } from "node:fs/promises";

import {
  OrchestratorMcpFailure,
  type Project,
  repositoryRelativePathOf,
} from "@specweave-studio/contracts";
import { repositoryPlaceOf } from "@specweave-studio/shared/existingCopy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";

/** Unknown when Git could not be asked: neither a copy of the repository nor a plain folder. */
export type FolderTracking = "tracked" | "untracked" | "unknown";

/**
 * Tracked at the repository's root, and for a folder below it with at least one tracked
 * file. A place that is not known is not decided here: `placeInRepository` says null for
 * it, which callers refuse.
 */
export const projectFolderIsTracked = Effect.fn("mcp.addToMachine.projectFolderIsTracked")(
  function* (
    project: Pick<Project, "workspaceRoot" | "repositoryIdentity">,
  ): Effect.fn.Return<FolderTracking> {
    const { workspaceRoot } = project;
    const rootPath = project.repositoryIdentity?.rootPath;
    if (workspaceRoot === null || rootPath === undefined) return "tracked";
    const place = repositoryRelativePathOf(workspaceRoot, rootPath);
    if (place === null || place === "") return "tracked";
    const git = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));
    if (git === undefined) return "unknown";
    // Run in the folder, Git lists only what it tracks there; any name is enough.
    return yield* git
      .execute({
        operation: "AddToMachine.projectFolderIsTracked",
        cwd: workspaceRoot,
        args: ["ls-files"],
        maxOutputBytes: 4 * 1024,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map(
          (listed): FolderTracking => (listed.stdout.trim() === "" ? "untracked" : "tracked"),
        ),
        Effect.orElseSucceed((): FolderTracking => "unknown"),
      );
  },
);

type PlacedFolder = Pick<Project, "workspaceRoot" | "repositoryIdentity">;

/**
 * The project with its folder's links resolved, the way Git names the repository root.
 * A folder linked into a checkout has no place in it as written. Unchanged when the real
 * path cannot be read or says no more.
 */
export const withRealFolder = <P extends PlacedFolder>(project: P): Effect.Effect<P> => {
  const { workspaceRoot } = project;
  if (workspaceRoot === null || !project.repositoryIdentity?.rootPath)
    return Effect.succeed(project);
  return Effect.promise(() => realpath(workspaceRoot).catch(() => workspaceRoot)).pipe(
    Effect.map((real) => {
      const resolved = { ...project, workspaceRoot: real };
      return repositoryPlaceOf(resolved) === null ? project : resolved;
    }),
  );
};

/**
 * Where the project sits in its repository: "" at the root and for a project with no
 * repository. Null is unknown, which is never the root.
 */
export const placeInRepository = (project: PlacedFolder): string | null =>
  project.repositoryIdentity ? repositoryPlaceOf(project) : "";

/**
 * The project as copies are searched for it: its folder with links resolved, and an
 * untracked folder has no repository. Fails when Git could not say which it is.
 */
export const withTrackedRepository = <P extends Project>(
  project: P,
): Effect.Effect<P, OrchestratorMcpFailure> =>
  withRealFolder(project).pipe(
    Effect.flatMap((placed) =>
      projectFolderIsTracked(placed).pipe(
        Effect.flatMap((tracking) =>
          tracking === "unknown"
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `Whether the repository around ${project.workspaceRoot} tracks that folder could not be checked. Nothing was added there. Check that Git works in that folder here, then try again.`,
                }),
              )
            : Effect.succeed(
                tracking === "tracked" ? placed : { ...placed, repositoryIdentity: null },
              ),
        ),
      ),
    ),
  );
