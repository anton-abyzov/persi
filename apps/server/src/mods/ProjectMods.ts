// @effect-diagnostics nodeBuiltinImport:off - the folder checks need lstat and
// realpath on the path itself, which Effect's FileSystem follows links through.
/**
 * ProjectMods - mods a team shares through a project's repository, as folders
 * committed under `<project>/.specweave/mods/<name>/`.
 *
 * A project mod is offered on every machine that has the project, as pending.
 * The repository carries the files and nothing else: approvals stay in this
 * machine's `mod-approvals.json`, under a key that names the project, so a
 * teammate's approval, a pull or a branch switch approves nothing here.
 *
 * A name loads once on a machine. The machine's own folders come first, then
 * the built-in starters, then project mods in the order the projects were
 * added. A project mod whose name is already taken is listed with the reason
 * and never loaded: it does not hide, replace or stop the mod that holds the
 * name.
 *
 * @module ProjectMods
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ModProjectOrigin } from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import type { InspectedMod } from "./StudioMods.ts";

/** The most mod folders one project may offer; later folders in name order are not read. */
export const MAX_PROJECT_MODS = 8;
/** The most projects whose mods are read, in the order they were added. */
export const MAX_MOD_PROJECTS = 20;
/** Where a project keeps its shared mods, from the project's folder. */
export const PROJECT_MODS_PATH = [".specweave", "mods"] as const;

/** A project whose shared mods this machine offers. */
export interface ModProject {
  readonly id: string;
  readonly title: string;
  /** The project's own folder. A thread's worktree belongs to this project, not to a second one. */
  readonly workspaceRoot: string;
}

/** A project as the store lists it; only these fields are read. */
export interface ModProjectRow {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string | null;
  readonly createdAt?: string | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly workspaceSettings?:
    | {
        readonly archived?: boolean | undefined;
        readonly kind?: string | undefined;
        readonly origin?: string | undefined;
      }
    | null
    | undefined;
}

const realPath = (target: string): string | null => {
  try {
    return NodeFS.realpathSync.native(target);
  } catch {
    return null;
  }
};

/**
 * The projects whose mods are read: a person's own code projects that have a
 * folder, oldest first. An archived project is done with, the personal
 * assistant's folder is private, and a project a check or an agent made for
 * itself is not shared work. Two projects on one folder are one source: the
 * older keeps it.
 */
