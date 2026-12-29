import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ModsWatcher from "./ModsWatcher.ts";
import * as ProjectMods from "./ProjectMods.ts";
import * as StudioMods from "./StudioMods.ts";

const MODULE = `export function register(on) {
  on("app.start", ($, e, next) => next(e));
}
`;
const manifestText = (name: string, manifest: Record<string, unknown> = {}) =>
  JSON.stringify({ name, version: "0.1.0", main: "./register.js", ...manifest });
const files = (name: string) => ({ "mod.json": manifestText(name), "register.js": MODULE });

/**
 * A scratch machine whose projects can change while it runs, with a watcher
 * that records what it is asked to follow and each time clients are told to
 * list again.
 */
const machine = Effect.fn(function* (
  titles: ReadonlyArray<string>,
  /** Runs once, when a proposal starts writing its files. */
  whileWriting?: Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "project-mods-changes-" });
  const baseDir = path.join(root, "home");
  const modsDir = path.join(baseDir, "userdata", "mods");
  yield* fs.makeDirectory(modsDir, { recursive: true });
  const project = (title: string): ProjectMods.ModProject => ({
    id: `project:${title}`,
    title,
    workspaceRoot: path.join(root, title),
  });
  const state = {
    projects: titles.map(project),
    followed: [] as ReadonlyArray<ModsWatcher.FollowedFolder>,
    /** Runs after a caller read the projects and before it gets them. */
    afterRead: undefined as Effect.Effect<void> | undefined,
    /** Runs after the watcher was moved and before `sync` returns. */
    afterSync: undefined as Effect.Effect<void> | undefined,
  };
  const notified = yield* Queue.unbounded<number>();
  let notifications = 0;
  const context = yield* Layer.build(
    StudioMods.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ModsWatcher.ModsWatcher,
          ModsWatcher.ModsWatcher.of({
            changes: Stream.empty,
            notify: Effect.suspend(() => Queue.offer(notified, ++notifications)).pipe(
              Effect.asVoid,
            ),
            watch: () => Effect.void,
            sync: (folders) =>
              Effect.suspend(() => {
                state.followed = folders;
                return state.afterSync ?? Effect.void;
              }),
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          ProjectMods.ModProjects,
          ProjectMods.ModProjects.of({
            list: Effect.suspend(() => {
              const read = state.projects;
              return (state.afterRead ?? Effect.void).pipe(Effect.as(read));
            }),
            connect: () => Effect.void,
          }),
        ),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    ),
  ).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      whileWriting === undefined
        ? fs
        : FileSystem.FileSystem.of({
            ...fs,
            // The staging folder is made after every check and before the move.
            makeDirectory: (folder, options) =>
              (path.basename(folder).startsWith(".proposal-") ? whileWriting : Effect.void).pipe(
                Effect.andThen(fs.makeDirectory(folder, options)),
              ),
          }),
    ),
  );
  const shared = (title: string) => ProjectMods.projectModsPath(path.join(root, title));
  const write = (folder: string, contents: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(folder, { recursive: true });
      for (const [file, text] of Object.entries(contents)) {
        yield* fs.writeFileString(path.join(folder, file), text);
      }
    });
  for (const title of titles) yield* fs.makeDirectory(path.join(root, title), { recursive: true });
  return {
    root,
    modsDir,
    state,
    project,
    shared,
    write,
    notified,
    notifications: () => notifications,
    usable: (title: string) =>
      state.followed.find((folder) => folder.path === shared(title))?.usable(),
    mods: Context.get(context, StudioMods.StudioMods),
  };
});

