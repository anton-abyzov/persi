/**
 * Whether a project's folder belongs to the repository around it. A folder that only
 * sits inside a checkout, untracked or ignored, has that repository's identity but none
 * of its files are in a clone, so it is neither cloned nor matched as that repository.
 *
 * @module addToMachineTracked
 */
import { type Project, repositoryRelativePathOf } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";

/**
 * True at the repository's root, and for a folder below it with at least one tracked
 * file. A repository or place that is not known, and a Git that cannot be asked, count
 * as tracked.
 */
export const projectFolderIsTracked = Effect.fn("mcp.addToMachine.projectFolderIsTracked")(
  function* (project: Pick<Project, "workspaceRoot" | "repositoryIdentity">) {
    const { workspaceRoot } = project;
    const rootPath = project.repositoryIdentity?.rootPath;
    if (workspaceRoot === null || rootPath === undefined) return true;
    const place = repositoryRelativePathOf(workspaceRoot, rootPath);
    if (place === null || place === "") return true;
    const git = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));
    if (git === undefined) return true;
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
        Effect.map((listed) => listed.stdout.trim() !== ""),
        Effect.orElseSucceed(() => true),
      );
  },
);

/** The project as copies are searched for it: an untracked folder has no repository. */
export const withTrackedRepository = <P extends Project>(project: P): Effect.Effect<P> =>
  projectFolderIsTracked(project).pipe(
    Effect.map((tracked) => (tracked ? project : { ...project, repositoryIdentity: null })),
  );
