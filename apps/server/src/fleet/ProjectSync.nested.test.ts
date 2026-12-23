// @effect-diagnostics nodeBuiltinImport:off - disposable real Git fixtures only.
/**
 * The repositories Sync lists in a project folder shaped like an umbrella (2002): the root
 * and every nested clone, read through no link, with neither a thread's worktree nor a
 * clone's staging folder, and a nested folder Git does not read as its own repository
 * listed as unread while the others are read. The folders and Git are real and temporary.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest";
import { type Project, ProjectId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  cleanUp,
  commit,
  git,
  isolateGit,
  restoreGit,
  stagingFolder,
  twoMachines,
  write,
} from "../handoff/extrasTestKit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { LISTED_REPOSITORIES } from "../project/FolderLayout.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSync from "./ProjectSync.ts";
import { scanProjectRepositories } from "./projectSyncScan.ts";

beforeAll(isolateGit);
afterAll(restoreGit);
afterEach(cleanUp);

const projectA = ProjectId.make("project-nested");
const input = { projectId: projectA };

/** The sync service of one machine, on the real scan and an in-memory database. */
const syncLayer = (workspaceRoot: string) =>
  ProjectSync.layer.pipe(
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: [
            {
              id: projectA,
              title: "App",
              workspaceRoot,
              workspaceSettings: {},
            } as unknown as Project,
          ],
          updatedAt: "2026-12-23T00:00:00.000Z",
        }),
      }),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
  );

/**
 * Machine A's project as an umbrella: the root repository ignores two clones at
 * `repositories/owner/a` and `repositories/owner/b`, and holds links to a folder under
 * `.claude/skills`, to a folder inside clone a, to clone a itself, and to a clone outside
 * the project folder.
 */
function umbrella() {
  const f = twoMachines();
  commit(f.a, ".gitignore", "ignored.log\nrepositories/\nworktrees/\n.claude/\ntool\nguide\n");
  git(f.a, "push", "-q", "origin", "main");
  const cloneOf = (name: string) => {
    const remote = NodePath.join(f.base, `${name}.git`);
    git(f.base, "init", "-q", "--bare", "-b", "main", remote);
    const seed = NodePath.join(f.base, `${name}-seed`);
    git(f.base, "clone", "-q", remote, seed);
    git(seed, "checkout", "-q", "-b", "main");
    commit(seed, `${name}.ts`, `export const ${name} = 1;\n`);
    commit(seed, "docs/guide.md", `# ${name}\n`);
    git(seed, "push", "-q", "-u", "origin", "main");
    const place = NodePath.join(f.a, "repositories", "owner", name);
    git(f.base, "clone", "-q", remote, place);
    return place;
  };
  const a = cloneOf("a");
  const b = cloneOf("b");
  write(f.a, ".claude/skills/tool/SKILL.md", "# tool\n");
  NodeFS.symlinkSync(NodePath.join(f.a, ".claude", "skills", "tool"), NodePath.join(f.a, "tool"));
  NodeFS.symlinkSync(NodePath.join(a, "docs"), NodePath.join(f.a, "guide"));
  NodeFS.symlinkSync(a, NodePath.join(f.a, "repositories", "owner", "linked"));
  NodeFS.symlinkSync(f.b, NodePath.join(f.a, "repositories", "outside"));
  return { ...f, root: f.a, cloneA: a, cloneB: b };
}

