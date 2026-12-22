/**
 * The `SKILL.md` a skill name means in one session, for uses that name no
 * path (Claude's `Skill` tool, an ACP agent's skill call).
 *
 * The machine-wide skill list is scanned from the folder the server started
 * in, so its project skills say nothing about a session elsewhere. A name is
 * looked up, in this order:
 *
 * 1. Claude only: the user's own copy, which Claude Code runs over a project
 *    copy of the same name (see `ClaudeSkills.ts`).
 * 2. The agent's skill folders in the session folder and its parents up to
 *    the repository root.
 * 3. The provider's snapshot of exactly that folder.
 * 4. The machine-wide list's user-level skills and the plugins installed for
 *    this session's folder.
 *
 * Nothing else is guessed: a name none of these holds has no file, and its
 * stamp says the version was not recorded. Only named files are checked, no
 * folder is listed.
 *
 * @module orchestration-v2/skillUseFile
 */
import type { DetectedSkillUse, SkillUseKind } from "@specweave-studio/shared/skillUse";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  claudePluginSkillApplies,
  findMainCheckout,
  findRepositoryRoot,
  resolveClaudeProjectSkillDirectories,
} from "../provider/Drivers/ClaudeSkills.ts";

/** A skill the provider reports: its name, its file and whose it is. */
export interface KnownSkill {
  readonly name: string;
  readonly path: string;
  readonly scope?: string | undefined;
}

/** What is known about the session a skill use ran in. */
export interface SkillUseRunContext {
  /** The folder the provider session ran in, when known. */
  readonly cwd: string | null;
  /** The skills the provider found for exactly that folder. */
  readonly folderSkills: ReadonlyArray<KnownSkill>;
  /** The provider's machine-wide list, whose project skills may be another folder's. */
  readonly machineSkills: ReadonlyArray<KnownSkill>;
}

/** Scopes of a skill that belongs to one folder. */
const PROJECT_SCOPES: ReadonlySet<string> = new Set(["project", "repo", "local"]);

/** Where agents that name a skill without its path keep a folder's skills, first match first. */
const PROJECT_SKILL_FOLDERS: Partial<Record<SkillUseKind, ReadonlyArray<string>>> = {
  acp_skill: [".github", ".agents", ".claude"],
  activate_skill: [".gemini", ".agents"],
};

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** One folder name: not empty, not `.` or `..`, without a separator. */
const isFolderName = (name: string) => !/^\.{0,2}$/.test(name) && !/[\\/\0]/.test(name);

