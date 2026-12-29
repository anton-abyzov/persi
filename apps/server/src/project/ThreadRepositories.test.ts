import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  THREAD_REPOSITORIES_MAX,
  type StorageStatus,
  type VcsStatusLocalResult,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { readWorktreeSet, writeWorktreeSet } from "../worktreeSet.ts";
import { addRepositoryToThread, readThreadRepositories } from "./ThreadRepositories.ts";

const clean: VcsStatusLocalResult = {
  isRepo: true,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: "thread/set",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};

// Creating a worktree is not mocked, so an add that is not refused fails the test.
const layer = Layer.merge(
  NodeServices.layer,
  Layer.mock(GitWorkflowService.GitWorkflowService)({
    isRepository: () => Effect.succeed(true),
    localStatus: ({ cwd }) =>
      Effect.succeed(
        cwd.endsWith("api")
          ? { ...clean, branchChanges: { baseRef: "main", insertions: 2, deletions: 0 } }
          : clean,
      ),
  }),
);

const storage = (level: StorageStatus["level"]): StorageStatus => ({
  level,
  freeBytes: 1_000_000_000,
  totalBytes: 500_000_000_000,
  checkedAt: "2026-12-29T00:00:00.000Z",
});

/** A project with one clone, and a thread folder that already holds `held` other repositories. */
const fixture = Effect.fn(function* (held: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "thread-repositories-" });
  const projectRoot = path.join(base, "project");
  yield* fs.makeDirectory(path.join(projectRoot, "repositories", "acme", "api", ".git"), {
    recursive: true,
  });
  const worktreePath = path.join(base, "worktrees", "thread");
  yield* writeWorktreeSet(
    worktreePath,
    Array.from({ length: held }, (_, index) => ({
      repository: path.join(base, "other", `repo-${index}`),
      relativePath: `repo-${index}`,
    })),
  );
  const add = (status: StorageStatus) =>
    addRepositoryToThread({
      threadId: "thread",
      worktreePath,
      branch: "thread/set",
      usesWorktrees: true,
      projectRoot,
      checkouts: [],
      repository: "repositories/acme/api",
      startFromOrigin: false,
      submodules: null,
      storage: status,
      addedBy: "agent",
    });
  return { worktreePath, add };
});

describe("addRepositoryToThread", () => {
  it.effect("adds nothing while the disk is under the low-space limit", () =>
    Effect.gen(function* () {
      const { worktreePath, add } = yield* fixture(0);
      for (const level of ["low", "critical"] as const)
        expect(yield* add(storage(level)).pipe(Effect.flip)).toEqual({
          code: "invalid_request",
          message: expect.stringContaining("Only 1.0 GB is free"),
        });
      expect((yield* readWorktreeSet(worktreePath))?.members).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses one repository past the most a thread can hold", () =>
    Effect.gen(function* () {
      const { worktreePath, add } = yield* fixture(THREAD_REPOSITORIES_MAX);
      expect(yield* add(storage("ok")).pipe(Effect.flip)).toEqual({
        code: "invalid_request",
        message: expect.stringContaining(`the most a thread can hold (${THREAD_REPOSITORIES_MAX})`),
      });
      expect((yield* readWorktreeSet(worktreePath))?.members).toHaveLength(THREAD_REPOSITORIES_MAX);
    }).pipe(Effect.provide(layer)),
  );
});

it.effect("reads a thread's repositories with committed work counted as changed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "thread-repositories-" });
    const folder = path.join(base, "thread");
    // A plain worktree has no manifest, so it has no list.
    expect(yield* readThreadRepositories(folder)).toBeNull();
    yield* writeWorktreeSet(folder, [
      {
        repository: path.join(base, "project", "api"),
        relativePath: path.join("repositories", "api"),
        addedBy: "agent",
      },
      { repository: path.join(base, "web"), relativePath: "web" },
    ]);
    yield* fs.makeDirectory(path.join(folder, "web", "node_modules"), { recursive: true });
    expect(yield* readThreadRepositories(folder)).toMatchObject([
      {
        relativePath: "repositories/api",
        path: path.join(folder, "repositories", "api"),
        addedBy: "agent",
        dependencies: "not_installed",
        changed: true,
      },
      { relativePath: "web", addedBy: null, dependencies: "installed", changed: false },
    ]);
  }).pipe(Effect.provide(layer)),
);
