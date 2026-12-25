// @effect-diagnostics nodeBuiltinImport:off -- a clone is known by the git config on disk.
/**
 * Whether a folder sits in a git repository that names a remote, the mark of
 * a clone however it was made. A repository made here with git init names
 * none until it is published, unless it sits inside a clone. Kept free of MCP and git service imports so the
 * project mutations, which the offline CLI also runs, can use it.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandHomePath } from "../pathExpansion.ts";

const REMOTE_SECTION = /^\s*\[\s*remote\s+"/imu;

/** The config file of the repository `dotGit` (a `.git` folder or file) belongs to. */
const configOf = (dotGit: string): string => {
  if (NodeFS.statSync(dotGit).isDirectory()) return NodePath.join(dotGit, "config");
  // A linked worktree or submodule: `gitdir: <folder>`, whose `commondir` names the shared one.
  const pointer = /^gitdir:\s*(.+?)\s*$/mu.exec(NodeFS.readFileSync(dotGit, "utf8"))?.[1];
  if (pointer === undefined) throw new Error(`${dotGit} names no gitdir`);
  const gitDir = NodePath.resolve(NodePath.dirname(dotGit), pointer);
  const common = NodePath.join(gitDir, "commondir");
  const shared = NodeFS.existsSync(common)
    ? NodePath.resolve(gitDir, NodeFS.readFileSync(common, "utf8").trim())
    : gitDir;
  return NodePath.join(shared, "config");
};

/**
 * A folder as the project store saves a root (WorkspacePaths
 * normalizeWorkspaceRoot): trimmed, a leading `~` expanded, made absolute.
 * Every trust decision judges this spelling, never the one a caller sent.
 */
export const normalizedFolder = (input: string): string =>
  NodePath.resolve(expandHomePath(input.trim()));

/**
 * `path` normalized (normalizedFolder) and with links resolved: the closest
 * folder that exists, through realpath, with the rest appended. Only
 * normalized when none can be resolved.
 */
export const realPathOrSelf = (input: string): string => {
  const path = normalizedFolder(input);
  for (let current = path, rest = ""; ;) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), rest);
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) return path;
      rest = NodePath.join(NodePath.basename(current), rest);
      current = parent;
    }
  }
};

/** The home folder as written and by its real path: no search goes above it. */
const homeStops = (): ReadonlySet<string> => {
  const home = NodePath.resolve(NodeOS.homedir());
  return new Set([home, realPathOrSelf(home)]);
};

/**
 * Whether any repository holding `folder` names a remote, so a repository
 * made with git init inside a clone still counts as the clone. The search
 * stops below the home folder, so a dotfiles repository there does not mark
 * every project. A repository whose config cannot be read counts as naming one.
 */
const repositoryNamesRemote = (folder: string): boolean => {
  const homes = homeStops();
  for (let current = folder; !homes.has(current);) {
    const dotGit = NodePath.join(current, ".git");
    if (NodeFS.existsSync(dotGit)) {
      try {
        if (REMOTE_SECTION.test(NodeFS.readFileSync(configOf(dotGit), "utf8"))) return true;
      } catch {
        return true;
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
};

/** The real path of the git folder every worktree of `dotGit`'s repository shares. */
const sharedGitFolder = (dotGit: string): string | null => {
  try {
    return realPathOrSelf(NodePath.dirname(configOf(dotGit)));
  } catch {
    return null;
  }
};

/**
 * The shared git folder of the closest repository holding `folder`, below
 * the home folder, so two worktrees of one repository give the same one.
 * Null when there is none or it cannot be read.
 */
export const repositoryOf = (folder: string): string | null => {
  const homes = homeStops();
  for (let current = realPathOrSelf(folder); !homes.has(current);) {
    const dotGit = NodePath.join(current, ".git");
    if (NodeFS.existsSync(dotGit)) return sharedGitFolder(dotGit);
    const parent = NodePath.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
};

/**
 * The shared git folder of the repository whose top is `root`, or null when
 * `root` holds no `.git` of its own (a folder inside another repository).
 */
export const repositoryAt = (root: string): string | null => {
  const dotGit = NodePath.join(realPathOrSelf(root), ".git");
  return NodeFS.existsSync(dotGit) ? sharedGitFolder(dotGit) : null;
};

/**
 * Whether `folder` is in a repository that names a remote, judged as written
 * and by the folder a link in it points to, so a link into a clone's
 * subfolder counts as the clone.
 */
export const folderInClonedRepository = (folder: string): boolean => {
  const resolved = normalizedFolder(folder);
  if (repositoryNamesRemote(resolved)) return true;
  const real = realPathOrSelf(resolved);
  return real !== resolved && repositoryNamesRemote(real);
};

/**
 * Whether agents may load the agent settings `project`'s checkout carries:
 * the person did not turn the switch off, and a project an agent, a token or
 * the CLI registered while it was no clone (`checkoutTrustUndecided`) has not
 * become one since, by a later `git clone` into it or a remote added to it.
 */
export const checkoutSettingsTrusted = (project: {
  readonly workspaceRoot?: string | null | undefined;
  readonly workspaceSettings?:
    | {
        readonly trustCheckoutSettings?: boolean | undefined;
        readonly checkoutTrustUndecided?: boolean | undefined;
      }
    | null
    | undefined;
}): boolean =>
  project.workspaceSettings?.trustCheckoutSettings !== false &&
  !(
    project.workspaceSettings?.checkoutTrustUndecided === true &&
    project.workspaceRoot != null &&
    folderInClonedRepository(project.workspaceRoot)
  );
