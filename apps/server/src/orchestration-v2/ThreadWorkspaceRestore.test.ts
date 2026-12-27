import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  GitCommandError,
  ThreadId,
  type VcsCreateWorktreeInput,
} from "@specweave-studio/contracts";
import * as NodeSqliteClient from "@specweave-studio/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { readWorktreeOrigin, writeWorktreeOrigin } from "../worktreeOrigin.ts";
import { writeWorktreeSet } from "../worktreeSet.ts";
import * as ThreadWorkspaceRestore from "./ThreadWorkspaceRestore.ts";

const threadId = ThreadId.make("thread-workspace-restore");

const driverLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-restore-test-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

/**
 * The real workflow service with its VCS routing, so a folder that holds no
 * repository fails the way it does in production; the rest is not under test.
 */
const gitWorkflowLayer = GitWorkflowService.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-restore-test-" })),
      Layer.provide(VcsProcess.layer),
    ),
  ),
  Layer.provide(
    Layer.effect(
      GitManager.GitManager,
      Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
        GitManager.GitManager.of({
          createWorktree: (input: VcsCreateWorktreeInput) => git.createWorktree(input),
          // Only the checked-out branch is read.
          localStatus: (input: { readonly cwd: string }) =>
            git
              .statusDetailsLocal(input.cwd)
              .pipe(Effect.map((details) => ({ refName: details.branch }))),
        } as unknown as GitManager.GitManager["Service"]),
      ),
    ),
  ),
  Layer.provide(Layer.mock(TerminalManager.TerminalManager)({})),
);

const testLayer = Layer.provideMerge(gitWorkflowLayer, driverLayer);

