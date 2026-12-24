// @effect-diagnostics nodeBuiltinImport:off -- a clone is known by the git config on disk, as agentClone knows its folders.
/**
 * Whether a folder an agent registers as a project (studio_project_create)
 * starts with "Trust this checkout's agent settings" off. studio_project_clone
 * remembers its clones only until a restart, and an agent may also clone with
 * git in its own shell, so any folder in a git repository that names a remote
 * counts as a clone. A repository made here with git init names none until
 * it is published. A person adding a folder in the app is not judged here.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandHomePath } from "../../../pathExpansion.ts";
import { isAgentClone } from "./agentClone.ts";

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
 * Whether the repository holding `folder` names a remote. The search stops
 * below the home folder, so a dotfiles repository there does not mark every
 * project. A repository whose config cannot be read counts as naming one.
 */
const repositoryNamesRemote = (folder: string): boolean => {
  const home = NodePath.resolve(NodeOS.homedir());
  for (let current = folder; current !== home;) {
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

/** Whether a folder an agent registers starts untrusted: a clone, however it was made. */
export const agentRegisteredFolderUntrusted = (folder: string): boolean =>
  isAgentClone(folder) || repositoryNamesRemote(NodePath.resolve(expandHomePath(folder.trim())));