export function eligibleModProjects(rows: ReadonlyArray<ModProjectRow>): ReadonlyArray<ModProject> {
  const seen = new Set<string>();
  const projects: ModProject[] = [];
  const ordered = rows
    .filter(
      (row) =>
        row.workspaceRoot !== null &&
        row.workspaceRoot.trim().length > 0 &&
        (row.deletedAt ?? null) === null &&
        row.workspaceSettings?.archived !== true &&
        row.workspaceSettings?.kind !== "personal" &&
        row.workspaceSettings?.origin !== "automated",
    )
    .toSorted(
      (a, b) =>
        (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
        a.projectId.localeCompare(b.projectId),
    );
  for (const row of ordered) {
    if (projects.length >= MAX_MOD_PROJECTS) break;
    const root = NodePath.resolve(row.workspaceRoot as string);
    const key = realPath(root) ?? root;
    if (seen.has(key)) continue;
    seen.add(key);
    projects.push({ id: row.projectId, title: row.title, workspaceRoot: root });
  }
  return projects;
}

/** What a mod entry says of its project: the id and a title short enough for the wire. */
const modProjectOrigin = (project: Pick<ModProject, "id" | "title">): ModProjectOrigin => {
  const title = project.title.replace(/\s+/gu, " ").trim();
  return {
    id: project.id,
    title:
      title.length === 0
        ? "Untitled project"
        : title.length > 80
          ? `${title.slice(0, 79)}…`
          : title,
  };
};

export const projectModsPath = (workspaceRoot: string): string =>
  NodePath.join(workspaceRoot, ...PROJECT_MODS_PATH);

const isDirectory = (target: string): boolean => {
  try {
    // Followed: a project may itself be reached through a link.
    return NodeFS.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

const lstat = (target: string): NodeFS.Stats | null => {
  try {
    return NodeFS.lstatSync(target);
  } catch {
    return null;
  }
};

/**
 * Where a project's shared mods are, checked.
 *
 * - `folder`: a real folder at exactly `<project>/.specweave/mods`.
 * - `missing`: the project shares no mods (yet).
 * - `refused`: something is there that is not that folder. `.specweave` or
 *   `mods` is a link or a file, or the path leaves the project: a repository
 *   could otherwise point the reader, or a proposal's write, at any folder of
 *   the machine.
 */
type ProjectModsFolder =
  | { readonly kind: "folder"; readonly path: string }
  | { readonly kind: "missing"; readonly path: string }
  | {
      readonly kind: "refused";
      readonly path: string;
      readonly reason: string;
      /** The project's own folder is not there at all. */
      readonly absent?: true;
    };

export function resolveProjectModsFolder(workspaceRoot: string): ProjectModsFolder {
  const root = NodePath.resolve(workspaceRoot);
  const target = projectModsPath(root);
  // A project whose folder is gone, or on a drive that is not mounted, has no
  // mods to read, and a proposal must not make that folder again.
  if (!isDirectory(root)) {
    return {
      kind: "refused",
      path: target,
      reason: "The project's folder does not exist on this machine, so nothing is written there.",
      absent: true,
    };
  }
  let current = root;
  for (const segment of PROJECT_MODS_PATH) {
    current = NodePath.join(current, segment);
    const info = lstat(current);
    if (info === null) return { kind: "missing", path: target };
    if (info.isSymbolicLink()) {
      return {
        kind: "refused",
        path: target,
        reason: `${PROJECT_MODS_PATH.join("/")} in the project is reached through a link, so its mods are not read.`,
      };
    }
    if (!info.isDirectory()) {
      return {
        kind: "refused",
        path: target,
        reason: `${PROJECT_MODS_PATH.join("/")} in the project is not a folder.`,
      };
    }
  }
  // The folder that is read is the one inside the project, whatever a parent
  // of the project itself links to.
  const realRoot = realPath(root);
  const realTarget = realPath(target);
  if (
    realRoot === null ||
    realTarget === null ||
    realTarget !== NodePath.join(realRoot, ...PROJECT_MODS_PATH)
  ) {
    return {
      kind: "refused",
      path: target,
      reason: `${PROJECT_MODS_PATH.join("/")} does not stay inside the project's folder.`,
    };
  }
  return { kind: "folder", path: target };
}

/** A project's mod folders as read from disk, before names are settled. */
export interface ProjectModsRead {
  readonly project: ModProject;
  readonly mods: ReadonlyArray<InspectedMod>;
}

const refuse = (mod: InspectedMod, reason: string): InspectedMod => ({
  ...mod,
  problems: [reason, ...mod.problems],
});

/**
 * Settles every name: the machine's folders, then the starters they leave,
 * then project mods in project order. At most `limit` are returned, so a
 * project never pushes out a machine folder or a starter. A project mod whose
 * name is taken stays in the list with the reason, as a mod that cannot load.
 */
export function composeModInventory(input: {
  /** The machine's own folders, already cut to the limit. */
  readonly machine: ReadonlyArray<InspectedMod>;
  readonly starters: ReadonlyArray<InspectedMod>;
  readonly projects: ReadonlyArray<ProjectModsRead>;
  readonly limit: number;
}): ReadonlyArray<InspectedMod> {
  const mods: InspectedMod[] = [...input.machine];
  // Local folders (including invalid ones) own their names and slots.
  for (const starter of input.starters) {
    if (mods.length >= input.limit) break;
    if (!mods.some((mod) => mod.name === starter.name)) mods.push(starter);
  }
  const starterNames = new Set(input.starters.map((starter) => starter.name));
  const machineNames = new Set(input.machine.map((mod) => mod.name));
  const sharedBy = new Map<string, string>();
  for (const { project, mods: shared } of input.projects) {
    const origin = modProjectOrigin(project);
    for (const read of shared.slice(0, MAX_PROJECT_MODS)) {
      if (mods.length >= input.limit) return mods;
      const mod: InspectedMod = { ...read, project: origin };
      const earlier = sharedBy.get(mod.name);
      if (starterNames.has(mod.name)) {
        mods.push(
          refuse(
            mod,
            `"${mod.name}" is the name of a built-in Persi starter, so this project mod is not loaded. Rename its folder and the name in its mod.json.`,
          ),
        );
      } else if (machineNames.has(mod.name)) {
        mods.push(
          refuse(
            mod,
            `This machine's mods folder already holds a mod named "${mod.name}", so this project mod is not loaded. Rename one of them.`,
          ),
        );
      } else if (earlier !== undefined) {
        mods.push(
          refuse(
            mod,
            `The project "${earlier}" already shares a mod named "${mod.name}", so this one is not loaded. Rename one of them.`,
          ),
        );
      } else {
        sharedBy.set(mod.name, origin.title);
        mods.push(mod);
      }
    }
  }
  return mods;
}

/**
 * The key of a mod's record in `mod-approvals.json`. A project mod's key names
 * its project, and a mod name holds no colon, so no machine folder or starter
 * can ever read or write a project mod's record, nor one project another's.
 */
export const modApprovalKey = (mod: {
  readonly name: string;
  readonly project?: { readonly id: string } | undefined;
}): string => (mod.project === undefined ? mod.name : `project:${mod.project.id}:${mod.name}`);

/**
 * The projects of this machine, for the mods service. The service sits below
 * the project store, so the store is connected once both exist; until then,
 * and in the CLI and in tests that have none, there are no projects.
 */
export class ModProjects extends Context.Service<
  ModProjects,
  {
    readonly list: Effect.Effect<ReadonlyArray<ModProject>>;
    /** Sets where projects are read from. A failed read offers no project mods. */
    readonly connect: <E>(
      source: Effect.Effect<ReadonlyArray<ModProjectRow>, E>,
    ) => Effect.Effect<void>;
  }
>()("specweave-studio/mods/ProjectMods/ModProjects") {}

export const layer = Layer.effect(
  ModProjects,
  Effect.gen(function* () {
    const source = yield* Ref.make<Effect.Effect<ReadonlyArray<ModProjectRow>>>(Effect.succeed([]));
    return ModProjects.of({
      list: Ref.get(source).pipe(Effect.flatten, Effect.map(eligibleModProjects)),
      connect: (next) =>
        Ref.set(
          source,
          next.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not list projects for their mods", { cause }).pipe(
                Effect.as([] as ReadonlyArray<ModProjectRow>),
              ),
            ),
          ),
        ),
    });
  }),
);

/** Fixed projects, for tests and for the CLI's `--project`. */
export const layerOf = (projects: ReadonlyArray<ModProject>) =>
  Layer.succeed(
    ModProjects,
    ModProjects.of({ list: Effect.succeed(projects), connect: () => Effect.void }),
  );