/** The `SKILL.md` `use` means in this session, or null when nothing certain names it. */
export const findSkillFile = Effect.fn("skillUseFile.findSkillFile")(function* (
  use: DetectedSkillUse,
  context: SkillUseRunContext,
  homeDir: string | null,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = use.name.trim();
  const cwd = context.cwd !== null && path.isAbsolute(context.cwd) ? context.cwd : null;
  const repositoryRoot = cwd === null ? undefined : yield* findRepositoryRoot(cwd);

  const isFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  const firstFile = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
    for (const file of files) if (yield* isFile(file)) return file;
    return null;
  });
  // A provider's own paths: `acp://command/...` and other URLs are never absolute.
  const listed = (skills: ReadonlyArray<KnownSkill>) =>
    skills.filter((skill) => sameName(skill.name, name) && path.isAbsolute(skill.path));
  /** In a dot folder of the home folder (`~/.claude/skills`), so no project's file. */
  const inUserFolder = (file: string) =>
    homeDir !== null && /^\.[^.\\/]/.test(path.relative(homeDir, file));

  const machineUserFiles = listed(context.machineSkills)
    .filter((skill) => skill.scope === "user" && inUserFolder(skill.path))
    .map((skill) => skill.path);

  if (use.kind === "skill_tool") {
    const folderUserFiles = listed(context.folderSkills)
      .filter((skill) => skill.scope === "user")
      .map((skill) => skill.path);
    const own = yield* firstFile([...folderUserFiles, ...machineUserFiles]);
    if (own !== null) return own;
  }

  if (cwd !== null) {
    const colon = name.lastIndexOf(":");
    if (colon < 0 && isFolderName(name)) {
      const found = yield* firstFile(
        (yield* projectSkillFolders(use.kind, cwd, repositoryRoot)).map((folder) =>
          path.join(folder, name, "SKILL.md"),
        ),
      );
      if (found !== null) return found;
    }
    if (colon > 0 && use.kind === "skill_tool") {
      const found = yield* prefixedSkillFiles({
        prefix: name.slice(0, colon).trim(),
        leaf: name.slice(colon + 1).trim(),
        cwd,
        repositoryRoot,
      }).pipe(Effect.flatMap((files) => Effect.filter(files, isFile)));
      // Two folders that share the prefix leave no certain answer.
      if (found.length === 1) return found[0]!;
    }
  }

  const inFolder = yield* firstFile(listed(context.folderSkills).map((skill) => skill.path));
  if (inFolder !== null) return inFolder;

  for (const skill of listed(context.machineSkills)) {
    if (!skill.scope || PROJECT_SCOPES.has(skill.scope) || !inUserFolder(skill.path)) continue;
    if (
      skill.scope === "plugin" &&
      !(yield* claudePluginSkillApplies(skill.path, cwd ?? undefined, repositoryRoot))
    ) {
      continue;
    }
    if (yield* isFile(skill.path)) return skill.path;
  }
  return null;
});

/** The skill folders a session in `cwd` loads, the one that wins a name first. */
const projectSkillFolders = Effect.fnUntraced(function* (
  kind: SkillUseKind,
  cwd: string,
  repositoryRoot: string | undefined,
) {
  const path = yield* Path.Path;
  if (kind === "skill_tool") {
    return yield* resolveClaudeProjectSkillDirectories(cwd, repositoryRoot);
  }
  const owners = PROJECT_SKILL_FOLDERS[kind] ?? [];
  return folderChain(path, cwd, repositoryRoot).flatMap((folder) =>
    owners.map((owner) => path.join(folder, owner, "skills")),
  );
});

/** `cwd` and its parents up to the repository root; `cwd` alone outside a repository. */
function folderChain(path: Path.Path, cwd: string, repositoryRoot: string | undefined) {
  let folder = path.resolve(cwd);
  const chain = [folder];
  if (repositoryRoot === undefined) return chain;
  while (folder !== repositoryRoot && path.dirname(folder) !== folder) {
    folder = path.dirname(folder);
    chain.push(folder);
  }
  return chain;
}

/**
 * Claude Code puts a folder before a skill's name when the skill is not the
 * session folder's own: `apps/web:deploy`, or `my-repo:deploy` for the main
 * checkout's copy in a linked worktree that has its own. So a prefix names a
 * folder, and the session folder's bare copy is a different file.
 */
const prefixedSkillFiles = Effect.fnUntraced(function* (input: {
  readonly prefix: string;
  readonly leaf: string;
  readonly cwd: string;
  readonly repositoryRoot: string | undefined;
}) {
  const path = yield* Path.Path;
  const { prefix, leaf, cwd, repositoryRoot } = input;
  const segments = prefix.split("/");
  if (!isFolderName(leaf) || !segments.every(isFolderName)) return [];
  const main = repositoryRoot === undefined ? undefined : yield* findMainCheckout(repositoryRoot);
  const chain = folderChain(path, cwd, repositoryRoot);
  const folders = [
    ...[...chain, ...(main === undefined ? [] : [main])].filter(
      (folder) => path.basename(folder) === prefix,
    ),
    ...chain.map((folder) => path.join(folder, ...segments)),
  ];
  return [...new Set(folders)].map((folder) =>
    path.join(folder, ".claude", "skills", leaf, "SKILL.md"),
  );
});
