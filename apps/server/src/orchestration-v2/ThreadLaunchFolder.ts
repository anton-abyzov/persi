/**
 * Launch rules for a project with no folder, or whose folder is not there now. Its
 * threads run in the project's app-managed folder (see `ProjectRuntimeRoot` and
 * `ProjectRunFolder`), which is not a Git repository.
 *
 * @module ThreadLaunchFolder
 */
import type { Project } from "@specweave-studio/contracts";

import {
  describeMissingProjectFolder,
  inspectProjectFolder,
  type MissingProjectFolderFact,
} from "../project/ProjectRunFolder.ts";
import { pathInside } from "../scratchPrune.ts";
import type { ThreadLaunchWorkspaceStrategy as ThreadWorkspaceStrategy } from "./ThreadLaunchService.ts";

/** A project whose launch folder is known: its own, or its app-managed one. */
export type LaunchFolderProject = Project & {
  readonly workspaceRoot: string;
  /** Set when `workspaceRoot` is the app-managed folder because the attached one is gone. */
  readonly missingProjectFolder?: MissingProjectFolderFact;
};

export const NO_FOLDER_BRANCH_REFUSAL =
  "This project has no folder, so its threads run in the project's own app folder without Git. Attach a folder or repository to use branches and worktrees.";

/** Whether a project with no folder can launch with this strategy: only plainly in its folder. */
export const folderlessAcceptsStrategy = (strategy: ThreadWorkspaceStrategy): boolean =>
  strategy.type === "root" && strategy.branch === undefined;

/**
 * A new worktree asked of a project with no folder (a default, a routine, an older
 * client) starts in the project's own folder instead. A named repository is left as
 * asked and refused later. Undefined when the strategy stays as it is.
 */
export const folderlessFallbackStrategy = (
  project: { readonly workspaceRoot: string | null } | undefined,
  strategy: ThreadWorkspaceStrategy,
): ThreadWorkspaceStrategy | undefined =>
  project?.workspaceRoot === null &&
  strategy.type === "worktree" &&
  strategy.repository === undefined &&
  (strategy.repositories?.length ?? 0) === 0
    ? { type: "root" as const }
    : undefined;

/**
 * Why the attached folder cannot be used now; undefined when it is there. A folder the
 * server cannot read is not missing: git then names the real cause.
 */
export const missingProjectFolderFact = async (
  workspaceRoot: string,
): Promise<MissingProjectFolderFact | undefined> => {
  const state = await inspectProjectFolder(workspaceRoot);
  if (state.kind !== "absent") return undefined;
  const { kind: _kind, ...fact } = state;
  return fact;
};

/** Whether `folder` is the missing project folder, inside it, or inside what its link names. */
export const isInMissingProjectFolder = (
  missing: MissingProjectFolderFact,
  folder: string,
): boolean =>
  [missing.path, missing.linkTarget].some((root) => root !== undefined && pathInside(root, folder));

const missingFolderReason = (missing: MissingProjectFolderFact): string =>
  `${describeMissingProjectFolder(missing)} A new worktree is made from it.`;

/** Never turned into a launch in the project folder: that would edit the main checkout later. */
export const missingFolderWorktreeRefusal = (missing: MissingProjectFolderFact): string =>
  `${missingFolderReason(missing)} Reconnect or relink the project folder, or start the thread in the project folder.`;

/** The same refusal for a thread that already runs. */
export const missingFolderHandoffRefusal = (missing: MissingProjectFolderFact): string =>
  `${missingFolderReason(missing)} Reconnect or relink the project folder, then try again. Until then this thread keeps running where it is.`;