describe("the repositories of an umbrella folder (2002 AC-01)", () => {
  it.effect("lists the root and each nested clone once, through no link, in full", () => {
    const f = umbrella();
    return Effect.gen(function* () {
      const sync = yield* ProjectSync.ProjectSync;
      const status = yield* sync.status(input);
      expect(status.scanLimited).toBe(false);
      expect(
        status.repositories.map(
          (entry) => `${entry.path} ${entry.branch} ${entry.clean} ${entry.unread ?? false}`,
        ),
      ).toEqual([
        ". main true false",
        "repositories/owner/a main true false",
        "repositories/owner/b main true false",
      ]);
      const fetched = yield* sync.fetch(input);
      expect(fetched.scanLimited).toBe(false);
      expect(fetched.repositories.map((entry) => `${entry.path} ${entry.fetch}`)).toEqual([
        ". ok",
        "repositories/owner/a ok",
        "repositories/owner/b ok",
      ]);
    }).pipe(Effect.provide(syncLayer(f.root)));
  });

  it.effect("leaves out a thread's worktree and a clone's staging folder in the folder", () => {
    const f = umbrella();
    git(f.root, "worktree", "add", "-q", "-b", "thread-1", "worktrees/thread-1", "origin/main");
    stagingFolder(f.root, "repositories/owner/.swc-clone-c-Ab12Cd");
    return Effect.gen(function* () {
      const scanned = yield* Effect.promise(() => scanProjectRepositories(f.root));
      // The walk sees the worktree as a checkout; Sync's list drops it.
      expect(scanned.paths).toContain("worktrees/thread-1");
      expect(scanned.cloneStaging).toEqual(["repositories/owner/.swc-clone-c-Ab12Cd"]);
      const sync = yield* ProjectSync.ProjectSync;
      const status = yield* sync.status(input);
      expect(status.scanLimited).toBe(false);
      expect(status.repositories.map((entry) => entry.path)).toEqual([
        ".",
        "repositories/owner/a",
        "repositories/owner/b",
      ]);
    }).pipe(Effect.provide(syncLayer(f.root)));
  });

  it.effect("calls the scan limited only when the walk finds more clones than it lists", () =>
    Effect.gen(function* () {
      const f = twoMachines();
      // One clone more than the walk lists; an empty Git folder is a checkout to the walk.
      for (let index = 0; index <= LISTED_REPOSITORIES; index += 1) {
        const name = `r${String(index).padStart(3, "0")}`;
        NodeFS.mkdirSync(NodePath.join(f.a, "many", name, ".git"), { recursive: true });
      }
      const scanned = yield* Effect.promise(() => scanProjectRepositories(f.a));
      expect(scanned.scanLimited).toBe(true);
      expect(scanned.paths).toHaveLength(LISTED_REPOSITORIES + 1);
      NodeFS.rmSync(NodePath.join(f.a, "many", "r000"), { recursive: true });
      const fewer = yield* Effect.promise(() => scanProjectRepositories(f.a));
      expect(fewer.scanLimited).toBe(false);
      expect(fewer.paths).toHaveLength(LISTED_REPOSITORIES + 1);
    }),
  );
});

describe("a nested folder that is not a repository of its own (2002 AC-02)", () => {
  it.effect("is listed as unread, and the others are still read", () => {
    const f = umbrella();
    // A clone whose settings name the project folder as its checkout: Git's top level is
    // another folder.
    const elsewhere = NodePath.join(f.root, "repositories", "owner", "c");
    git(f.base, "init", "-q", "-b", "main", elsewhere);
    git(elsewhere, "config", "core.worktree", f.root);
    // A Git folder with nothing in it: Git reads the repository above.
    NodeFS.mkdirSync(NodePath.join(f.root, "repositories", "owner", "d", ".git"), {
      recursive: true,
    });
    return Effect.gen(function* () {
      const sync = yield* ProjectSync.ProjectSync;
      const status = yield* sync.status(input);
      expect(status.scanLimited).toBe(false);
      expect(
        status.repositories.map((entry) => `${entry.path} ${entry.unread ?? false}`),
      ).toEqual([
        ". false",
        "repositories/owner/a false",
        "repositories/owner/b false",
        "repositories/owner/c true",
        "repositories/owner/d true",
      ]);
      expect(status.repositories[3]).toEqual({
        path: "repositories/owner/c",
        branch: null,
        head: null,
        clean: false,
        unread: true,
      });
      const fetched = yield* sync.fetch(input);
      expect(fetched.repositories.map((entry) => `${entry.path} ${entry.fetch}`)).toEqual([
        ". ok",
        "repositories/owner/a ok",
        "repositories/owner/b ok",
        "repositories/owner/c not-run",
        "repositories/owner/d not-run",
      ]);
    }).pipe(Effect.provide(syncLayer(f.root)));
  });
});
