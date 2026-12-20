import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  comparableFolder,
  readWorktreeOrigin,
  removeWorktreeOrigin,
  worktreeOriginPath,
  writeWorktreeOrigin,
} from "./worktreeOrigin.ts";
import { keepWorktreeOwnerRecord } from "./worktreeOriginRecord.ts";

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "worktree-origin-" }),
  );
  return { fs, path, root };
});

/** The real file system, except that no file can be renamed into place. */
const withoutRename = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        rename: () => Effect.fail(new Error("EACCES: permission denied") as never),
      }),
    );
  });

describe("worktreeOrigin", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("sits next to the folder, dot-prefixed, and outlives it", () =>
      Effect.gen(function* () {
        const { fs, path, root } = yield* scratch;
        const folder = path.join(root, "worktrees", "repo", "feature-x");
        expect(worktreeOriginPath(folder, path)).toBe(
          path.join(root, "worktrees", "repo", ".feature-x.worktree-origin.json"),
        );
        // The parent is made; the folder itself is not.
        expect(
          yield* writeWorktreeOrigin(folder, {
            repository: "/repos/repo",
            branch: "feature/x",
            baseRef: "main",
          }),
        ).toBe("written");
        expect(yield* fs.exists(folder)).toBe(false);
        const record = yield* readWorktreeOrigin(folder);
        expect(record).toMatchObject({
          version: 1,
          repository: "/repos/repo",
          branch: "feature/x",
          baseRef: "main",
        });
        expect(Number.isNaN(Date.parse(record?.createdAt ?? ""))).toBe(false);
        // No temporary file is left beside it.
        expect(yield* fs.readDirectory(path.dirname(folder))).toEqual([
          ".feature-x.worktree-origin.json",
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads a missing or broken record as none", () =>
      Effect.gen(function* () {
        const { fs, path, root } = yield* scratch;
        const folder = path.join(root, "feature-y");
        expect(yield* readWorktreeOrigin(folder)).toBeNull();
        yield* fs.writeFileString(worktreeOriginPath(folder, path), "{not json");
        expect(yield* readWorktreeOrigin(folder)).toBeNull();
        yield* fs.writeFileString(
          worktreeOriginPath(folder, path),
          JSON.stringify({ version: 2, repository: "/r", branch: "b", createdAt: "x" }),
        );
        expect(yield* readWorktreeOrigin(folder)).toBeNull();
      }).pipe(Effect.scoped),
    );

    it.effect("never replaces a record naming another repository; the same one refreshes", () =>
      Effect.gen(function* () {
        const { path, root } = yield* scratch;
        const folder = path.join(root, "feature-z");
        yield* writeWorktreeOrigin(folder, { repository: "/repos/one", branch: "tmp/1" });
        const first = yield* readWorktreeOrigin(folder);

        expect(
          yield* writeWorktreeOrigin(folder, { repository: "/repos/two", branch: "tmp/1" }),
        ).toBe("refused");
        expect((yield* readWorktreeOrigin(folder))?.repository).toBe("/repos/one");

        expect(
          yield* writeWorktreeOrigin(folder, { repository: "/repos/one/", branch: "feature/z" }),
        ).toBe("written");
        const refreshed = yield* readWorktreeOrigin(folder);
        expect(refreshed?.repository).toBe("/repos/one");
        expect(refreshed?.branch).toBe("feature/z");
        expect(refreshed?.createdAt).toBe(first?.createdAt);
      }).pipe(Effect.scoped),
    );

    it.effect("replaces a record naming another repository only when asked to", () =>
      Effect.gen(function* () {
        const { path, root } = yield* scratch;
        const folder = path.join(root, "feature-v");
        yield* writeWorktreeOrigin(folder, { repository: "/repos/one", branch: "tmp/1" });
        expect(
          yield* writeWorktreeOrigin(
            folder,
            { repository: "/repos/two", branch: "tmp/1", baseRef: "main" },
            { replace: true },
          ),
        ).toBe("replaced");
        expect(yield* readWorktreeOrigin(folder)).toMatchObject({
          repository: "/repos/two",
          branch: "tmp/1",
          baseRef: "main",
        });
        // The same repository is an ordinary refresh.
        expect(
          yield* writeWorktreeOrigin(
            folder,
            { repository: "/repos/two", branch: "tmp/2" },
            { replace: true },
          ),
        ).toBe("written");
        // A refresh that names no base keeps the recorded one.
        expect(yield* readWorktreeOrigin(folder)).toMatchObject({
          branch: "tmp/2",
          baseRef: "main",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("concurrent writers each use their own temporary file", () =>
      Effect.gen(function* () {
        const { fs, path, root } = yield* scratch;
        const folder = path.join(root, "feature-c");
        const outcomes = yield* Effect.all(
          Array.from({ length: 8 }, (_, index) =>
            writeWorktreeOrigin(folder, { repository: "/repos/c", branch: `b${index}` }),
          ),
          { concurrency: "unbounded" },
        );
        expect(outcomes.every((outcome) => outcome === "written")).toBe(true);
        expect((yield* readWorktreeOrigin(folder))?.repository).toBe("/repos/c");
        expect(yield* fs.readDirectory(root)).toEqual([".feature-c.worktree-origin.json"]);
      }).pipe(Effect.scoped),
    );

    it.effect("a write that can't be renamed into place leaves no temporary file", () =>
      Effect.gen(function* () {
        const { fs, path, root } = yield* scratch;
        const folder = path.join(root, "feature-t");
        const exit = yield* withoutRename(
          writeWorktreeOrigin(folder, { repository: "/repos/t", branch: "t" }),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* fs.readDirectory(root)).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a folder only when a record names the repository Git registered", () =>
      Effect.gen(function* () {
        const { path, root } = yield* scratch;
        const stale = path.join(root, "stale");
        yield* writeWorktreeOrigin(stale, { repository: "/repos/old", branch: "s" });
        // The stale record can be read but not replaced: removing would trust it.
        expect(
          yield* withoutRename(
            keepWorktreeOwnerRecord(stale, { repository: "/repos/new", branch: "s" }),
          ),
        ).toBe(false);
        expect((yield* readWorktreeOrigin(stale))?.repository).toBe("/repos/old");
        const same = path.join(root, "same");
        yield* writeWorktreeOrigin(same, { repository: "/repos/new", branch: "s" });
        expect(
          yield* withoutRename(
            keepWorktreeOwnerRecord(same, { repository: "/repos/new/", branch: "s" }),
          ),
        ).toBe(true);
        expect(
          yield* withoutRename(
            keepWorktreeOwnerRecord(path.join(root, "none"), {
              repository: "/repos/new",
              branch: "s",
            }),
          ),
        ).toBe(false);
        // Writable: the stale record is replaced by Git's answer.
        expect(
          yield* keepWorktreeOwnerRecord(stale, { repository: "/repos/new", branch: "s" }),
        ).toBe(true);
        expect((yield* readWorktreeOrigin(stale))?.repository).toBe("/repos/new");
      }).pipe(Effect.scoped),
    );

    it.effect("replaces a broken record, and removes the record", () =>
      Effect.gen(function* () {
        const { fs, path, root } = yield* scratch;
        const folder = path.join(root, "feature-w");
        yield* fs.writeFileString(worktreeOriginPath(folder, path), "broken");
        expect(yield* writeWorktreeOrigin(folder, { repository: "/repos/w", branch: "w" })).toBe(
          "written",
        );
        expect((yield* readWorktreeOrigin(folder))?.repository).toBe("/repos/w");
        yield* removeWorktreeOrigin(folder);
        expect(yield* fs.exists(worktreeOriginPath(folder, path))).toBe(false);
        // Removing what is not there is fine.
        yield* removeWorktreeOrigin(folder);
      }).pipe(Effect.scoped),
    );
  });
});

describe("comparableFolder", () => {
  it("folds case on Windows only", () => {
    expect(comparableFolder("C:\\Users\\a\\Repo", "win32")).toBe(
      comparableFolder("c:\\users\\A\\repo", "win32"),
    );
    expect(comparableFolder("/Users/a/Repo", "darwin")).toBe("/Users/a/Repo");
    expect(comparableFolder("/home/a/Repo", "linux")).not.toBe(
      comparableFolder("/home/a/repo", "linux"),
    );
  });
});