/**
 * root/repos/{specweave,studio} are separate repositories; studio has the
 * branch `fix/design` and a worktree at root/worktrees/studio/other.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "studio-restore-" }));
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd, args });
  const makeRepo = Effect.fn(function* (name: string) {
    const repo = path.join(root, "repos", name);
    yield* fs.makeDirectory(repo, { recursive: true });
    yield* run(repo, ["init", "-b", "main"]);
    yield* run(repo, ["config", "user.name", "Restore test"]);
    yield* run(repo, ["config", "user.email", "test@example.invalid"]);
    yield* fs.writeFileString(path.join(repo, "file.txt"), `${name}\n`);
    yield* run(repo, ["add", "."]);
    yield* run(repo, ["commit", "-m", "fixture"]);
    return repo;
  });
  const specweave = yield* makeRepo("specweave");
  const studio = yield* makeRepo("studio");
  yield* run(studio, ["branch", "fix/design"]);
  yield* run(studio, ["branch", "other"]);
  const worktrees = path.join(root, "worktrees", "studio");
  yield* fs.makeDirectory(worktrees, { recursive: true });
  yield* run(studio, ["worktree", "add", path.join(worktrees, "other"), "other"]);
  return { fs, path, run, root, specweave, studio, worktrees };
});

describe("worktreeRepositoryCandidates", () => {
  it.layer(testLayer)((it) => {
    it.effect("puts the repository of the folders next to it before the project", () =>
      Effect.gen(function* () {
        const { path, specweave, studio, worktrees } = yield* fixture;
        const candidates = yield* ThreadWorkspaceRestore.worktreeRepositoryCandidates({
          worktreePath: path.join(worktrees, "fix-design"),
          workspaceRoot: specweave,
          formerRoots: [],
          ownerRepository: null,
        });
        // repos/studio is also the project's sibling named like the parent folder: listed once.
        expect(candidates).toEqual([
          { repository: studio, source: "sibling-checkouts", authoritative: true },
          { repository: specweave, source: "project", authoritative: true },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("ranks the project first in a folder shared by several repositories", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave, studio } = yield* fixture;
        const shared = path.join(root, "worktrees");
        yield* run(studio, ["branch", "second"]);
        yield* run(studio, ["worktree", "add", path.join(shared, "studio-second"), "second"]);
        yield* run(specweave, ["branch", "third"]);
        yield* run(specweave, ["worktree", "add", path.join(shared, "specweave-third"), "third"]);
        const project = path.join(root, "repos", "project");
        yield* fs.makeDirectory(project);
        const candidates = yield* ThreadWorkspaceRestore.worktreeRepositoryCandidates({
          worktreePath: path.join(shared, "missing"),
          workspaceRoot: project,
          formerRoots: [],
          ownerRepository: null,
        });
        expect(candidates[0]).toEqual({
          repository: project,
          source: "project",
          authoritative: true,
        });
        // Several repositories share the folder, so none of them owns it.
        expect(
          candidates
            .slice(1)
            .map((candidate) => candidate.repository)
            .toSorted(),
        ).toEqual([specweave, studio].toSorted());
        expect(candidates.slice(1).every((candidate) => !candidate.authoritative)).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect("leaves out a repository that was moved or deleted", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave, studio } = yield* fixture;
        const moved = path.join(root, "worktrees", "moved");
        const gone = path.join(root, "repos", "gone");
        yield* fs.makeDirectory(gone);
        yield* run(gone, ["init", "-b", "main"]);
        yield* fs.makeDirectory(moved);
        // A checkout whose repository is no longer there still points at it.
        yield* fs.makeDirectory(path.join(moved, "old"));
        yield* fs.writeFileString(
          path.join(moved, "old", ".git"),
          `gitdir: ${path.join(gone, ".git", "worktrees", "old")}\n`,
        );
        yield* fs.remove(gone, { recursive: true });
        const candidates = yield* ThreadWorkspaceRestore.worktreeRepositoryCandidates({
          worktreePath: path.join(moved, "fix-design"),
          workspaceRoot: specweave,
          formerRoots: [],
          ownerRepository: null,
        });
        expect(candidates.map((candidate) => candidate.repository)).toEqual([specweave]);
        expect(candidates.map((candidate) => candidate.repository)).not.toContain(studio);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "puts the owner record first and matching former project folders after the project",
      () =>
        Effect.gen(function* () {
          const { fs, path, root, specweave, studio } = yield* fixture;
          const current = path.join(root, "x", "umb");
          const decoy = path.join(root, "x", "specweave");
          const formerMatch = path.join(root, "old", "specweave");
          const formerOther = path.join(root, "old", "umb");
          for (const folder of [current, decoy, formerMatch, formerOther])
            yield* fs.makeDirectory(folder, { recursive: true });
          const parent = path.join(root, "wt", "specweave");
          yield* fs.makeDirectory(parent, { recursive: true });
          const candidates = yield* ThreadWorkspaceRestore.worktreeRepositoryCandidates({
            worktreePath: path.join(parent, "specweave-studio-acc47006"),
            workspaceRoot: current,
            // Newest first: a folder with another name, a gone one, then the match.
            formerRoots: [formerOther, path.join(root, "gone", "specweave"), formerMatch, current],
            ownerRepository: studio,
          });
          expect(candidates).toEqual([
            { repository: studio, source: "owner-record", authoritative: true },
            { repository: current, source: "project", authoritative: true },
            { repository: formerMatch, source: "former-project", authoritative: true },
            { repository: decoy, source: "named-sibling", authoritative: false },
          ]);
          // A recorded repository that is gone is left out.
          const withoutRecord = yield* ThreadWorkspaceRestore.worktreeRepositoryCandidates({
            worktreePath: path.join(parent, "specweave-studio-acc47006"),
            workspaceRoot: current,
            formerRoots: [],
            ownerRepository: path.join(root, "gone", "repo"),
          });
          expect(withoutRecord.map((candidate) => candidate.source)).toEqual([
            "project",
            "named-sibling",
          ]);
          expect(specweave).not.toBe(decoy);
        }).pipe(Effect.scoped),
    );
  });
});

describe("restoreMissingWorktree", () => {
  it.layer(testLayer)((it) => {
    it.effect("recreates every member of a deleted worktree set from its own repository", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave, studio } = yield* fixture;
        const folder = path.join(root, "worktrees", "specweave", "feature-set");
        yield* run(specweave, ["branch", "feature/set"]);
        yield* run(studio, ["branch", "feature/set"]);
        yield* run(specweave, ["worktree", "add", folder, "feature/set"]);
        yield* run(studio, ["worktree", "add", path.join(folder, "studio"), "feature/set"]);
        yield* writeWorktreeSet(folder, [
          { repository: specweave, relativePath: "" },
          { repository: studio, relativePath: "studio", id: "studio" },
        ]);
        yield* fs.remove(folder, { recursive: true });
        const outcome = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath: folder,
          branch: "feature/set",
          workspaceRoot: specweave,
          formerRoots: [],
        });
        expect(outcome).toEqual({ _tag: "Restored", repository: specweave });
        for (const [checkout, name] of [
          [folder, "specweave"],
          [path.join(folder, "studio"), "studio"],
        ] as const) {
          expect(yield* fs.readFileString(path.join(checkout, "file.txt"))).toBe(`${name}\n`);
          const head = yield* run(checkout, ["symbolic-ref", "--short", "HEAD"]);
          expect(head.stdout.trim()).toBe("feature/set");
        }
      }).pipe(Effect.scoped),
    );

    it.effect("recreates a sibling repository's deleted folder at its exact path", () =>
      Effect.gen(function* () {
        const { fs, path, run, specweave, studio, worktrees } = yield* fixture;
        const worktreePath = path.join(worktrees, "fix-design");
        yield* run(studio, ["worktree", "add", worktreePath, "fix/design"]);
        // Removed outside the app: git still lists it until a prune.
        yield* fs.remove(worktreePath, { recursive: true });

        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "fix/design",
          workspaceRoot: specweave,
          formerRoots: [],
        });

        expect(restored).toEqual({ _tag: "Restored", repository: studio });
        const head = yield* run(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
        expect(head.stdout.trim()).toBe("fix/design");
      }).pipe(Effect.scoped),
    );

    it.effect("moves past a repository without the branch to the next one", () =>
      Effect.gen(function* () {
        const { fs, path, root, specweave, studio } = yield* fixture;
        // No checkouts next to it: the project, then its sibling named "studio".
        const parent = path.join(root, "elsewhere", "studio");
        yield* fs.makeDirectory(parent, { recursive: true });
        const worktreePath = path.join(parent, "fix-design");

        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "fix/design",
          workspaceRoot: specweave,
          formerRoots: [],
        });

        expect(restored).toEqual({ _tag: "Restored", repository: studio });
        expect(yield* fs.exists(path.join(worktreePath, "file.txt"))).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect("moves past a project folder that holds no repository", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave, studio } = yield* fixture;
        const shared = path.join(root, "worktrees");
        yield* run(studio, ["branch", "second"]);
        yield* run(studio, ["worktree", "add", path.join(shared, "studio-second"), "second"]);
        yield* run(specweave, ["branch", "third"]);
        yield* run(specweave, ["worktree", "add", path.join(shared, "specweave-third"), "third"]);
        // A plain folder ranks first in a folder shared by several repositories.
        const project = path.join(root, "repos", "project");
        yield* fs.makeDirectory(project);
        const worktreePath = path.join(shared, "fix-design");

        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "fix/design",
          workspaceRoot: project,
          formerRoots: [],
        });

        expect(restored).toEqual({ _tag: "Restored", repository: studio });
      }).pipe(Effect.scoped),
    );

    it.effect("stops at a refusal other than a missing branch", () =>
      Effect.gen(function* () {
        const { fs, path, specweave, studio, worktrees } = yield* fixture;
        // `other` is already checked out next to it, so git refuses a second checkout.
        const worktreePath = path.join(worktrees, "fix-other");

        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "other",
          workspaceRoot: specweave,
          formerRoots: [],
        });

        expect(restored._tag).toBe("Failed");
        expect(restored._tag === "Failed" ? restored.repository : undefined).toBe(studio);
        expect(yield* fs.exists(worktreePath)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("reports a branch no candidate has, and whose folder it is", () =>
      Effect.gen(function* () {
        const { fs, path, specweave, studio, worktrees } = yield* fixture;
        const worktreePath = path.join(worktrees, "gone-branch");

        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "gone/branch",
          workspaceRoot: specweave,
          formerRoots: [],
        });

        // repos/studio owns every checkout next to it and is named like the parent folder.
        expect(restored).toEqual({
          _tag: "BranchMissing",
          checkedRepositories: [studio, specweave],
          ownedFolder: true,
          ownerRepository: studio,
          ownerRecord: null,
          formerRoots: [],
        });
        expect(yield* fs.exists(worktreePath)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "names the project the owner over another project's checkouts next to the folder",
      () =>
        Effect.gen(function* () {
          const { fs, path, run, root, studio, worktrees } = yield* fixture;
          // Another project's repository with the same folder name.
          const project = path.join(root, "team-b", "studio");
          yield* fs.makeDirectory(project, { recursive: true });
          yield* run(project, ["init", "-b", "main"]);
          yield* run(project, ["config", "user.name", "Restore test"]);
          yield* run(project, ["config", "user.email", "test@example.invalid"]);
          yield* run(project, ["commit", "--allow-empty", "-m", "fixture"]);

          const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath: path.join(worktrees, "gone-branch"),
            branch: "gone/branch",
            workspaceRoot: project,
            formerRoots: [],
          });

          expect(restored).toMatchObject({
            _tag: "BranchMissing",
            checkedRepositories: [studio, project],
            ownedFolder: true,
            ownerRepository: project,
          });
        }).pipe(Effect.scoped),
    );

    /**
     * root/old/specweave was the project folder and owns the branch; the
     * project now sits at root/x/umb, next to another clone root/x/specweave.
     */
    const movedProject = Effect.gen(function* () {
      const { fs, path, run, root } = yield* fixture;
      const makeRepo = Effect.fn(function* (folder: string) {
        yield* fs.makeDirectory(folder, { recursive: true });
        yield* run(folder, ["init", "-b", "main"]);
        yield* run(folder, ["config", "user.name", "Restore test"]);
        yield* run(folder, ["config", "user.email", "test@example.invalid"]);
        yield* fs.writeFileString(path.join(folder, "file.txt"), `${path.basename(folder)}\n`);
        yield* run(folder, ["add", "."]);
        yield* run(folder, ["commit", "-m", "fixture"]);
        return folder;
      });
      const former = yield* makeRepo(path.join(root, "old", "specweave"));
      const current = yield* makeRepo(path.join(root, "x", "umb"));
      const decoy = yield* makeRepo(path.join(root, "x", "specweave"));
      yield* run(former, ["branch", "specweave-studio/acc47006"]);
      const parent = path.join(root, "wt", "specweave");
      yield* fs.makeDirectory(parent, { recursive: true });
      const worktreePath = path.join(parent, "specweave-studio-acc47006");
      return { fs, path, run, root, former, current, decoy, worktreePath };
    });

    it.effect("restores from the project's former folder after the project moved", () =>
      Effect.gen(function* () {
        const { fs, path, run, former, current, worktreePath } = yield* movedProject;
        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "specweave-studio/acc47006",
          workspaceRoot: current,
          formerRoots: [former],
        });
        expect(restored).toEqual({ _tag: "Restored", repository: former });
        const head = yield* run(worktreePath, ["symbolic-ref", "--short", "HEAD"]);
        expect(head.stdout.trim()).toBe("specweave-studio/acc47006");
        expect(yield* fs.readFileString(path.join(worktreePath, "file.txt"))).toBe("specweave\n");
        // The repository is recorded, so the next restore goes straight there.
        expect((yield* readWorktreeOrigin(worktreePath))?.repository).toBe(former);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "a name-matched folder next to the project alone does not make the folder owned",
      () =>
        Effect.gen(function* () {
          const { fs, current, decoy, worktreePath } = yield* movedProject;
          const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch: "specweave-studio/acc47006",
            workspaceRoot: current,
            formerRoots: [],
          });
          expect(restored).toEqual({
            _tag: "BranchMissing",
            checkedRepositories: [current, decoy],
            ownedFolder: false,
            ownerRepository: null,
            ownerRecord: null,
            formerRoots: [],
          });
          expect(yield* fs.exists(worktreePath)).toBe(false);
        }).pipe(Effect.scoped),
    );

    it.effect("reads the owner record before searching", () =>
      Effect.gen(function* () {
        const { run, specweave, studio, worktrees, path } = yield* fixture;
        // Both repositories have the branch; studio owns the checkouts next to it.
        yield* run(specweave, ["branch", "fix/design"]);
        const worktreePath = path.join(worktrees, "fix-design");
        yield* writeWorktreeOrigin(worktreePath, { repository: specweave, branch: "fix/design" });
        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "fix/design",
          workspaceRoot: studio,
          formerRoots: [],
        });
        expect(restored).toEqual({ _tag: "Restored", repository: specweave });
        const inSpecweave = yield* run(specweave, ["worktree", "list", "--porcelain"]);
        const inStudio = yield* run(studio, ["worktree", "list", "--porcelain"]);
        expect(inSpecweave.stdout).toContain(worktreePath);
        expect(inStudio.stdout).not.toContain(worktreePath);
      }).pipe(Effect.scoped),
    );

    it.effect("stops at an owner record that names a folder holding no repository", () =>
      Effect.gen(function* () {
        const { fs, run, root, studio, worktrees, path } = yield* fixture;
        // An empty mount point looks like this while its drive is away.
        const plain = path.join(root, "plain");
        yield* fs.makeDirectory(plain, { recursive: true });
        const worktreePath = path.join(worktrees, "fix-design");
        yield* writeWorktreeOrigin(worktreePath, { repository: plain, branch: "fix/design" });
        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath,
          branch: "fix/design",
          workspaceRoot: studio,
          formerRoots: [],
        });
        expect(restored).toEqual({ _tag: "OwnerUnreachable", repository: plain });
        expect((yield* run(studio, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
          worktreePath,
        );
        expect(yield* readWorktreeOrigin(worktreePath)).toMatchObject({ repository: plain });
      }).pipe(Effect.scoped),
    );

    it.effect(
      "an owner record whose repository lacks the branch decides without trying other clones",
      () =>
        Effect.gen(function* () {
          const { fs, run, specweave, studio, worktrees, path } = yield* fixture;
          // studio has fix/design and owns the checkouts next to the folder.
          const worktreePath = path.join(worktrees, "fix-design");
          yield* writeWorktreeOrigin(worktreePath, { repository: specweave, branch: "fix/design" });
          const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch: "fix/design",
            workspaceRoot: studio,
            formerRoots: [],
          });
          expect(restored).toEqual({
            _tag: "BranchMissing",
            checkedRepositories: [specweave],
            ownedFolder: true,
            ownerRepository: specweave,
            ownerRecord: specweave,
            formerRoots: [],
          });
          expect(yield* fs.exists(worktreePath)).toBe(false);
          const inStudio = yield* run(studio, ["worktree", "list", "--porcelain"]);
          expect(inStudio.stdout).not.toContain(worktreePath);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "an owner record whose repository can't be reached stops without trying other clones",
      () =>
        Effect.gen(function* () {
          const { fs, run, root, studio, worktrees, path } = yield* fixture;
          // studio has fix/design, owns the checkouts next to it and is the project.
          const unmounted = path.join(root, "volumes", "drive", "studio");
          const worktreePath = path.join(worktrees, "fix-design");
          yield* writeWorktreeOrigin(worktreePath, { repository: unmounted, branch: "fix/design" });
          const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch: "fix/design",
            workspaceRoot: studio,
            formerRoots: [],
          });
          expect(restored).toEqual({ _tag: "OwnerUnreachable", repository: unmounted });
          expect(yield* fs.exists(worktreePath)).toBe(false);
          expect((yield* run(studio, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
            worktreePath,
          );
          // The record still names the repository the folder came from.
          expect(yield* readWorktreeOrigin(worktreePath)).toMatchObject({ repository: unmounted });
        }).pipe(Effect.scoped),
    );

    it.effect(
      "an owner record skips sibling scanning and stops as OwnerUnreachable if it vanishes",
      () =>
        Effect.gen(function* () {
          const { fs, run, root, studio, worktrees, path } = yield* fixture;
          // studio has fix/design, owns the checkouts next to it and is the project.
          const vanishing = path.join(root, "volumes", "drive", "vanishing");
          const worktreePath = path.join(worktrees, "fix-design");
          yield* writeWorktreeOrigin(worktreePath, { repository: vanishing, branch: "fix/design" });
          let ownerExistsCalls = 0;
          let readDirectoryCalls = 0;
          const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch: "fix/design",
            workspaceRoot: studio,
            formerRoots: [],
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              exists: (target) =>
                target === vanishing
                  ? Effect.sync(() => {
                      ownerExistsCalls += 1;
                      return ownerExistsCalls === 1;
                    })
                  : fs.exists(target),
              readDirectory: (...args) =>
                Effect.suspend(() => {
                  readDirectoryCalls += 1;
                  return fs.readDirectory(...args);
                }),
            }),
          );
          expect(restored).toEqual({ _tag: "OwnerUnreachable", repository: vanishing });
          expect(ownerExistsCalls).toBe(1);
          expect(readDirectoryCalls).toBe(0);
          expect(yield* fs.exists(worktreePath)).toBe(false);
          expect((yield* run(studio, ["worktree", "list", "--porcelain"])).stdout).not.toContain(
            worktreePath,
          );
          expect(yield* readWorktreeOrigin(worktreePath)).toMatchObject({ repository: vanishing });
        }).pipe(Effect.scoped),
    );

    it.effect("a folder several repositories share is never owned by their answer", () =>
      Effect.gen(function* () {
        const { run, root, specweave, studio, path } = yield* fixture;
        // <wt>/studio holds checkouts of both repositories; one is named like it.
        const shared = path.join(root, "wt", "studio");
        yield* run(studio, ["branch", "second"]);
        yield* run(studio, ["worktree", "add", path.join(shared, "second"), "second"]);
        yield* run(specweave, ["branch", "third"]);
        yield* run(specweave, ["worktree", "add", path.join(shared, "third"), "third"]);
        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath: path.join(shared, "gone-branch"),
          branch: "gone/branch",
          workspaceRoot: specweave,
          formerRoots: [],
        });
        expect(restored).toMatchObject({
          _tag: "BranchMissing",
          ownedFolder: false,
          ownerRepository: null,
        });
        expect(restored._tag === "BranchMissing" ? restored.checkedRepositories : []).toContain(
          studio,
        );
      }).pipe(Effect.scoped),
    );

    it.effect("a matching former project folder that lacks the branch owns the folder", () =>
      Effect.gen(function* () {
        const { former, current, worktreePath } = yield* movedProject;
        const restored = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
          threadId,
          worktreePath: worktreePath.replace("acc47006", "0ff1ce00"),
          branch: "specweave-studio/0ff1ce00",
          workspaceRoot: current,
          formerRoots: [former],
        });
        expect(restored).toMatchObject({
          _tag: "BranchMissing",
          ownedFolder: true,
          ownerRepository: former,
          formerRoots: [former],
        });
      }).pipe(Effect.scoped),
    );
  });
});

