import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ModsListResult } from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ModsWatcher from "./ModsWatcher.ts";
import * as ProjectMods from "./ProjectMods.ts";
import * as StudioMods from "./StudioMods.ts";

const MODULE = `export function register(on) {
  on("app.start", ($, e, next) => next(e));
}
`;
const files = (name: string, manifest: Record<string, unknown> = {}) => ({
  "mod.json": JSON.stringify({ name, version: "0.1.0", main: "./register.js", ...manifest }),
  "register.js": MODULE,
});
type Seeds = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** A Persi home of its own: its mods folder, its approvals, and the projects it knows. */
const home = (baseDir: string, projects: ReadonlyArray<ProjectMods.ModProject>) =>
  Layer.build(
    StudioMods.layer.pipe(
      Layer.provide(ModsWatcher.layerSilent),
      Layer.provide(ProjectMods.layerOf(projects)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    ),
  ).pipe(Effect.map((context) => Context.get(context, StudioMods.StudioMods)));

const seed = Effect.fn(function* (folder: string, seeds: Seeds) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(folder, { recursive: true });
  for (const [name, contents] of Object.entries(seeds)) {
    yield* fs.makeDirectory(path.join(folder, name), { recursive: true });
    for (const [file, text] of Object.entries(contents)) {
      yield* fs.writeFileString(path.join(folder, name, file), text);
    }
  }
});

/**
 * A scratch machine: `machine` seeds its own mods folder, and each project is
 * a folder with the given mods committed under `.specweave/mods`.
 */
const scratch = Effect.fn(function* (input: {
  readonly machine?: Seeds;
  readonly projects: Readonly<Record<string, Seeds>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "project-mods-" });
  const baseDir = path.join(root, "home");
  const modsDir = path.join(baseDir, "userdata", "mods");
  yield* seed(modsDir, input.machine ?? {});
  const projects: ProjectMods.ModProject[] = [];
  for (const [title, seeds] of Object.entries(input.projects)) {
    const workspaceRoot = path.join(root, title);
    yield* fs.makeDirectory(workspaceRoot, { recursive: true });
    yield* seed(ProjectMods.projectModsPath(workspaceRoot), seeds);
    projects.push({ id: `project:${title}`, title, workspaceRoot });
  }
  const shared = (title: string) => ProjectMods.projectModsPath(path.join(root, title));
  return { root, baseDir, modsDir, projects, shared, mods: yield* home(baseDir, projects) };
});

const find = (list: ModsListResult, name: string, projectId?: string) =>
  list.mods.find((mod) => mod.name === name && mod.project?.id === projectId);

