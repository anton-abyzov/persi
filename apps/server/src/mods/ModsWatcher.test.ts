import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ModsWatcher from "./ModsWatcher.ts";

/**
 * The next change count after `act` started. `act` is repeated until the
 * watcher reports it: attaching a watch is not instant, so one write could
 * land before the watch exists.
 */
const nextChange = (
  watcher: ModsWatcher.ModsWatcher["Service"],
  act: Effect.Effect<void>,
  every: Duration.Input = "500 millis",
) =>
  Effect.gen(function* () {
    const next = yield* watcher.changes.pipe(Stream.drop(1), Stream.runHead, Effect.forkChild);
    const acting = yield* act.pipe(Effect.repeat(Schedule.spaced(every)), Effect.forkChild);
    const count = yield* Fiber.join(next);
    yield* Fiber.interrupt(acting);
    return count;
  });

describe("ModsWatcher", () => {
  it.live("reports a file written inside a watched mods folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const modsDir = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "mods-watcher-" }),
        "mods",
      );
      const watcher = yield* ModsWatcher.make([modsDir]);
      assert.isTrue(yield* fs.exists(modsDir), "the watched folder is created");
      yield* fs.makeDirectory(path.join(modsDir, "usage-pane"), { recursive: true });
      let edit = 0;
      const count = yield* nextChange(
        watcher,
        Effect.suspend(() =>
          fs.writeFileString(
            path.join(modsDir, "usage-pane", "register.js"),
            `export function register(on) {} // ${edit++}\n`,
          ),
        ).pipe(Effect.orDie),
      );
      assert.isTrue(count._tag === "Some" && count.value > 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports writes that never pause, within the 5 seconds an edit may take", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const modsDir = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "mods-watcher-" }),
        "mods",
      );
      const watcher = yield* ModsWatcher.make([modsDir]);
      let edit = 0;
      // Writes arrive faster than the reporting window, so no quiet gap ever comes.
      const count = yield* nextChange(
        watcher,
        Effect.suspend(() =>
          fs.writeFileString(path.join(modsDir, "mod.json"), `{"edit":${edit++}}`),
        ).pipe(Effect.orDie),
        "20 millis",
      ).pipe(Effect.timeoutOption("5 seconds"));
      assert.isTrue(
        count._tag === "Some" && count.value._tag === "Some" && count.value.value > 0,
        "continuous writes are reported",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports a change no folder holds, and a folder added later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "mods-watcher-" });
      const watcher = yield* ModsWatcher.make([]);
      assert.equal(Option.getOrNull(yield* watcher.changes.pipe(Stream.runHead)), 0);
      yield* watcher.notify;
      assert.equal(Option.getOrNull(yield* watcher.changes.pipe(Stream.runHead)), 1);

      const projectMods = path.join(base, "project", ".specweave", "mods");
      yield* watcher.watch(projectMods);
      yield* watcher.watch(projectMods);
      let edit = 0;
      const count = yield* nextChange(
        watcher,
        Effect.suspend(() =>
          fs.writeFileString(path.join(projectMods, "mod.json"), `{"edit":${edit++}}`),
        ).pipe(Effect.orDie),
      );
      assert.isTrue(count._tag === "Some" && count.value > 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("follows a project's mods folder without making it, and reports it appearing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "mods-watcher-" });
      const projectMods = path.join(base, "project", ".specweave", "mods");
      const watcher = yield* ModsWatcher.make([], { lookAgainAfter: "20 millis" });
      let pulled = false;
      yield* watcher.sync([{ path: projectMods, usable: () => pulled }]);
      assert.isFalse(
        yield* fs.exists(path.join(base, "project")),
        "nothing is created in a project",
      );
      assert.equal(Option.getOrNull(yield* watcher.changes.pipe(Stream.runHead)), 0);
      // A pull brings the folder: it is found on the next look, with no write after that.
      const appeared = yield* watcher.changes.pipe(
        Stream.drop(1),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* fs.makeDirectory(path.join(projectMods, "team-pane"), { recursive: true });
      pulled = true;
      const count = yield* Fiber.join(appeared).pipe(Effect.timeoutOption("5 seconds"));
      assert.isTrue(count._tag === "Some" && count.value._tag === "Some" && count.value.value > 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  /** A file system whose watches are recorded instead of started. */
  const recordedWatches = Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem;
    const log = yield* Queue.unbounded<string>();
    const fs = FileSystem.FileSystem.of({
      ...real,
      watch: (folder) =>
        Stream.unwrap(
          Queue.offer(log, `start ${folder}`).pipe(
            Effect.as(Stream.never.pipe(Stream.ensuring(Queue.offer(log, `end ${folder}`)))),
          ),
        ),
    });
    const next = Queue.take(log).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrNull),
    );
    return { fs, log, next };
  });

  it.live("watches a followed folder only while it is usable", () =>
    Effect.gen(function* () {
      const { fs, log, next } = yield* recordedWatches;
      const looks: boolean[] = [];
      let usable = false;
      const watcher = yield* ModsWatcher.make([], { lookAgainAfter: "10 millis" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      // A link or a file where the folder should be: looked at, never watched.
      yield* watcher.sync([
        {
          path: "/project/.specweave/mods",
          usable: () => {
            looks.push(usable);
            if (looks.length === 3) usable = true;
            return looks.at(-1) as boolean;
          },
        },
      ]);
      assert.equal(yield* next, "start /project/.specweave/mods");
      assert.deepEqual(looks.slice(0, 4), [false, false, false, true]);
      assert.equal(yield* Queue.size(log), 0, "one watch, started after the folder became usable");
      // It becomes a link while watched: the watch ends at the next look, by itself.
      const count = Option.getOrNull(yield* watcher.changes.pipe(Stream.runHead)) as number;
      const reported = yield* watcher.changes.pipe(
        Stream.filter((value) => value > count),
        Stream.runHead,
        Effect.forkChild,
      );
      usable = false;
      assert.equal(yield* next, "end /project/.specweave/mods");
      const after = yield* Fiber.join(reported).pipe(Effect.timeoutOption("5 seconds"));
      assert.isTrue(after._tag === "Some", "clients list again when the folder is let go of");
      assert.equal(yield* Queue.size(log), 0, "and it is not watched again while unusable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("lets go of a folder that sync no longer names", () =>
    Effect.gen(function* () {
      const { fs, log, next } = yield* recordedWatches;
      const watcher = yield* ModsWatcher.make([], { lookAgainAfter: "10 millis" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      const folder = (name: string) => ({ path: `/${name}/.specweave/mods`, usable: () => true });
      yield* watcher.sync([folder("atlas"), folder("borealis")]);
      assert.sameMembers(
        [yield* next, yield* next],
        ["start /atlas/.specweave/mods", "start /borealis/.specweave/mods"],
      );
      // Naming the same folders again starts nothing new.
      yield* watcher.sync([folder("borealis"), folder("atlas")]);
      // The project was archived or deleted.
      yield* watcher.sync([folder("borealis")]);
      assert.equal(yield* next, "end /atlas/.specweave/mods");
      yield* watcher.sync([]);
      assert.equal(yield* next, "end /borealis/.specweave/mods");
      assert.equal(yield* Queue.size(log), 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