describe("recreateOnFreshBranch", () => {
  it.layer(testLayer)((it) => {
    it.effect("makes the folder on a new branch from the default branch and records it", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave } = yield* fixture;
        const parent = path.join(root, "wt", "specweave");
        // No origin: the checked-out branch is the base.
        const plain = path.join(parent, "specweave-studio-aaa");
        const fromMain = yield* ThreadWorkspaceRestore.recreateOnFreshBranch({
          threadId,
          worktreePath: plain,
          branch: "specweave-studio/aaa",
          repository: specweave,
        });
        expect(fromMain).toEqual({ _tag: "Restored", repository: specweave, baseRef: "main" });
        expect((yield* run(plain, ["symbolic-ref", "--short", "HEAD"])).stdout.trim()).toBe(
          "specweave-studio/aaa",
        );
        expect(yield* readWorktreeOrigin(plain)).toMatchObject({
          repository: specweave,
          branch: "specweave-studio/aaa",
          baseRef: "main",
        });

        // origin's default branch wins over the checked-out one.
        yield* run(specweave, ["checkout", "-b", "develop"]);
        yield* fs.writeFileString(path.join(specweave, "develop.txt"), "develop\n");
        yield* run(specweave, ["add", "."]);
        yield* run(specweave, ["commit", "-m", "develop"]);
        yield* run(specweave, ["checkout", "main"]);
        yield* run(specweave, ["update-ref", "refs/remotes/origin/develop", "develop"]);
        yield* run(specweave, [
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/develop",
        ]);
        const defaultFolder = path.join(parent, "specweave-studio-bbb");
        const fromDefault = yield* ThreadWorkspaceRestore.recreateOnFreshBranch({
          threadId,
          worktreePath: defaultFolder,
          branch: "specweave-studio/bbb",
          repository: specweave,
        });
        expect(fromDefault).toEqual({
          _tag: "Restored",
          repository: specweave,
          baseRef: "develop",
        });
        expect(yield* fs.exists(path.join(defaultFolder, "develop.txt"))).toBe(true);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "starts fresh in the recorded repository, from its recorded base, so the next restore finds the branch",
      () =>
        Effect.gen(function* () {
          const { path, run, root, specweave, studio } = yield* fixture;
          const worktreePath = path.join(root, "wt", "studio", "specweave-studio-ddd");
          const branch = "specweave-studio/ddd";
          // The launch recorded studio and its base; studio lacks the branch.
          yield* writeWorktreeOrigin(worktreePath, {
            repository: studio,
            branch,
            baseRef: "other",
          });
          const missing = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch,
            workspaceRoot: specweave,
            formerRoots: [],
          });
          expect(missing).toMatchObject({
            _tag: "BranchMissing",
            ownedFolder: true,
            ownerRepository: studio,
          });
          const fresh = yield* ThreadWorkspaceRestore.recreateOnFreshBranch({
            threadId,
            worktreePath,
            branch,
            repository: studio,
          });
          // Not the project: the folder sits in studio's worktrees folder.
          expect(fresh).toEqual({ _tag: "Restored", repository: studio, baseRef: "other" });
          expect(yield* readWorktreeOrigin(worktreePath)).toMatchObject({
            repository: studio,
            branch,
            baseRef: "other",
          });
          expect((yield* run(specweave, ["branch", "--list", branch])).stdout.trim()).toBe("");
          // The thread works, then its folder goes again: restore finds the branch.
          yield* run(studio, ["worktree", "remove", worktreePath]);
          const again = yield* ThreadWorkspaceRestore.restoreMissingWorktree({
            threadId,
            worktreePath,
            branch,
            workspaceRoot: specweave,
            formerRoots: [],
          });
          expect(again).toEqual({ _tag: "Restored", repository: studio });
        }).pipe(Effect.scoped),
    );

    it.effect("falls back to the default branch when the recorded base is gone", () =>
      Effect.gen(function* () {
        const { path, root, studio } = yield* fixture;
        const worktreePath = path.join(root, "wt", "studio", "specweave-studio-eee");
        const branch = "specweave-studio/eee";
        yield* writeWorktreeOrigin(worktreePath, {
          repository: studio,
          branch,
          baseRef: "deleted/base",
        });
        const fresh = yield* ThreadWorkspaceRestore.recreateOnFreshBranch({
          threadId,
          worktreePath,
          branch,
          repository: studio,
        });
        expect(fresh).toEqual({ _tag: "Restored", repository: studio, baseRef: "main" });
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a branch name the project already has, and leaves that branch alone", () =>
      Effect.gen(function* () {
        const { fs, path, run, root, specweave } = yield* fixture;
        yield* run(specweave, ["branch", "specweave-studio/ccc"]);
        const before = (yield* run(specweave, ["rev-parse", "specweave-studio/ccc"])).stdout;
        const worktreePath = path.join(root, "wt", "specweave", "specweave-studio-ccc");
        const outcome = yield* ThreadWorkspaceRestore.recreateOnFreshBranch({
          threadId,
          worktreePath,
          branch: "specweave-studio/ccc",
          repository: specweave,
        });
        expect(outcome._tag).toBe("Failed");
        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect((yield* run(specweave, ["rev-parse", "specweave-studio/ccc"])).stdout).toBe(before);
        expect(yield* readWorktreeOrigin(worktreePath)).toBeNull();
      }).pipe(Effect.scoped),
    );
  });
});