it.layer(NodeServices.layer)("project mods as projects and their folders change", (it) => {
  it.effect("watches a project's mods only while they are a real folder inside the project", () =>
    Effect.gen(function* () {
      const { mods, root, shared, write, usable, state } = yield* machine([
        "atlas",
        "linked",
        "linked-parent",
        "file",
      ]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* write(path.join(shared("atlas"), "team-pane"), files("team-pane"));
      // Three repositories that point the folder somewhere else, or make it a file.
      const outside = path.join(root, "outside");
      yield* write(path.join(outside, "stolen-pane"), files("stolen-pane"));
      yield* fs.makeDirectory(path.dirname(shared("linked")), { recursive: true });
      yield* fs.symlink(outside, shared("linked"));
      yield* write(path.join(root, "elsewhere", "mods", "stolen-pane"), files("stolen-pane"));
      yield* fs.symlink(path.join(root, "elsewhere"), path.dirname(shared("linked-parent")));
      yield* fs.makeDirectory(path.dirname(shared("file")), { recursive: true });
      yield* fs.writeFileString(shared("file"), "not a folder");

      yield* mods.list;
      assert.sameMembers(
        state.followed.map((folder) => folder.path),
        ["atlas", "linked", "linked-parent", "file"].map(shared),
        "only each project's own mods path is ever followed",
      );
      assert.isTrue(usable("atlas"));
      assert.isFalse(usable("linked"), "a linked mods folder is not watched");
      assert.isFalse(usable("linked-parent"), "nor one behind a linked .specweave");
      assert.isFalse(usable("file"), "nor a file of that name");

      // A pull that replaces the folder with a link ends the watch at the next look.
      yield* fs.remove(shared("atlas"), { recursive: true });
      assert.isFalse(usable("atlas"), "a missing folder is not watched");
      yield* fs.symlink(outside, shared("atlas"));
      assert.isFalse(usable("atlas"));
      yield* fs.remove(shared("atlas"));
      yield* write(path.join(shared("atlas"), "team-pane"), files("team-pane"));
      assert.isTrue(usable("atlas"));
    }),
  );

  it.effect("stops an archived or deleted project's mod and lets go of its folder at once", () =>
    Effect.gen(function* () {
      const { mods, shared, write, state, project, notified, notifications } = yield* machine([
        "atlas",
        "borealis",
      ]);
      const path = yield* Path.Path;
      yield* write(path.join(shared("atlas"), "team-pane"), files("team-pane"));
      yield* write(path.join(shared("borealis"), "notes"), files("notes"));
      const offered = (yield* mods.list).mods.find((mod) => mod.name === "team-pane");
      yield* mods.approve({
        name: "team-pane",
        sha256: offered!.sha256!,
        projectId: "project:atlas",
      });
      const before = notifications();
      // Nothing about the projects changed: clients are not told to list again.
      yield* mods.projectsChanged;
      assert.equal(notifications(), before);

      // The store no longer lists the project (archived or deleted).
      state.projects = [project("borealis")];
      yield* mods.projectsChanged;
      assert.equal(notifications(), before + 1, "clients list again at once");
      assert.deepEqual(
        state.followed.map((folder) => folder.path),
        [shared("borealis")],
        "the removed project's folder is no longer followed",
      );
      const after = yield* mods.list;
      assert.isUndefined(
        after.mods.find((mod) => mod.name === "team-pane"),
        "its mod is not offered, so every window stops it",
      );

      // A project added while the app runs is followed and announced the same way.
      const events = yield* Queue.unbounded<unknown>();
      yield* mods.followProjectChanges(Stream.fromQueue(events));
      yield* mods.followProjectChanges(Stream.fromQueue(events));
      while ((yield* Queue.size(notified)) > 0) yield* Queue.take(notified);
      state.projects = [project("borealis"), project("atlas")];
      yield* Queue.offer(events, { type: "project.created" });
      assert.equal(yield* Queue.take(notified), before + 2, "one change, told once");
      assert.sameMembers(
        state.followed.map((folder) => folder.path),
        [shared("borealis"), shared("atlas")],
      );
      // A rename changes what the mod's origin says.
      state.projects = [project("borealis"), { ...project("atlas"), title: "Atlas 2" }];
      yield* Queue.offer(events, { type: "project.meta-updated" });
      assert.equal(yield* Queue.take(notified), before + 3);
      assert.equal(
        (yield* mods.list).mods.find((mod) => mod.name === "team-pane")?.project?.title,
        "Atlas 2",
      );
    }),
  );

  it.effect("lets the holder of a name be updated while another project's copy is refused", () =>
    Effect.gen(function* () {
      const { mods, modsDir, shared, write } = yield* machine(["atlas", "borealis"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* write(path.join(modsDir, "usage-pane"), files("usage-pane"));
      yield* write(path.join(shared("atlas"), "team-pane"), files("team-pane"));
      // The later project holds both names too; an empty folder is enough.
      yield* fs.makeDirectory(path.join(shared("borealis"), "usage-pane"), { recursive: true });
      yield* write(path.join(shared("borealis"), "team-pane"), files("team-pane"));
      const list = yield* mods.list;
      assert.lengthOf(
        list.mods.filter((mod) => mod.project?.id === "project:borealis"),
        2,
      );
      assert.isTrue(
        list.mods
          .filter((mod) => mod.project?.id === "project:borealis")
          .every((mod) => mod.status === "invalid"),
      );

      const edited = `${MODULE}// edited\n`;
      const machineUpdate = yield* mods.propose({
        name: "usage-pane",
        manifestText: manifestText("usage-pane"),
        source: edited,
      });
      assert.isTrue(machineUpdate.written, JSON.stringify(machineUpdate));
      const projectUpdate = yield* mods.propose({
        name: "team-pane",
        manifestText: manifestText("team-pane"),
        source: edited,
        projectId: "project:atlas",
      });
      assert.isTrue(projectUpdate.written, JSON.stringify(projectUpdate));
      assert.equal(
        yield* fs.readFileString(path.join(shared("atlas"), "team-pane", "register.js")),
        edited,
      );
      // The refused copy still cannot take the name.
      const loser = yield* mods.propose({
        name: "team-pane",
        manifestText: manifestText("team-pane"),
        source: edited,
        projectId: "project:borealis",
      });
      assert.isFalse(loser.written);
      assert.equal(
        yield* fs.readFileString(path.join(shared("borealis"), "team-pane", "register.js")),
        MODULE,
      );
    }),
  );

  it.effect("replaces only its two files in a project's folder and deletes nothing", () =>
    Effect.gen(function* () {
      const { mods, shared, write } = yield* machine(["atlas"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(shared("atlas"), "team-pane");
      yield* write(folder, {
        ...files("team-pane"),
        "README.md": "how the team uses it\n",
        "helper.js": "export const x = 1;\n",
      });
      yield* fs.makeDirectory(path.join(folder, "tests"));
      const edited = `${MODULE}// edited\n`;
      const proposal = {
        name: "team-pane",
        manifestText: manifestText("team-pane"),
        source: edited,
        projectId: "project:atlas",
      };
      const refused = yield* mods.propose(proposal);
      assert.isFalse(refused.written);
      assert.match(String(refused.problems?.[0]), /README\.md, helper\.js, tests/u);
      assert.match(String(refused.problems?.[0]), /never deletes anything else/u);
      assert.sameMembers(yield* fs.readDirectory(folder), [
        "README.md",
        "helper.js",
        "mod.json",
        "register.js",
        "tests",
      ]);
      assert.equal(yield* fs.readFileString(path.join(folder, "register.js")), MODULE);
      assert.sameMembers(yield* fs.readDirectory(shared("atlas")), ["team-pane"]);

      // A module of another name left from before is not this proposal's to remove.
      const renamed = yield* mods.propose({
        ...proposal,
        manifestText: manifestText("team-pane", { main: "./pane.js" }),
      });
      assert.isFalse(renamed.written);

      // With only the mod's two files there, they are replaced in place.
      for (const extra of ["README.md", "helper.js", "tests"]) {
        yield* fs.remove(path.join(folder, extra), { recursive: true });
      }
      const identity = (yield* fs.stat(folder)).ino;
      const written = yield* mods.propose(proposal);
      assert.isTrue(written.written, JSON.stringify(written));
      assert.equal(yield* fs.readFileString(path.join(folder, "register.js")), edited);
      assert.sameMembers(yield* fs.readDirectory(folder), ["mod.json", "register.js"]);
      assert.deepEqual((yield* fs.stat(folder)).ino, identity, "the folder itself is kept");
      assert.sameMembers(
        yield* fs.readDirectory(shared("atlas")),
        ["team-pane"],
        "nothing is left over",
      );
    }),
  );

  it.effect("never removes a project folder that appears while a proposal is written", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A pull, or a person, makes the folder after the proposal looked.
      const meanwhile: { pull: Effect.Effect<void> } = { pull: Effect.void };
      const { mods, shared, write } = yield* machine(
        ["atlas"],
        Effect.suspend(() => meanwhile.pull),
      );
      const proposal = (name: string) => ({
        name,
        manifestText: manifestText(name),
        source: `${MODULE}// proposed\n`,
        projectId: "project:atlas",
      });
      for (const [name, contents] of [
        ["with-notes", { "NOTES.md": "a teammate's notes\n" }],
        ["with-a-mod", files("with-a-mod")],
        ["empty", {}],
      ] as const) {
        const folder = path.join(shared("atlas"), name);
        meanwhile.pull = write(folder, contents).pipe(Effect.orDie);
        const refused = yield* mods.propose(proposal(name));
        assert.isFalse(refused.written, name);
        assert.match(String(refused.problems?.[0]), /appeared in .* while this proposal/u, name);
        assert.sameMembers(yield* fs.readDirectory(folder), Object.keys(contents), name);
        for (const [file, text] of Object.entries(contents)) {
          assert.equal(yield* fs.readFileString(path.join(folder, file)), text, name);
        }
      }
      // Nothing of the proposals is left beside them.
      assert.sameMembers(yield* fs.readDirectory(shared("atlas")), [
        "with-notes",
        "with-a-mod",
        "empty",
      ]);
    }),
  );

  it.effect("tells windows of a project change once, whichever call sees it first", () =>
    Effect.gen(function* () {
      const { mods, shared, write, state, project, notifications } = yield* machine([
        "atlas",
        "borealis",
      ]);
      const path = yield* Path.Path;
      yield* write(path.join(shared("atlas"), "team-pane"), files("team-pane"));
      // The first listing, and listings after it, tell nobody anything.
      yield* mods.list;
      yield* mods.list;
      yield* mods.read({ name: "team-pane", projectId: "project:atlas" });
      assert.equal(notifications(), 0);

      // Archived. A window lists before the project's event is handled.
      state.projects = [project("borealis")];
      yield* mods.list;
      assert.equal(notifications(), 1, "the listing that saw the change tells the other windows");
      yield* mods.projectsChanged;
      yield* mods.list;
      assert.equal(notifications(), 1, "and the event that follows does not tell them again");

      // The other order: the event first, then the listings it causes.
      state.projects = [project("borealis"), { ...project("atlas"), title: "Atlas 2" }];
      yield* mods.projectsChanged;
      yield* mods.list;
      yield* mods.projectsChanged;
      assert.equal(notifications(), 2);
    }),
  );

  it.effect("ends on the newest projects when a caller that read older ones finishes last", () =>
    Effect.gen(function* () {
      const { mods, shared, state, project, notifications } = yield* machine(["atlas", "borealis"]);
      yield* mods.list;
      assert.equal(notifications(), 0);

      // One caller reads the projects and is held before it acts on them.
      const hasRead = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      state.afterRead = Deferred.succeed(hasRead, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const older = yield* mods.projectsChanged.pipe(Effect.forkChild);
      yield* Deferred.await(hasRead);
      // The project is archived, and a second caller sees that.
      state.afterRead = undefined;
      state.projects = [project("borealis")];
      const newer = yield* mods.projectsChanged.pipe(Effect.forkChild);
      // Time for the second caller to do all it can before the first goes on.
      for (let turn = 0; turn < 200; turn += 1) yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(older);
      yield* Fiber.join(newer);

      assert.deepEqual(
        state.followed.map((folder) => folder.path),
        [shared("borealis")],
        "the watcher follows the projects there are now",
      );
      assert.equal(notifications(), 1, "windows are told of the one change once");
      yield* mods.list;
      assert.equal(notifications(), 1, "and a listing after it finds nothing new");
    }),
  );

  it.effect("still tells windows of a change whose first caller was interrupted", () =>
    Effect.gen(function* () {
      const { mods, shared, state, project, notifications } = yield* machine(["atlas", "borealis"]);
      yield* mods.list;
      assert.equal(notifications(), 0);

      // The project is archived. The first caller to see it (a listing whose
      // client then goes away) is cut off after the watcher moved and before
      // any window was told.
      state.projects = [project("borealis")];
      const synced = yield* Deferred.make<void>();
      state.afterSync = Deferred.succeed(synced, undefined).pipe(Effect.andThen(Effect.never));
      const first = yield* mods.list.pipe(Effect.forkChild);
      yield* Deferred.await(synced);
      yield* Fiber.interrupt(first);
      state.afterSync = undefined;
      assert.equal(notifications(), 0, "the interrupted caller told nobody");

      // The next caller, whichever it is, still tells them, once.
      yield* mods.projectsChanged;
      assert.equal(notifications(), 1, "the change is not lost with its first caller");
      assert.deepEqual(
        state.followed.map((folder) => folder.path),
        [shared("borealis")],
      );
      yield* mods.list;
      yield* mods.projectsChanged;
      assert.equal(notifications(), 1, "and nobody is told twice");

      // The same when a listing is the next caller.
      state.projects = [project("borealis"), project("atlas")];
      const again = yield* Deferred.make<void>();
      state.afterSync = Deferred.succeed(again, undefined).pipe(Effect.andThen(Effect.never));
      const second = yield* mods.projectsChanged.pipe(Effect.forkChild);
      yield* Deferred.await(again);
      yield* Fiber.interrupt(second);
      state.afterSync = undefined;
      yield* mods.list;
      assert.equal(notifications(), 2);
      yield* mods.list;
      assert.equal(notifications(), 2);
    }),
  );

  it.effect("writes nothing for a project whose folder is not on this machine", () =>
    Effect.gen(function* () {
      const { mods, root, state, project } = yield* machine(["atlas"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Deleted, or on a drive that is not mounted.
      state.projects = [project("atlas"), project("unmounted")];
      yield* fs.writeFileString(path.join(root, "a-file"), "");
      state.projects.push({ ...project("a-file") });
      for (const title of ["unmounted", "a-file"]) {
        const folder = ProjectMods.resolveProjectModsFolder(path.join(root, title));
        assert.equal(folder.kind, "refused", title);
        const refused = yield* mods.propose({
          name: "team-pane",
          manifestText: manifestText("team-pane"),
          source: MODULE,
          projectId: `project:${title}`,
        });
        assert.isFalse(refused.written, title);
        assert.match(String(refused.problems?.[0]), /does not exist on this machine/u);
      }
      assert.isFalse(yield* fs.exists(path.join(root, "unmounted")), "the folder is not made");
      assert.equal((yield* fs.stat(path.join(root, "a-file"))).type, "File");
      // The project that is there still lists and takes a proposal.
      const written = yield* mods.propose({
        name: "team-pane",
        manifestText: manifestText("team-pane"),
        source: MODULE,
        projectId: "project:atlas",
      });
      assert.isTrue(written.written, JSON.stringify(written));
    }),
  );
});