it.layer(NodeServices.layer)("project mods", (it) => {
  it.effect(
    "offers a committed mod as pending, and runs it only at the hash a person approved here",
    () =>
      Effect.gen(function* () {
        const { mods, shared } = yield* scratch({
          projects: { atlas: { "team-pane": files("team-pane") } },
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const offered = find(yield* mods.list, "team-pane", "project:atlas");
        assert.equal(offered?.status, "pending");
        assert.deepEqual(offered?.project, { id: "project:atlas", title: "atlas" });
        assert.isUndefined(offered?.starter);
        assert.isUndefined(offered?.source, "nothing of a pending mod reaches a client");

        // A request that does not name the project is for the machine's own mod, which does not exist.
        const unnamed = yield* mods
          .approve({ name: "team-pane", sha256: offered!.sha256! })
          .pipe(Effect.flip);
        assert.match(unnamed.detail, /no longer available/u);
        const elsewhere = yield* mods
          .approve({ name: "team-pane", sha256: offered!.sha256!, projectId: "project:other" })
          .pipe(Effect.flip);
        assert.match(elsewhere.detail, /no longer available/u);
        const wrongHash = yield* mods
          .approve({ name: "team-pane", sha256: "a".repeat(64), projectId: "project:atlas" })
          .pipe(Effect.flip);
        assert.match(wrongHash.detail, /changed after you reviewed it/u);
        assert.equal(find(yield* mods.list, "team-pane", "project:atlas")?.status, "pending");

        const approved = yield* mods.approve({
          name: "team-pane",
          sha256: offered!.sha256!,
          projectId: "project:atlas",
        });
        const running = find(approved, "team-pane", "project:atlas");
        assert.equal(running?.status, "approved");
        assert.equal(running?.source, MODULE);
        // The approval is this machine's: nothing was written into the repository.
        assert.deepEqual((yield* fs.readDirectory(shared("atlas"))).toSorted(), ["team-pane"]);
        assert.deepEqual(
          (yield* fs.readDirectory(path.join(shared("atlas"), "team-pane"))).toSorted(),
          ["mod.json", "register.js"],
        );
      }),
  );

  it.effect("stays pending in a second home that has the same project", () =>
    Effect.gen(function* () {
      const first = yield* scratch({ projects: { atlas: { "team-pane": files("team-pane") } } });
      const path = yield* Path.Path;
      const offered = find(yield* first.mods.list, "team-pane", "project:atlas");
      yield* first.mods.approve({
        name: "team-pane",
        sha256: offered!.sha256!,
        projectId: "project:atlas",
      });
      // A teammate's machine: the same checkout, its own home.
      const teammate = yield* home(path.join(first.root, "teammate-home"), first.projects);
      const theirs = find(yield* teammate.list, "team-pane", "project:atlas");
      assert.equal(theirs?.status, "pending");
      assert.equal(theirs?.sha256, offered?.sha256, "the same files have the same fingerprint");
      assert.isUndefined(theirs?.source);
    }),
  );

  it.effect("pauses on any change to the files, and turns off and on again by project", () =>
    Effect.gen(function* () {
      const { mods, shared } = yield* scratch({
        projects: { atlas: { "team-pane": files("team-pane") } },
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const target = { name: "team-pane", projectId: "project:atlas" };
      const first = find(yield* mods.list, "team-pane", "project:atlas")!;
      yield* mods.approve({ ...target, sha256: first.sha256! });
      // A pull, a checkout or an edit: the bytes differ.
      yield* fs.writeFileString(
        path.join(shared("atlas"), "team-pane", "register.js"),
        `${MODULE}// pulled\n`,
      );
      const changed = find(yield* mods.list, "team-pane", "project:atlas")!;
      assert.equal(changed.status, "changed");
      assert.isUndefined(changed.source);
      assert.notEqual(changed.sha256, first.sha256);
      const stale = yield* mods.approve({ ...target, sha256: first.sha256! }).pipe(Effect.flip);
      assert.match(stale.detail, /changed after you reviewed it/u);
      assert.equal(
        find(
          yield* mods.approve({ ...target, sha256: changed.sha256! }),
          "team-pane",
          "project:atlas",
        )?.status,
        "approved",
      );
      assert.equal(
        find(yield* mods.disable(target), "team-pane", "project:atlas")?.status,
        "disabled",
      );
      // Turning a mod off without naming its project reaches no project mod.
      const unnamed = yield* mods.disable({ name: "team-pane" }).pipe(Effect.flip);
      assert.match(unnamed.detail, /no longer available/u);
    }),
  );

  it.effect("keeps approvals apart by origin and by project", () =>
    Effect.gen(function* () {
      const { mods, baseDir, modsDir, shared } = yield* scratch({
        projects: { atlas: { "team-pane": files("team-pane") }, borealis: {} },
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const approvalsPath = path.join(baseDir, "userdata", "mod-approvals.json");
      const sha256 = find(yield* mods.list, "team-pane", "project:atlas")!.sha256!;
      const write = (approvals: Record<string, unknown>) =>
        fs.writeFileString(approvalsPath, JSON.stringify(approvals));
      const status = (projectId?: string) =>
        mods.list.pipe(Effect.map((list) => find(list, "team-pane", projectId)?.status));

      // A machine mod's record of the same name and contents approves no project mod.
      yield* write({ "team-pane": { sha256 } });
      assert.equal(yield* status("project:atlas"), "pending");
      // A record under the project's key that does not say it is that project's is not one.
      yield* write({ "project:project:atlas:team-pane": { sha256 } });
      assert.equal(yield* status("project:atlas"), "pending");
      yield* write({ "project:project:atlas:team-pane": { sha256, project: "project:borealis" } });
      assert.equal(yield* status("project:atlas"), "pending");
      yield* write({
        "project:project:atlas:team-pane": { sha256, project: "project:atlas", starter: true },
      });
      assert.equal(yield* status("project:atlas"), "pending");

      // Approved for atlas. The same bytes then move to another project, and to the machine.
      yield* mods.approve({ name: "team-pane", sha256, projectId: "project:atlas" });
      assert.equal(yield* status("project:atlas"), "approved");
      const saved = JSON.parse(yield* fs.readFileString(approvalsPath)) as Record<string, unknown>;
      assert.deepEqual(Object.keys(saved), ["project:project:atlas:team-pane"]);
      yield* fs.rename(
        path.join(shared("atlas"), "team-pane"),
        path.join(shared("borealis"), "team-pane"),
      );
      const moved = find(yield* mods.list, "team-pane", "project:borealis");
      assert.equal(moved?.sha256, sha256);
      assert.equal(moved?.status, "pending", "another project's approval does not count");
      yield* fs.rename(path.join(shared("borealis"), "team-pane"), path.join(modsDir, "team-pane"));
      const local = find(yield* mods.list, "team-pane");
      assert.equal(local?.sha256, sha256);
      assert.equal(
        local?.status,
        "pending",
        "a project's approval does not count for a machine mod",
      );
      assert.equal(
        ProjectMods.modApprovalKey({ name: "team-pane" }),
        "team-pane",
        "machine records keep the key they always had",
      );
    }),
  );

  it.effect(
    "never lets a project mod take a starter's, a machine mod's or an earlier project's name",
    () =>
      Effect.gen(function* () {
        const { mods } = yield* scratch({
          machine: { "my-pane": files("my-pane") },
          projects: {
            atlas: {
              "focus-timer": files("focus-timer"),
              "my-pane": files("my-pane", { description: "The project's" }),
              "team-pane": files("team-pane"),
            },
            borealis: { "team-pane": files("team-pane", { description: "The later project's" }) },
          },
        });
        const mine = find(yield* mods.list, "my-pane")!;
        yield* mods.approve({ name: "my-pane", sha256: mine.sha256! });
        const list = yield* mods.list;

        // The starter is still the starter, and still approvable as one.
        const starter = find(list, "focus-timer");
        assert.isTrue(starter?.starter);
        assert.equal(starter?.status, "pending");
        const shadow = find(list, "focus-timer", "project:atlas");
        assert.equal(shadow?.status, "invalid");
        assert.match(String(shadow?.problems[0]), /built-in Persi starter/u);
        assert.isUndefined(shadow?.starter, "a project mod is never listed as a starter");

        // The machine's own mod keeps running; the project's of that name is not loaded.
        assert.equal(find(list, "my-pane")?.status, "approved");
        const taken = find(list, "my-pane", "project:atlas");
        assert.equal(taken?.status, "invalid");
        assert.match(String(taken?.problems[0]), /This machine's mods folder already holds/u);

        // Between projects the one added first keeps the name.
        assert.equal(find(list, "team-pane", "project:atlas")?.status, "pending");
        const later = find(list, "team-pane", "project:borealis");
        assert.equal(later?.status, "invalid");
        assert.match(String(later?.problems[0]), /The project "atlas" already shares/u);

        // What is not loaded cannot be approved, whatever hash is offered.
        for (const refused of [shadow, taken, later]) {
          const error = yield* mods
            .approve({
              name: refused!.name,
              sha256: refused!.sha256!,
              projectId: refused!.project!.id,
            })
            .pipe(Effect.flip);
          assert.match(error.detail, /cannot be loaded/u);
        }
        const after = yield* mods.list;
        assert.isUndefined(find(after, "focus-timer", "project:atlas")?.source);
        assert.isUndefined(find(after, "team-pane", "project:borealis")?.source);
        // Each name runs at most once.
        const running = after.mods
          .filter((mod) => mod.status === "approved")
          .map((mod) => mod.name);
        assert.deepEqual(running, [...new Set(running)]);
      }),
  );

  it.effect("reads only real folders and files inside the project's own .specweave/mods", () =>
    Effect.gen(function* () {
      const { mods, root, shared, projects, baseDir } = yield* scratch({
        projects: {
          atlas: {
            "team-pane": files("team-pane"),
            "linked-file": {
              "mod.json": JSON.stringify({
                name: "linked-file",
                version: "0.1.0",
                main: "./register.js",
              }),
            },
            "escapes-folder": files("escapes-folder", { main: "../team-pane/register.js" }),
            Bad_Name: files("Bad_Name"),
            "too-big": {
              ...files("too-big"),
              "register.js": `${MODULE}// ${"x".repeat(StudioMods.MAX_MODULE_BYTES)}\n`,
            },
          },
          linked: {},
          outside: {},
        },
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Loadable files that are not in any project.
      const elsewhere = path.join(root, "elsewhere");
      yield* seed(elsewhere, {
        "linked-folder": files("linked-folder"),
        "stolen-pane": files("stolen-pane"),
      });
      yield* fs.symlink(
        path.join(elsewhere, "linked-folder"),
        path.join(shared("atlas"), "linked-folder"),
      );
      yield* fs.symlink(
        path.join(elsewhere, "linked-folder", "register.js"),
        path.join(shared("atlas"), "linked-file", "register.js"),
      );
      // A whole mods folder that is a link, and a `.specweave` that is one.
      yield* fs.remove(shared("linked"), { recursive: true });
      yield* fs.symlink(elsewhere, shared("linked"));
      yield* fs.remove(path.join(root, "outside", ".specweave"), { recursive: true });
      yield* fs.symlink(path.join(root, "linked-parent"), path.join(root, "outside", ".specweave"));
      yield* seed(path.join(root, "linked-parent", "mods"), {
        "stolen-pane": files("stolen-pane"),
      });

      const list = yield* mods.list;
      assert.equal(find(list, "team-pane", "project:atlas")?.status, "pending");
      for (const name of [
        "linked-folder",
        "linked-file",
        "escapes-folder",
        "Bad_Name",
        "too-big",
      ]) {
        const entry = find(list, name, "project:atlas");
        assert.equal(entry?.status, "invalid", name);
        assert.isUndefined(entry?.source, name);
      }
      assert.match(String(find(list, "linked-folder", "project:atlas")?.problems[0]), /is a link/u);
      assert.isUndefined(find(list, "linked-folder", "project:atlas")?.sha256);
      // Nothing behind a linked `.specweave` or `.specweave/mods` is offered at all.
      assert.deepEqual(
        list.mods
          .filter((mod) => mod.name === "stolen-pane" || mod.project?.id !== "project:atlas")
          .filter((mod) => mod.project !== undefined),
        [],
      );
      for (const title of ["linked", "outside"]) {
        const folder = ProjectMods.resolveProjectModsFolder(path.join(root, title));
        assert.equal(folder.kind, "refused", title);
      }
      // A proposal is not written through such a link either.
      const teammate = yield* home(baseDir, projects);
      const refused = yield* teammate.propose({
        name: "new-pane",
        manifestText: files("new-pane")["mod.json"],
        source: MODULE,
        projectId: "project:linked",
      });
      assert.isFalse(refused.written);
      assert.isFalse(yield* fs.exists(path.join(elsewhere, "new-pane")));
      // A read names the mod and its project; it never takes a path.
      const read = yield* mods.read({ name: "linked-folder", projectId: "project:atlas" });
      assert.isNull(read.source);
      assert.isNull(read.sha256);
      const gone = yield* mods.read({ name: "stolen-pane", projectId: "project:linked" });
      assert.isNull(gone.sha256);
      assert.isAbove(gone.problems.length, 0);
    }),
  );

  it.effect("counts project mods after the machine's own, at most eight per project", () =>
    Effect.gen(function* () {
      const many = (prefix: string, count: number): Seeds =>
        Object.fromEntries(
          Array.from({ length: count }, (_, index) => {
            const name = `${prefix}-${String(index).padStart(2, "0")}`;
            return [name, files(name)];
          }),
        );
      const big = yield* scratch({ projects: { atlas: many("shared", 10) } });
      const shared = (yield* big.mods.list).mods.filter((mod) => mod.project !== undefined);
      assert.deepEqual(
        shared.map((mod) => mod.name),
        Object.keys(many("shared", ProjectMods.MAX_PROJECT_MODS)),
      );

      // 24 machine folders and the seven starters leave one slot.
      const crowded = yield* scratch({
        machine: many("mine", 24),
        projects: { atlas: many("shared", 3) },
      });
      const list = yield* crowded.mods.list;
      assert.lengthOf(list.mods, StudioMods.MAX_MODS);
      assert.deepEqual(
        list.mods.filter((mod) => mod.project !== undefined).map((mod) => mod.name),
        ["shared-00"],
      );
      assert.lengthOf(
        list.mods.filter((mod) => mod.starter),
        7,
        "no starter is pushed out",
      );
      // A project never pushes out a machine folder either.
      const full = yield* scratch({
        machine: many("mine", 32),
        projects: { atlas: many("shared", 3) },
      });
      const all = (yield* full.mods.list).mods;
      assert.lengthOf(all, StudioMods.MAX_MODS);
      assert.isTrue(all.every((mod) => mod.project === undefined && mod.starter !== true));
    }),
  );

  it.effect("writes a project proposal into that project's folder only, as pending", () =>
    Effect.gen(function* () {
      const { mods, modsDir, shared, root } = yield* scratch({
        machine: { "my-pane": files("my-pane") },
        projects: { atlas: {}, borealis: { "their-pane": files("their-pane") } },
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The project had no `.specweave/mods` at all.
      yield* fs.remove(path.join(root, "atlas", ".specweave"), { recursive: true });
      const propose = (name: string, projectId?: string) =>
        mods.propose({
          name,
          manifestText: files(name)["mod.json"],
          source: MODULE,
          ...(projectId === undefined ? {} : { projectId }),
        });

      const proposal = yield* propose("team-pane", "project:atlas");
      assert.isTrue(proposal.written);
      if (!proposal.written) return;
      assert.equal(proposal.mod.status, "pending");
      assert.deepEqual(proposal.mod.project, { id: "project:atlas", title: "atlas" });
      assert.equal(proposal.folder, path.join(shared("atlas"), "team-pane"));
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(shared("atlas"), "team-pane"))).toSorted(),
        ["mod.json", "register.js"],
      );
      assert.deepEqual(
        yield* fs.readDirectory(shared("atlas")),
        ["team-pane"],
        "no staging folder is left",
      );
      assert.deepEqual(
        yield* fs.readDirectory(modsDir),
        ["my-pane"],
        "nothing is written for the machine",
      );
      assert.deepEqual(yield* fs.readDirectory(shared("borealis")), ["their-pane"]);
      assert.isUndefined(find(yield* mods.list, "team-pane", "project:atlas")?.source);

      // A project the machine does not read mods from gets nothing.
      const unknown = yield* propose("other-pane", "project:nowhere");
      assert.isFalse(unknown.written);
      assert.match(String(!unknown.written && unknown.problems[0]), /does not share mods/u);

      // One name, one mod: no proposal takes a name another origin holds.
      for (const [name, projectId, reason] of [
        ["my-pane", "project:atlas", /This machine's mods folder already holds/u],
        ["their-pane", "project:atlas", /The project "borealis" already shares/u],
        ["team-pane", undefined, /The project "atlas" already shares/u],
        ["focus-timer", "project:atlas", /built-in Persi starter/u],
      ] as const) {
        const refused = yield* propose(name, projectId);
        assert.isFalse(refused.written, name);
        assert.match(String(!refused.written && refused.problems[0]), reason, name);
      }
      assert.deepEqual(yield* fs.readDirectory(shared("atlas")), ["team-pane"]);
      assert.deepEqual(yield* fs.readDirectory(modsDir), ["my-pane"]);
      assert.equal(find(yield* mods.list, "their-pane", "project:borealis")?.status, "pending");

      // An approved project mod proposed at new contents pauses, as a machine mod does.
      const approved = yield* mods.approve({
        name: "team-pane",
        sha256: proposal.mod.sha256,
        projectId: "project:atlas",
      });
      assert.equal(find(approved, "team-pane", "project:atlas")?.status, "approved");
      const again = yield* mods.propose({
        name: "team-pane",
        manifestText: files("team-pane")["mod.json"],
        source: `${MODULE}// second\n`,
        projectId: "project:atlas",
      });
      assert.isTrue(again.written && again.mod.status === "changed");
    }),
  );

  it.effect("refuses a project proposal that would not be listed", () =>
    Effect.gen(function* () {
      const seeds = Object.fromEntries(
        Array.from({ length: ProjectMods.MAX_PROJECT_MODS + 1 }, (_, index) => [
          `shared-${index}`,
          files(`shared-${index}`),
        ]),
      );
      const { mods, shared } = yield* scratch({ projects: { atlas: seeds } });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const before = yield* fs.readFileString(
        path.join(shared("atlas"), "shared-8", "register.js"),
      );
      for (const name of ["shared-8", "zz-new"]) {
        const refused = yield* mods.propose({
          name,
          manifestText: files(name)["mod.json"],
          source: `${MODULE}// update\n`,
          projectId: "project:atlas",
        });
        assert.isFalse(refused.written, name);
        assert.match(
          String(!refused.written && refused.problems[0]),
          /already shares 8 mods/u,
          name,
        );
      }
      assert.equal(
        yield* fs.readFileString(path.join(shared("atlas"), "shared-8", "register.js")),
        before,
      );
      assert.isFalse(yield* fs.exists(path.join(shared("atlas"), "zz-new")));
      // One that is listed can still be updated.
      const update = yield* mods.propose({
        name: "shared-0",
        manifestText: files("shared-0")["mod.json"],
        source: `${MODULE}// update\n`,
        projectId: "project:atlas",
      });
      assert.isTrue(update.written);
    }),
  );
});

it("reads mods from a person's own code projects, oldest first, one per folder", () => {
  const row = (projectId: string, overrides: Partial<ProjectMods.ModProjectRow> = {}) => ({
    projectId,
    title: projectId,
    workspaceRoot: `/projects/${projectId}`,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  });
  const projects = ProjectMods.eligibleModProjects([
    row("newer", { createdAt: "2026-12-05T00:00:00.000Z" }),
    row("older"),
    row("archived", { workspaceSettings: { archived: true } }),
    row("assistant", { workspaceSettings: { kind: "personal" } }),
    row("made-by-a-check", { workspaceSettings: { origin: "automated" } }),
    row("no-folder", { workspaceRoot: null }),
    row("deleted", { deletedAt: "2026-12-02T00:00:00.000Z" }),
    row("same-folder", { workspaceRoot: "/projects/older", createdAt: "2026-12-03T00:00:00.000Z" }),
  ]);
  assert.deepEqual(
    projects.map((project) => project.id),
    ["older", "newer"],
  );
  const many = Array.from({ length: ProjectMods.MAX_MOD_PROJECTS + 5 }, (_, index) =>
    row(`p${String(index).padStart(2, "0")}`),
  );
  assert.lengthOf(ProjectMods.eligibleModProjects(many), ProjectMods.MAX_MOD_PROJECTS);
});