describe("ThreadWorkspaceRestore.restore", () => {
  const serviceLayer = (
    thread: {
      readonly worktreePath: string | null;
      readonly branch: string | null;
      readonly workspaceRoot: string;
    },
    git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>,
  ) => {
    const restoreLayer = ThreadWorkspaceRestore.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () =>
              Effect.succeed({
                id: threadId,
                projectId: "project-restore",
                worktreePath: thread.worktreePath,
                branch: thread.branch,
                deletedAt: null,
              } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeed(Option.some({ workspaceRoot: thread.workspaceRoot } as never)),
          }),
        ),
      ),
    );
    return git === undefined
      ? restoreLayer
      : restoreLayer.pipe(Layer.provide(Layer.mock(GitWorkflowService.GitWorkflowService)(git)));
  };

  it.layer(testLayer)((it) => {
    it.effect("restores the folder and names the repository", () =>
      Effect.gen(function* () {
        const { path, specweave, studio, worktrees } = yield* fixture;
        const worktreePath = path.join(worktrees, "fix-design");
        const result = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer({ worktreePath, branch: "fix/design", workspaceRoot: specweave }),
          ),
        );
        expect(result).toEqual({
          status: "restored",
          repository: studio,
          worktreePath,
          message: "Folder restored from fix/design.",
        });
        const again = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer({ worktreePath, branch: "fix/design", workspaceRoot: specweave }),
          ),
        );
        expect(again.status).toBe("already-present");
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a thread without a folder or branch, and a deleted branch", () =>
      Effect.gen(function* () {
        const { path, specweave, studio, worktrees } = yield* fixture;
        const restoreWith = (thread: Parameters<typeof serviceLayer>[0]) =>
          ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
            Effect.flatMap((service) => service.restore({ threadId })),
            Effect.provide(serviceLayer(thread)),
          );
        expect(
          (yield* restoreWith({ worktreePath: null, branch: "x", workspaceRoot: specweave }))
            .status,
        ).toBe("not-restorable");
        expect(
          (yield* restoreWith({
            worktreePath: path.join(worktrees, "x"),
            branch: null,
            workspaceRoot: specweave,
          })).status,
        ).toBe("not-restorable");
        const missing = yield* restoreWith({
          worktreePath: path.join(worktrees, "gone"),
          branch: "gone",
          workspaceRoot: specweave,
        });
        expect(missing.status).toBe("branch-missing");
        // Says where it looked and how to bring the branch back, never that it is gone.
        expect(missing.message).toBe(
          `Branch gone was not found in ${studio} or ${specweave}, so the folder can't be recreated. ` +
            `If you have its last commit, run git -C ${studio} branch gone <commit> and try again. ` +
            "Otherwise use the project folder or resolve the thread.",
        );
        expect(missing.message).not.toContain("no longer exists");
        expect(missing.message).not.toContain("outside");
      }).pipe(Effect.scoped),
    );

    it.effect("tries the project's former folders from its history", () =>
      Effect.gen(function* () {
        const { fs, path, run, root } = yield* fixture;
        const former = path.join(root, "old", "studio");
        const current = path.join(root, "x", "umb");
        for (const folder of [former, current]) {
          yield* fs.makeDirectory(folder, { recursive: true });
          yield* run(folder, ["init", "-b", "main"]);
          yield* run(folder, ["config", "user.name", "Restore test"]);
          yield* run(folder, ["config", "user.email", "test@example.invalid"]);
          yield* run(folder, ["commit", "--allow-empty", "-m", "fixture"]);
        }
        yield* run(former, ["branch", "fix/moved"]);
        // The test database has no migrations: the history table alone.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TABLE IF NOT EXISTS orchestration_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
            aggregate_kind TEXT NOT NULL,
            stream_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            payload_json TEXT NOT NULL
          )
        `;
        for (const workspaceRoot of [former, current])
          yield* sql`
            INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, payload_json)
            VALUES ('project', 'project-restore', 'project.meta-updated', ${JSON.stringify({ workspaceRoot })})
          `;
        const worktreePath = path.join(root, "wt", "studio", "fix-moved");
        const result = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer({ worktreePath, branch: "fix/moved", workspaceRoot: current }),
          ),
        );
        expect(result).toEqual({
          status: "restored",
          repository: former,
          worktreePath,
          message: "Folder restored from fix/moved.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("says the recorded repository could not be reached, and tries no other", () =>
      Effect.gen(function* () {
        const { path, root, studio, worktrees } = yield* fixture;
        const unmounted = path.join(root, "volumes", "drive", "studio");
        const worktreePath = path.join(worktrees, "fix-design");
        yield* writeWorktreeOrigin(worktreePath, { repository: unmounted, branch: "fix/design" });
        const result = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer({ worktreePath, branch: "fix/design", workspaceRoot: studio }),
          ),
        );
        expect(result).toMatchObject({ status: "failed", repository: unmounted, worktreePath });
        expect(result.message).toContain(unmounted);
        expect(result.message).toContain("could not be reached");
      }).pipe(Effect.scoped),
    );

    it.effect("does not take a file at the folder's path for the folder", () =>
      Effect.gen(function* () {
        const { fs, path, specweave, worktrees } = yield* fixture;
        const worktreePath = path.join(worktrees, "fix-design");
        yield* fs.writeFileString(worktreePath, "not a folder\n");
        const result = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer({ worktreePath, branch: "fix/design", workspaceRoot: specweave }),
          ),
        );
        expect(result).toEqual({
          status: "not-restorable",
          worktreePath,
          message: "Something else is at the thread folder's path. Move it, then try again.",
        });
      }).pipe(Effect.scoped),
    );

    it.effect("reports a folder another restore added meanwhile as present", () =>
      Effect.gen(function* () {
        const { fs, path, specweave, worktrees } = yield* fixture;
        const worktreePath = path.join(worktrees, "fix-design");
        const result = yield* ThreadWorkspaceRestore.ThreadWorkspaceRestore.pipe(
          Effect.flatMap((service) => service.restore({ threadId })),
          Effect.provide(
            serviceLayer(
              { worktreePath, branch: "fix/design", workspaceRoot: specweave },
              {
                pruneWorktrees: () => Effect.void,
                // The other restore wins the race; git refuses this one.
                createWorktree: (input) =>
                  fs.makeDirectory(input.path ?? worktreePath).pipe(
                    Effect.orDie,
                    Effect.andThen(
                      Effect.fail(
                        new GitCommandError({
                          operation: "test",
                          command: "git worktree add",
                          cwd: input.cwd,
                          reason: "path_already_exists",
                          detail: "already exists",
                        }),
                      ),
                    ),
                  ),
              },
            ),
          ),
        );
        expect(result).toEqual({
          status: "already-present",
          worktreePath,
          message: "The thread folder is already there.",
        });
      }).pipe(Effect.scoped),
    );
  });
});
