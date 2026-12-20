import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readWorktreeOrigin,
  removeWorktreeOrigin,
  worktreeOriginPath,
  writeWorktreeOrigin,
} from "./worktreeOrigin.ts";

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "worktree-origin-" }),
  );
  return { fs, path, root };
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
