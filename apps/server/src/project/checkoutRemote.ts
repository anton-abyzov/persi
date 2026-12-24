// @effect-diagnostics nodeBuiltinImport:off -- a clone is known by the git config on disk.
/**
 * Whether a folder sits in a git repository that names a remote, the mark of
 * a clone however it was made. A repository made here with git init names
 * none until it is published. Kept free of MCP and git service imports so the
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
 * `path` made absolute and with links resolved: the closest folder that
 * exists, through realpath, with the rest appended. Only made absolute when
 * none can be resolved.
 */
export const realPathOrSelf = (input: string): string => {
  const path = NodePath.resolve(input);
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

/**
 * Whether the repository holding `folder` names a remote. The search stops
 * below the home folder, so a dotfiles repository there does not mark every
 * project. A repository whose config cannot be read counts as naming one.
 */
const repositoryNamesRemote = (folder: string): boolean => {
  const home = NodePath.resolve(NodeOS.homedir());
  const homes = new Set([home, realPathOrSelf(home)]);
  for (let current = folder; !homes.has(current);) {
    const dotGit = NodePath.join(current, ".git");
    if (NodeFS.existsSync(dotGit)) {
      try {
        return REMOTE_SECTION.test(NodeFS.readFileSync(configOf(dotGit), "utf8"));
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

/**
 * Whether `folder` is in a repository that names a remote, judged as written
 * and by the folder a link in it points to, so a link into a clone's
 * subfolder counts as the clone.
 */
export const folderInClonedRepository = (folder: string): boolean => {
  const resolved = NodePath.resolve(expandHomePath(folder.trim()));
  if (repositoryNamesRemote(resolved)) return true;
  const real = realPathOrSelf(resolved);
  return real !== resolved && repositoryNamesRemote(real);
};
