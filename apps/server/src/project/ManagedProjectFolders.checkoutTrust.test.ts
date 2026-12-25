import { assert, it } from "@effect/vitest";
import { projectTrustsCheckoutSettings } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";
import { TEST_IDENTITY, withGitEnv, withScratch } from "./ManagedProjectFolders.test-fixtures.ts";

// Binding an existing folder runs no Git.
const noGitDriver = Layer.mock(GitVcsDriver.GitVcsDriver)({
  readConfigValue: () => Effect.die("An existing folder must not read Git config"),
  execute: () => Effect.die("An existing folder must not run Git"),
});

it.effect("saves an existing folder untrusted when the caller judges it a clone", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const trustOf = (projectId: Parameters<typeof projects.getById>[0]) =>
          projects
            .getById(projectId)
            .pipe(
              Effect.map((found) =>
                projectTrustsCheckoutSettings(Option.getOrThrow(found).workspaceSettings),
              ),
            );
        const clone = path.join(baseDir, "clone");
        const own = path.join(baseDir, "own");
        for (const repo of [clone, own])
          yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
        const asked: string[] = [];
        const untrustedIfBound = (folder: string) =>
          Effect.sync(() => {
            asked.push(folder);
            return folder === clone;
          });
        const undecided = (id: Parameters<typeof projects.getById>[0]) =>
          projects
            .getById(id)
            .pipe(
              Effect.map(
                (found) => Option.getOrThrow(found).workspaceSettings?.checkoutTrustUndecided,
              ),
            );
        const cloned = yield* folders.createNamedProject({
          name: "Clone",
          parentPath: clone,
          untrustedIfBound,
        });
        assert.isTrue(cloned.existing);
        assert.isFalse(yield* trustOf(cloned.projectId));
        assert.isUndefined(yield* undecided(cloned.projectId));
        const kept = yield* folders.createNamedProject({
          name: "Own",
          parentPath: own,
          untrustedIfBound,
        });
        assert.isTrue(yield* trustOf(kept.projectId));
        // Nobody chose: it turns untrusted if it becomes a clone later.
        assert.isTrue(yield* undecided(kept.projectId));
        assert.deepEqual(asked, [clone, own]);
        // A project the folder already has keeps the trust it was given.
        const again = yield* folders.createNamedProject({
          name: "Own",
          parentPath: own,
          untrustedIfBound: () => Effect.succeed(true),
        });
        assert.equal(again.projectId, kept.projectId);
        assert.isTrue(yield* trustOf(kept.projectId));
      }),
    { git: noGitDriver },
  ),
);

it.effect("leaves a folder the create makes trusted: nothing in it came from a clone", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const made = yield* folders.createNamedProject({
          name: "Fresh",
          parentPath: baseDir,
          untrustedIfBound: () => Effect.succeed(true),
        });
        assert.notEqual(made.existing, true);
        const project = Option.getOrThrow(yield* projects.getById(made.projectId));
        assert.isTrue(projectTrustsCheckoutSettings(project.workspaceSettings));
        // An agent's new folder is undecided; the person's own is not marked.
        assert.isTrue(project.workspaceSettings?.checkoutTrustUndecided);
        const own = yield* folders.createNamedProject({ name: "Mine", parentPath: baseDir });
        const mine = Option.getOrThrow(yield* projects.getById(own.projectId));
        assert.isUndefined(mine.workspaceSettings?.checkoutTrustUndecided);
      }),
    ),
  ),
);
