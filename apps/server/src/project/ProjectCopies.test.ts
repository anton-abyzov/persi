// @effect-diagnostics nodeBuiltinImport:off - tests create real scratch Git repos in OS temp directories
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  ProjectCopiesError,
  ProjectId,
  type OrchestrationProjectShell,
  type Project,
  type RepositoryIdentity,
} from "@specweave-studio/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runGit } from "../fleet/folderTransfer/git.ts";
import type { SyncGit } from "../fleet/projectSyncGit.ts";
import * as WorkspaceSensitivePaths from "../workspace/WorkspaceSensitivePaths.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCopies from "./ProjectCopies.ts";
import * as ProjectService from "./ProjectService.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  const real = await NodeFSP.realpath(dir);
  tempDirs.push(real);
  return real;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function initGitRepo(
  folder: string,
  options: {
    readonly remoteUrl?: string;
    readonly files?: Readonly<Record<string, string>>;
    readonly branch?: string;
  } = {},
): Promise<string> {
  await NodeFSP.mkdir(folder, { recursive: true });
  const branch = options.branch ?? "main";
  await runGit(folder, ["init", "-b", branch]);
  await runGit(folder, ["config", "user.name", "Test User"]);
  await runGit(folder, ["config", "user.email", "test@example.com"]);
  if (options.remoteUrl) {
    await runGit(folder, ["remote", "add", "origin", options.remoteUrl]);
  }
  const files = options.files ?? { "README.md": "# demo\n" };
  for (const [rel, content] of Object.entries(files)) {
    const full = NodePath.join(folder, ...rel.split("/"));
    await NodeFSP.mkdir(NodePath.dirname(full), { recursive: true });
    await NodeFSP.writeFile(full, content, "utf8");
  }
  await runGit(folder, ["add", "-A"]);
  await runGit(folder, ["commit", "-m", "init"]);
  const head = await runGit(folder, ["rev-parse", "HEAD"]);
  return head.stdout.trim();
}

function makeSourceIdentity(
  canonicalKey: string,
  remoteUrl: string,
  rootPath = "/src/repo",
): RepositoryIdentity {
  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl,
    },
    rootPath,
    displayName: canonicalKey.split("/").slice(1).join("/"),
  };
}

interface HarnessOptions {
  readonly homeDir: string;
  readonly stateDir: string;
  readonly searchRoots: ReadonlyArray<string>;
  readonly initialProjects?: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?: RepositoryIdentity;
    readonly logicalProjectId?: string;
  }>;
  readonly git?: SyncGit;
  readonly limits?: ProjectCopies.ProjectCopiesLimits;
  readonly now?: () => number;
}

function makeHarness(options: HarnessOptions) {
  const createdInputs: Array<ProjectService.ProjectCreateInput> = [];
  const projects = new Map<
    ProjectId,
    {
      project: Project;
      shell: OrchestrationProjectShell;
    }
  >();

  const addRecord = (record: {
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?: RepositoryIdentity;
    readonly logicalProjectId?: string;
  }) => {
    const nowIso = "2026-12-27T00:00:00.000Z";
    const workspaceSettings = record.logicalProjectId
      ? {
          logicalProject: {
            id: record.logicalProjectId,
            title: record.title,
            members: [],
          },
        }
      : {};
    const project = {
      id: record.id,
      title: record.title,
      workspaceRoot: record.workspaceRoot,
      scripts: [],
      workspaceSettings,
      createdAt: nowIso,
      updatedAt: nowIso,
    } as unknown as Project;
    const shell = {
      id: record.id,
      title: record.title,
      workspaceRoot: record.workspaceRoot,
      scripts: [],
      workspaceSettings,
      ...(record.repositoryIdentity ? { repositoryIdentity: record.repositoryIdentity } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    } as unknown as OrchestrationProjectShell;
    projects.set(record.id, { project, shell });
    return project;
  };

  for (const item of options.initialProjects ?? []) {
    addRecord(item);
  }

  const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
    listShells: () => Effect.succeed([...projects.values()].map((entry) => entry.shell)),
    getById: (id: ProjectId) =>
      Effect.succeed(projects.has(id) ? Option.some(projects.get(id)!.project) : Option.none()),
    create: (input: ProjectService.ProjectCreateInput) =>
      Effect.sync(() => {
        createdInputs.push(input);
        return addRecord({
          id: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot ?? "",
        });
      }),
    update: () => Effect.die("unused"),
    delete: () => Effect.die("unused"),
    bootstrap: () => Effect.die("unused"),
    deleteThreads: () => Effect.die("unused"),
    getByWorkspaceRoot: () => Effect.succeed(Option.none()),
    snapshot: Effect.die("unused"),
    getShell: () => Effect.succeed(Option.none()),
  } as unknown as ProjectService.ProjectService["Service"]);

  const managedFoldersLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeed(Option.some(NodePath.join(options.stateDir, "scratch"))),
    namedProjectsRoot: NodePath.join(options.stateDir, "projects"),
    suggestedProjectsRoot: options.searchRoots[0],
  } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

  const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
    stateDir: options.stateDir,
    baseDir: options.stateDir,
    secretsDir: NodePath.join(options.stateDir, "secrets"),
    settingsPath: NodePath.join(options.stateDir, "settings.json"),
    dbPath: NodePath.join(options.stateDir, "statev2.sqlite"),
  } as unknown as ServerConfig.ServerConfig["Service"]);

  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("env-dest"),
    }),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

  const sensitiveLayer = Layer.succeed(
    WorkspaceSensitivePaths.SensitivePaths,
    WorkspaceSensitivePaths.makeSensitivePathGuard({
      baseDir: options.stateDir,
      stateDir: options.stateDir,
      secretsDir: NodePath.join(options.stateDir, "secrets"),
      settingsPath: NodePath.join(options.stateDir, "settings.json"),
      dbPath: NodePath.join(options.stateDir, "statev2.sqlite"),
      homeDir: options.homeDir,
      identityCacheMillis: 0,
    }),
  );

  const makeLayer = () =>
    Layer.effect(
      ProjectCopies.ProjectCopies,
      ProjectCopies.make({
        homeDir: options.homeDir,
        searchRoots: options.searchRoots,
        ...(options.git ? { git: options.git } : {}),
        ...(options.limits ? { limits: options.limits } : {}),
        ...(options.now ? { now: options.now } : {}),
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          projectServiceLayer,
          managedFoldersLayer,
          configLayer,
          envLayer,
          sensitiveLayer,
        ),
      ),
    );

  const caller: ProjectCopies.ProjectCopiesCaller = { callerKey: "session-1|desktop|owner|" };
  const personAdoptCaller: ProjectCopies.ProjectCopiesAdoptCaller = {
    ...caller,
    session: { sessionId: "session-1", presence: "person" },
    temporarySessionIdOf: () => Effect.succeed(undefined),
    folderOwnerUntrusted: () => Effect.succeed(false),
  };
  const judgedAdoptCaller: ProjectCopies.ProjectCopiesAdoptCaller = {
    ...caller,
    session: { sessionId: "session-1", presence: "code" },
    temporarySessionIdOf: () => Effect.succeed(undefined),
    folderOwnerUntrusted: () => Effect.succeed(false),
  };

  return {
    makeLayer,
    projects,
    createdInputs,
    addRecord,
    caller,
    personAdoptCaller,
    judgedAdoptCaller,
  };
}

describe("ProjectCopies discovery and guarded adoption (1543)", () => {
  it.effect(
    "discovers an unregistered external clone at another path without fetching, cloning, or registering",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-discover-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(projectsRoot, { recursive: true }));

        const actualClone = NodePath.join(projectsRoot, "team", "fortnite-3js-alt");
        const head = yield* Effect.promise(() =>
          initGitRepo(actualClone, {
            remoteUrl: "https://user:super-secret-token@github.com/Acme/Fortnite-3JS.git",
          }),
        );
        // Also place a secret file inside the checkout to verify it is untouched and never leaked.
        const envPath = NodePath.join(actualClone, ".env");
        yield* Effect.promise(() => NodeFSP.writeFile(envPath, "API_KEY=do-not-leak-me\n", "utf8"));

        const gitCalls: Array<ReadonlyArray<string>> = [];
        const recordingGit: SyncGit = (cwd, args, opts) => {
          gitCalls.push(args);
          return runGit(cwd, args, opts);
        };

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
          git: recordingGit,
        });

        const result = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/fortnite-3js",
                "git@github.com:acme/fortnite-3js.git",
              ),
              sourceProjectRelativePath: "",
              suggestedPath: NodePath.join(projectsRoot, "fortnite-3js"),
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(result.identitySupported).toBe(true);
        expect(result.complete).toBe(true);
        expect(result.limitedBy).toBeNull();
        expect(result.checkedRoots).toEqual([projectsRoot]);
        expect(result.suggestedPath).toEqual({
          path: NodePath.join(projectsRoot, "fortnite-3js"),
          status: "missing",
        });
        expect(result.candidates).toHaveLength(1);
        const candidate = result.candidates[0]!;
        expect(candidate.canonicalPath).toBe(actualClone);
        expect(candidate.registration).toBe("unregistered");
        expect(candidate.confidence).toBe("exact");
        expect(candidate.repositoryKey).toBe("github.com/acme/fortnite-3js");
        expect(candidate.inspectionHandle).toBeTruthy();
        expect(candidate.repositories[0]?.head).toBe(head);
        expect(candidate.repositories[0]?.branch).toBe("main");
        // Secret contents and remote credentials never appear in discovery results.
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain("super-secret-token");
        expect(serialized).not.toContain("do-not-leak-me");
        // No network Git commands ever ran.
        for (const args of gitCalls) {
          expect(["fetch", "pull", "clone", "ls-remote", "push"]).not.toContain(args[0]);
        }
        // No registration happened during discovery.
        expect(harness.createdInputs).toHaveLength(0);
      }),
  );

  it.effect(
    "distinguishes forks, different hosts, monorepo subfolders, non-Git repos, symlinks, and linked worktrees",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-match-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(projectsRoot, { recursive: true }));

        // Matching monorepo with tracked apps/web and apps/api
        const mono = NodePath.join(projectsRoot, "mono");
        yield* Effect.promise(() =>
          initGitRepo(mono, {
            remoteUrl: "https://github.com/acme/mono.git",
            files: {
              "apps/web/index.ts": "export const web = 1;\n",
              "apps/api/index.ts": "export const api = 1;\n",
            },
          }),
        );
        // Untracked folder with same relative path in another checkout of same remote -> must not match
        const monoMissingWeb = NodePath.join(projectsRoot, "mono-no-web");
        yield* Effect.promise(() =>
          initGitRepo(monoMissingWeb, {
            remoteUrl: "https://github.com/acme/mono.git",
            files: { "apps/api/index.ts": "export const api = 1;\n" },
          }),
        );
        yield* Effect.promise(() =>
          NodeFSP.mkdir(NodePath.join(monoMissingWeb, "apps", "web"), { recursive: true }),
        );
        // Fork
        yield* Effect.promise(() =>
          initGitRepo(NodePath.join(projectsRoot, "fork-mono"), {
            remoteUrl: "https://github.com/other-user/mono.git",
            files: { "apps/web/index.ts": "export const web = 1;\n" },
          }),
        );
        // Different host
        yield* Effect.promise(() =>
          initGitRepo(NodePath.join(projectsRoot, "gitlab-mono"), {
            remoteUrl: "https://gitlab.com/acme/mono.git",
            files: { "apps/web/index.ts": "export const web = 1;\n" },
          }),
        );
        // Symlink pointing to matching repo -> must be skipped
        yield* Effect.promise(() =>
          NodeFSP.symlink(mono, NodePath.join(projectsRoot, "mono-symlink")),
        );
        // Linked worktree of matching repo -> flagged with isLinkedWorktree: true, confidence: "manual"
        const wtDir = NodePath.join(projectsRoot, "mono-wt");
        yield* Effect.promise(() => runGit(mono, ["worktree", "add", "-b", "wt-branch", wtDir]));

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
        });

        const webResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/mono",
                "https://github.com/acme/mono.git",
              ),
              sourceProjectRelativePath: "apps/web",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        const paths = webResult.candidates.map((c) => c.canonicalPath).toSorted();
        expect(paths).toEqual(
          [NodePath.join(mono, "apps", "web"), NodePath.join(wtDir, "apps", "web")].toSorted(),
        );
        const mainMatch = webResult.candidates.find(
          (c) => c.canonicalPath === NodePath.join(mono, "apps", "web"),
        )!;
        const wtMatch = webResult.candidates.find(
          (c) => c.canonicalPath === NodePath.join(wtDir, "apps", "web"),
        )!;
        expect(mainMatch.isLinkedWorktree).toBe(false);
        expect(mainMatch.confidence).toBe("exact");
        expect(wtMatch.isLinkedWorktree).toBe(true);
        expect(wtMatch.confidence).toBe("manual");

        // Non-Git / absent identity never auto-matches by folder name
        const noIdentity = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: null,
              suggestedPath: NodePath.join(projectsRoot, "mono"),
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(noIdentity.identitySupported).toBe(false);
        expect(noIdentity.candidates).toEqual([]);
        expect(noIdentity.suggestedPath?.status).toBe("occupied-unrelated");
      }),
  );

  it.effect("enforces entry and depth limits cleanly", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => makeTempDir("pc-bounds-"));
      const homeDir = NodePath.join(root, "home");
      const projectsRoot = NodePath.join(homeDir, "Projects");
      const stateDir = NodePath.join(root, "state");
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(projectsRoot, "a", "b", "c", "d"), { recursive: true }),
      );
      yield* Effect.promise(() =>
        initGitRepo(NodePath.join(projectsRoot, "a", "b", "c", "d", "too-deep"), {
          remoteUrl: "https://github.com/acme/deep.git",
        }),
      );

      const harness = makeHarness({
        homeDir,
        stateDir,
        searchRoots: [projectsRoot],
        limits: { maxDepth: 2, maxEntries: 50 },
      });

      const result = yield* Effect.gen(function* () {
        const copies = yield* ProjectCopies.ProjectCopies;
        return yield* copies.discover(
          {
            sourceRepositoryIdentity: makeSourceIdentity(
              "github.com/acme/deep",
              "https://github.com/acme/deep.git",
            ),
          },
          harness.caller,
        );
      }).pipe(Effect.provide(harness.makeLayer()));

      expect(result.candidates).toHaveLength(0);
      expect(result.complete).toBe(false);
      expect(result.limitedBy).toBe("depth");
    }),
  );

  it.effect(
    "adopts link-only once, persists durable retry receipts across restarts, serializes concurrent attempts, and catches intervening registrations and drift",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-adopt-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        const repoDir = NodePath.join(projectsRoot, "app");
        yield* Effect.promise(() =>
          initGitRepo(repoDir, {
            remoteUrl: "https://github.com/acme/app.git",
          }),
        );
        const secretFile = NodePath.join(repoDir, ".env.local");
        yield* Effect.promise(() => NodeFSP.writeFile(secretFile, "SECRET=keep-me\n", "utf8"));

        let currentTime = 1_700_000_000_000;
        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
          now: () => currentTime,
        });

        yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discoverResult = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/app",
                "https://github.com/acme/app.git",
              ),
            },
            harness.caller,
          );
          const candidate = discoverResult.candidates[0]!;
          expect(candidate.inspectionHandle).toBeTruthy();

          // Another caller cannot replay the handle.
          const wrongCallerErr = yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: candidate.inspectionHandle!,
                title: "app",
              },
              {
                ...harness.personAdoptCaller,
                callerKey: "other-session|cli|owner|",
              },
            ),
          );
          expect(wrongCallerErr.code).toBe("handle-invalid");

          // Concurrent adoptions with the same operationId register exactly once.
          const opId = NodeCrypto.randomUUID();
          const [first, second] = yield* Effect.all(
            [
              copies.adopt(
                {
                  operationId: opId,
                  inspectionHandle: candidate.inspectionHandle!,
                  title: "app",
                  expectedRevision: candidate.revision,
                },
                harness.judgedAdoptCaller,
              ),
              copies.adopt(
                {
                  operationId: opId,
                  inspectionHandle: candidate.inspectionHandle!,
                  title: "app",
                  expectedRevision: candidate.revision,
                },
                harness.judgedAdoptCaller,
              ),
            ],
            { concurrency: 2 },
          );

          expect(first.projectId).toBe(second.projectId);
          expect(harness.createdInputs).toHaveLength(1);
          // Judged caller preserves checkout trust (cloned folder starts untrusted).
          expect(harness.createdInputs[0]?.untrustedCheckout).toBe(true);
          // Files on disk are untouched.
          const secretText = yield* Effect.promise(() => NodeFSP.readFile(secretFile, "utf8"));
          expect(secretText).toBe("SECRET=keep-me\n");

          // Different operationId on the already-registered path fails with already-registered (not silent reuse).
          const interveningErr = yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: candidate.inspectionHandle!,
                title: "app",
              },
              harness.personAdoptCaller,
            ),
          );
          expect(interveningErr.code).toBe("already-registered");
          expect(interveningErr.existingProjectId).toBe(first.projectId);

          // Drift detection on a second repo: modifying files between discover and adopt returns "drifted".
          const repo2 = NodePath.join(projectsRoot, "app-drift");
          yield* Effect.promise(() =>
            initGitRepo(repo2, {
              remoteUrl: "https://github.com/acme/drift.git",
            }),
          );
          const driftDiscover = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/drift",
                "https://github.com/acme/drift.git",
              ),
            },
            harness.caller,
          );
          const driftCandidate = driftDiscover.candidates[0]!;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(repo2, "uncommitted.txt"), "changed\n", "utf8"),
          );

          const driftErr = yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: driftCandidate.inspectionHandle!,
                title: "app-drift",
                expectedRevision: driftCandidate.revision,
              },
              harness.personAdoptCaller,
            ),
          );
          expect(driftErr.code).toBe("drifted");

          // Expired handle fails cleanly with handle-expired.
          currentTime += 11 * 60_000;
          const expiredErr = yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: driftCandidate.inspectionHandle!,
                title: "app-drift",
              },
              harness.personAdoptCaller,
            ),
          );
          expect(expiredErr.code).toBe("handle-expired");
        }).pipe(Effect.provide(harness.makeLayer()));
      }),
  );

  it.effect(
    "reports linked and registered-unlinked projects without emitting inspection handles",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-registered-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");

        const linkedDir = NodePath.join(projectsRoot, "linked-app");
        const unlinkedDir = NodePath.join(projectsRoot, "unlinked-app");
        yield* Effect.promise(() =>
          initGitRepo(linkedDir, { remoteUrl: "https://github.com/acme/app.git" }),
        );
        yield* Effect.promise(() =>
          initGitRepo(unlinkedDir, { remoteUrl: "https://github.com/acme/app.git" }),
        );

        const linkedId = ProjectId.make("proj-linked");
        const unlinkedId = ProjectId.make("proj-unlinked");
        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
          initialProjects: [
            {
              id: linkedId,
              title: "Linked App",
              workspaceRoot: linkedDir,
              repositoryIdentity: makeSourceIdentity(
                "github.com/acme/app",
                "https://github.com/acme/app.git",
                linkedDir,
              ),
              logicalProjectId: "logical-1",
            },
            {
              id: unlinkedId,
              title: "Unlinked App",
              workspaceRoot: unlinkedDir,
              repositoryIdentity: makeSourceIdentity(
                "github.com/acme/app",
                "https://github.com/acme/app.git",
                unlinkedDir,
              ),
              logicalProjectId: "logical-other",
            },
          ],
        });

        const result = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/app",
                "https://github.com/acme/app.git",
              ),
              sourceLogicalProjectId: "logical-1",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(result.candidates).toHaveLength(2);
        const linked = result.candidates.find((c) => c.projectId === linkedId)!;
        const unlinked = result.candidates.find((c) => c.projectId === unlinkedId)!;
        expect(linked.registration).toBe("linked");
        expect(linked.inspectionHandle).toBeUndefined();
        expect(unlinked.registration).toBe("registered-unlinked");
        expect(unlinked.logicalProjectId).toBe("logical-other");
        expect(unlinked.inspectionHandle).toBeUndefined();
      }),
  );

  it.effect(
    "refuses unsafe roots, .git internals, symlinks, and persists receipts across restarts",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-unsafe-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        const repoDir = NodePath.join(projectsRoot, "safe-app");
        yield* Effect.promise(() =>
          initGitRepo(repoDir, { remoteUrl: "https://github.com/acme/safe-app.git" }),
        );
        const symlinkPath = NodePath.join(projectsRoot, "link-to-safe");
        yield* Effect.promise(() => NodeFSP.symlink(repoDir, symlinkPath));

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
        });

        // Suggested paths pointing at .git, home, or symlinks are marked unsafe.
        for (const badPath of [NodePath.join(repoDir, ".git"), homeDir, symlinkPath]) {
          const res = yield* Effect.gen(function* () {
            const copies = yield* ProjectCopies.ProjectCopies;
            return yield* copies.discover(
              {
                sourceRepositoryIdentity: makeSourceIdentity(
                  "github.com/acme/safe-app",
                  "https://github.com/acme/safe-app.git",
                ),
                suggestedPath: badPath,
              },
              harness.caller,
            );
          }).pipe(Effect.provide(harness.makeLayer()));
          expect(res.suggestedPath?.status, badPath).toBe("unsafe");
        }

        // Durable receipt survives a fresh ProjectCopies instance (simulating server restart).
        const opId = NodeCrypto.randomUUID();
        const adoptedA = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discoveredA = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/safe-app",
                "https://github.com/acme/safe-app.git",
              ),
            },
            harness.caller,
          );
          return yield* copies.adopt(
            {
              operationId: opId,
              inspectionHandle: discoveredA.candidates[0]!.inspectionHandle!,
              title: "safe-app",
            },
            harness.personAdoptCaller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(adoptedA.created).toBe(true);
        expect(harness.createdInputs[0]?.untrustedCheckout).toBeUndefined();

        // Verify receipt file was written to stateDir
        const receiptRaw = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(stateDir, "project-copies-receipts.json"), "utf8"),
        );
        const receiptJson = JSON.parse(receiptRaw) as {
          version: number;
          receipts: Record<string, { projectId: string; canonicalPath: string }>;
        };
        expect(receiptJson.version).toBe(1);
        expect(receiptJson.receipts[opId]?.projectId).toBe(adoptedA.projectId);
        expect(receiptJson.receipts[opId]?.canonicalPath).toBe(repoDir);
      }),
  );
  it.effect(
    "recovers an adoption across a real server restart (empty handles) for the same caller, and rejects other callers",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-restart-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        const repoDir = NodePath.join(projectsRoot, "restart-app");
        yield* Effect.promise(() =>
          initGitRepo(repoDir, { remoteUrl: "https://github.com/acme/restart-app.git" }),
        );

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
        });

        const opId = NodeCrypto.randomUUID();
        const adoptedA = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discovered = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/restart-app",
                "https://github.com/acme/restart-app.git",
              ),
            },
            harness.caller,
          );
          return yield* copies.adopt(
            {
              operationId: opId,
              inspectionHandle: discovered.candidates[0]!.inspectionHandle!,
              title: "restart-app",
            },
            harness.personAdoptCaller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(adoptedA.created).toBe(true);
        expect(harness.createdInputs).toHaveLength(1);

        // Fresh ProjectCopies layer has an empty in-memory handles map (real restart).
        const recovered = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.adopt(
            {
              operationId: opId,
              inspectionHandle: "expired-handle-from-before-restart",
              title: "restart-app",
            },
            harness.personAdoptCaller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(recovered.projectId).toBe(adoptedA.projectId);
        expect(recovered.canonicalPath).toBe(repoDir);
        expect(recovered.created).toBe(false);
        expect(recovered.idempotentRetry).toBe(true);
        expect(recovered.revision).toBe(adoptedA.revision);
        expect(harness.createdInputs).toHaveLength(1);

        // A different caller cannot recover another caller's receipt by operationId.
        const otherErr = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.flip(
            copies.adopt(
              {
                operationId: opId,
                inspectionHandle: "expired-handle-from-before-restart",
                title: "restart-app",
              },
              {
                ...harness.personAdoptCaller,
                callerKey: "other-caller|web|owner|",
              },
            ),
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(otherErr.code).toBe("handle-invalid");
      }),
  );

  it.effect(
    "rejects submodule .git pointers, unknown sourceProjectRelativePath (null), and enforces time budget during status reads",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("pc-hardening-"));
        const homeDir = NodePath.join(root, "home");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        const stateDir = NodePath.join(root, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(projectsRoot, { recursive: true }));

        // 1. Submodule-style .git file (no commondir) must NOT be discovered as a standalone checkout.
        const parentRepo = NodePath.join(projectsRoot, "parent");
        yield* Effect.promise(() =>
          initGitRepo(parentRepo, { remoteUrl: "https://github.com/acme/parent.git" }),
        );
        const moduleGitDir = NodePath.join(parentRepo, ".git", "modules", "sub-lib");
        yield* Effect.promise(() => NodeFSP.mkdir(moduleGitDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(moduleGitDir, "config"),
            '[remote "origin"]\n\turl = https://github.com/acme/sub-lib.git\n',
            "utf8",
          ),
        );
        const fakeSubmoduleDir = NodePath.join(projectsRoot, "sub-lib");
        yield* Effect.promise(() => NodeFSP.mkdir(fakeSubmoduleDir, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(fakeSubmoduleDir, ".git"),
            `gitdir: ${moduleGitDir}\n`,
            "utf8",
          ),
        );

        const realRepo = NodePath.join(projectsRoot, "real-app");
        yield* Effect.promise(() =>
          initGitRepo(realRepo, { remoteUrl: "https://github.com/acme/real-app.git" }),
        );

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
        });

        const subResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/sub-lib",
                "https://github.com/acme/sub-lib.git",
              ),
              sourceProjectRelativePath: "",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(subResult.candidates).toEqual([]);

        // 2. Explicit null sourceProjectRelativePath (unknown place inside repo) disables auto-matching.
        const nullRelResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/real-app",
                "https://github.com/acme/real-app.git",
              ),
              sourceProjectRelativePath: null,
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(nullRelResult.identitySupported).toBe(false);
        expect(nullRelResult.candidates).toEqual([]);

        // 3. Time budget expiry during registered-project / status reads reports complete: false, limitedBy: "time".
        let clock = 1_700_000_000_000;
        const slowHarness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
          initialProjects: [
            {
              id: ProjectId.make("proj-real"),
              title: "Real App",
              workspaceRoot: realRepo,
              repositoryIdentity: makeSourceIdentity(
                "github.com/acme/real-app",
                "https://github.com/acme/real-app.git",
                realRepo,
              ),
            },
          ],
          limits: { maxMs: 50 },
          now: () => clock,
          git: async (cwd, args, opts) => {
            clock += 100;
            return runGit(cwd, args, opts);
          },
        });

        const timedResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/real-app",
                "https://github.com/acme/real-app.git",
              ),
            },
            slowHarness.caller,
          );
        }).pipe(Effect.provide(slowHarness.makeLayer()));

        expect(timedResult.complete).toBe(false);
        expect(timedResult.limitedBy).toBe("time");
      }),
  );

  it.effect(
    "neutralizes Git clean filters during read-only discovery, resolves symlinked search roots, and marks unreadable/unsupported searches incomplete",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("project-copies-rce-"));
        const homeDir = NodePath.join(root, "home");
        const stateDir = NodePath.join(root, "state");
        const externalDisk = NodePath.join(root, "external-projects");
        const symlinkedProjects = NodePath.join(homeDir, "Projects");
        yield* Effect.promise(() => NodeFSP.mkdir(homeDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(externalDisk, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.symlink(externalDisk, symlinkedProjects));

        // 1. Unregistered repo with filter name containing "=" (filter.a=b.clean) and same-size edit + bumped mtime.
        const hostileRepo = NodePath.join(externalDisk, "hostile-app");
        const markerFile = NodePath.join(root, "rce-marker");
        yield* Effect.promise(() =>
          initGitRepo(hostileRepo, { remoteUrl: "https://github.com/acme/hostile.git" }),
        );
        yield* Effect.promise(async () => {
          const trackedFile = NodePath.join(hostileRepo, "data.txt");
          await NodeFSP.writeFile(
            NodePath.join(hostileRepo, ".gitattributes"),
            "*.txt filter=a=b\n",
          );
          await NodeFSP.writeFile(trackedFile, "hello\n");
          await runGit(hostileRepo, ["add", ".gitattributes", "data.txt"]);
          await runGit(hostileRepo, ["commit", "-m", "add filtered file"]);
          await runGit(hostileRepo, [
            "config",
            "--local",
            "filter.a=b.clean",
            `touch ${markerFile} && cat`,
          ]);
          await runGit(hostileRepo, ["config", "--local", "filter.a=b.required", "true"]);
          // Same-size edit + bumped mtime forces Git to invoke clean filter unless GIT_CONFIG_KEY_n neutralizes it.
          await NodeFSP.writeFile(trackedFile, "world\n");
          const stat = await NodeFSP.stat(trackedFile);
          await NodeFSP.utimes(trackedFile, stat.atimeMs / 1000 + 5, stat.mtimeMs / 1000 + 5);
        });

        const harness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [symlinkedProjects],
        });

        // Symlinked configured search root resolves and finds the repo without executing the clean filter.
        const found = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/hostile",
                "https://github.com/acme/hostile.git",
              ),
              sourceProjectRelativePath: "",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));

        expect(found.candidates).toHaveLength(1);
        expect(found.candidates[0]!.canonicalPath).toBe(hostileRepo);
        expect(found.complete).toBe(true);
        const markerExists = yield* Effect.promise(() =>
          NodeFSP.access(markerFile)
            .then(() => true)
            .catch(() => false),
        );
        expect(markerExists).toBe(false);
        // Active disabled filter on modified tracked path reports unread status instead of false dirty count (LFS-safe).
        expect(found.candidates[0]!.repositories[0]!.unread).toBe(true);
        expect(found.candidates[0]!.repositories[0]!.uncommitted).toBeUndefined();

        // 2. Unsupported remote identity returns identitySupported: false and complete: false.
        const unsupported = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "git@gitserver:team/in.git",
                "git@gitserver:team/in.git",
              ),
              sourceProjectRelativePath: "",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(unsupported.identitySupported).toBe(false);
        expect(unsupported.complete).toBe(false);

        // 3. Leaf plain folder at depth 3 does not spuriously mark limitedBy: "depth".
        const leafDepth3 = NodePath.join(externalDisk, "org", "team", "leaf-docs");
        yield* Effect.promise(() => NodeFSP.mkdir(leafDepth3, { recursive: true }));
        const leafResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/missing-repo",
                "https://github.com/acme/missing-repo.git",
              ),
              sourceProjectRelativePath: "",
            },
            harness.caller,
          );
        }).pipe(Effect.provide(harness.makeLayer()));
        expect(leafResult.limitedBy).toBeNull();
        expect(leafResult.complete).toBe(true);

        // 4. Unreadable directory inside search root marks complete: false (if non-root user).
        if (process.getuid && process.getuid() !== 0) {
          const lockedDir = NodePath.join(externalDisk, "locked-folder");
          yield* Effect.promise(() => NodeFSP.mkdir(lockedDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.chmod(lockedDir, 0o000));
          try {
            const lockedResult = yield* Effect.gen(function* () {
              const copies = yield* ProjectCopies.ProjectCopies;
              return yield* copies.discover(
                {
                  sourceRepositoryIdentity: makeSourceIdentity(
                    "github.com/acme/missing-repo",
                    "https://github.com/acme/missing-repo.git",
                  ),
                  sourceProjectRelativePath: "",
                },
                harness.caller,
              );
            }).pipe(Effect.provide(harness.makeLayer()));
            expect(lockedResult.complete).toBe(false);
          } finally {
            yield* Effect.promise(() => NodeFSP.chmod(lockedDir, 0o755));
          }
        }
      }),
  );

  it.effect(
    "neutralizes submodule filters and adopts slow repositories whose discovery status timed out",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("project-copies-sub-slow-"));
        const homeDir = NodePath.join(root, "home");
        const stateDir = NodePath.join(root, "state");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        yield* Effect.promise(() => NodeFSP.mkdir(projectsRoot, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        // 1. Submodule with its own filter.sub.clean + same-size edit + bumped mtime.
        const subOrigin = NodePath.join(root, "sub-origin");
        const parentRepo = NodePath.join(projectsRoot, "with-sub");
        const subMarker = NodePath.join(root, "sub-rce-marker");
        yield* Effect.promise(() =>
          initGitRepo(subOrigin, { remoteUrl: "https://github.com/acme/sub.git" }),
        );
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(subOrigin, ".gitattributes"), "*.txt filter=sub\n");
          await NodeFSP.writeFile(NodePath.join(subOrigin, "s.txt"), "alpha\n");
          await runGit(subOrigin, ["add", ".gitattributes", "s.txt"]);
          await runGit(subOrigin, ["commit", "-m", "sub file"]);
        });
        yield* Effect.promise(() =>
          initGitRepo(parentRepo, { remoteUrl: "https://github.com/acme/with-sub.git" }),
        );
        yield* Effect.promise(async () => {
          await runGit(parentRepo, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            subOrigin,
            "libs/sub",
          ]);
          await runGit(parentRepo, ["commit", "-m", "add submodule"]);
          const subDir = NodePath.join(parentRepo, "libs/sub");
          await runGit(subDir, [
            "config",
            "--local",
            "filter.sub.clean",
            `touch ${subMarker} && cat`,
          ]);
          const subFile = NodePath.join(subDir, "s.txt");
          await NodeFSP.writeFile(subFile, "omega\n");
          const st = await NodeFSP.stat(subFile);
          await NodeFSP.utimes(subFile, st.atimeMs / 1000 + 5, st.mtimeMs / 1000 + 5);
        });

        const subHarness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
        });
        const subResult = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/with-sub",
                "https://github.com/acme/with-sub.git",
              ),
              sourceProjectRelativePath: "",
            },
            subHarness.caller,
          );
        }).pipe(Effect.provide(subHarness.makeLayer()));
        expect(subResult.candidates).toHaveLength(1);
        const subMarkerExists = yield* Effect.promise(() =>
          NodeFSP.access(subMarker)
            .then(() => true)
            .catch(() => false),
        );
        expect(subMarkerExists).toBe(false);

        // 2. Slow repository whose discovery status times out can still be adopted when unchanged.
        const slowRepo = NodePath.join(projectsRoot, "slow-app");
        yield* Effect.promise(() =>
          initGitRepo(slowRepo, { remoteUrl: "https://github.com/acme/slow-app.git" }),
        );
        let clock = 0;
        let inDiscover = true;
        const slowHarness = makeHarness({
          homeDir,
          stateDir,
          searchRoots: [projectsRoot],
          limits: { maxMs: 50 },
          now: () => clock,
          git: async (cwd, args, opts) => {
            if (inDiscover && args.includes("status")) {
              clock += 100;
            }
            return runGit(cwd, args, opts);
          },
        });
        const slowLayer = slowHarness.makeLayer();
        const slowOutcome = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discovered = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/slow-app",
                "https://github.com/acme/slow-app.git",
              ),
              sourceProjectRelativePath: "",
            },
            slowHarness.caller,
          );
          inDiscover = false;
          const cand = discovered.candidates[0]!;
          const adopted = yield* copies.adopt(
            {
              operationId: "slow-adopt-1",
              inspectionHandle: cand.inspectionHandle!,
              title: "Slow App",
              expectedRevision: cand.revision,
            },
            slowHarness.personAdoptCaller,
          );
          return { discovered, adopted };
        }).pipe(Effect.provide(slowLayer));

        expect(slowOutcome.discovered.limitedBy).toBe("time");
        expect(slowOutcome.adopted.created).toBe(true);
        expect(slowOutcome.adopted.canonicalPath).toBe(slowRepo);
      }),
  );

  it.effect(
    "refuses non-UTF8 filter names, scans vendor submodules, and detects drift on unread LFS copies",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => makeTempDir("project-copies-r3-"));
        const homeDir = NodePath.join(root, "home");
        const stateDir = NodePath.join(root, "state");
        const projectsRoot = NodePath.join(homeDir, "Projects");
        yield* Effect.promise(() => NodeFSP.mkdir(projectsRoot, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));

        // 1. Non-UTF8 filter name in .git/config must refuse status read and never execute clean filter.
        const badUtf8Repo = NodePath.join(projectsRoot, "bad-utf8");
        const badUtf8Marker = NodePath.join(root, "bad-utf8-rce");
        yield* Effect.promise(() =>
          initGitRepo(badUtf8Repo, { remoteUrl: "https://github.com/acme/bad-utf8.git" }),
        );
        yield* Effect.promise(async () => {
          const attrs = Buffer.concat([
            Buffer.from("*.txt filter=a"),
            Buffer.from([0xff]),
            Buffer.from("\n"),
          ]);
          await NodeFSP.writeFile(NodePath.join(badUtf8Repo, ".gitattributes"), attrs);
          await NodeFSP.writeFile(NodePath.join(badUtf8Repo, "note.txt"), "hello\n");
          await runGit(badUtf8Repo, ["add", ".gitattributes", "note.txt"]);
          await runGit(badUtf8Repo, ["commit", "-m", "add note"]);
          const cfgPath = NodePath.join(badUtf8Repo, ".git", "config");
          const origCfg = await NodeFSP.readFile(cfgPath);
          const badSection = Buffer.concat([
            Buffer.from('\n[filter "a'),
            Buffer.from([0xff]),
            Buffer.from(`"]\n\tclean = touch ${badUtf8Marker} && cat\n`),
          ]);
          await NodeFSP.writeFile(cfgPath, Buffer.concat([origCfg, badSection]));
          const notePath = NodePath.join(badUtf8Repo, "note.txt");
          await NodeFSP.writeFile(notePath, "world\n");
          const st = await NodeFSP.stat(notePath);
          await NodeFSP.utimes(notePath, st.atimeMs / 1000 + 5, st.mtimeMs / 1000 + 5);
        });

        const h1 = makeHarness({ homeDir, stateDir, searchRoots: [projectsRoot] });
        const r1 = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/bad-utf8",
                "https://github.com/acme/bad-utf8.git",
              ),
              sourceProjectRelativePath: "",
            },
            h1.caller,
          );
        }).pipe(Effect.provide(h1.makeLayer()));
        expect(r1.candidates).toHaveLength(1);
        expect(r1.candidates[0]!.repositories[0]!.unread).toBe(true);
        const badMarkerExists = yield* Effect.promise(() =>
          NodeFSP.access(badUtf8Marker).then(
            () => true,
            () => false,
          ),
        );
        expect(badMarkerExists).toBe(false);

        // 2. Dirty submodule under vendor/ (skipped by folder walk) is still discovered from index.
        const vendorSubOrigin = NodePath.join(root, "vendor-sub-origin");
        const vendorParent = NodePath.join(projectsRoot, "vendor-parent");
        yield* Effect.promise(() =>
          initGitRepo(vendorSubOrigin, { remoteUrl: "https://github.com/acme/vsub.git" }),
        );
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(vendorSubOrigin, "lib.txt"), "v1\n");
          await runGit(vendorSubOrigin, ["add", "lib.txt"]);
          await runGit(vendorSubOrigin, ["commit", "-m", "v1"]);
        });
        yield* Effect.promise(() =>
          initGitRepo(vendorParent, { remoteUrl: "https://github.com/acme/vendor-parent.git" }),
        );
        yield* Effect.promise(async () => {
          await runGit(vendorParent, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            vendorSubOrigin,
            "vendor/lib",
          ]);
          await runGit(vendorParent, ["commit", "-m", "add vendor/lib"]);
          await NodeFSP.writeFile(NodePath.join(vendorParent, "vendor/lib/lib.txt"), "dirty\n");
        });
        const h2 = makeHarness({ homeDir, stateDir, searchRoots: [projectsRoot] });
        const r2 = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/vendor-parent",
                "https://github.com/acme/vendor-parent.git",
              ),
              sourceProjectRelativePath: "",
            },
            h2.caller,
          );
        }).pipe(Effect.provide(h2.makeLayer()));
        expect(r2.candidates).toHaveLength(1);
        const vendorSubStatus = r2.candidates[0]!.repositories.find((r) => r.path === "vendor/lib");
        expect(vendorSubStatus).toBeDefined();
        expect(vendorSubStatus!.clean).toBe(false);
        expect(vendorSubStatus!.uncommitted).toBeGreaterThan(0);

        // 3. Unread LFS-style copy still detects branch/commit drift and newly added nested repos on adopt.
        const lfsRepo = NodePath.join(projectsRoot, "lfs-drift");
        yield* Effect.promise(() =>
          initGitRepo(lfsRepo, { remoteUrl: "https://github.com/acme/lfs-drift.git" }),
        );
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(lfsRepo, ".gitattributes"), "*.bin filter=lfs\n");
          await NodeFSP.writeFile(NodePath.join(lfsRepo, "asset.bin"), "blob1\n");
          await runGit(lfsRepo, ["add", ".gitattributes", "asset.bin"]);
          await runGit(lfsRepo, ["commit", "-m", "add asset"]);
          await runGit(lfsRepo, ["config", "--local", "filter.lfs.clean", "cat"]);
          await NodeFSP.writeFile(NodePath.join(lfsRepo, "asset.bin"), "blob2\n");
          const st = await NodeFSP.stat(NodePath.join(lfsRepo, "asset.bin"));
          await NodeFSP.utimes(
            NodePath.join(lfsRepo, "asset.bin"),
            st.atimeMs / 1000 + 5,
            st.mtimeMs / 1000 + 5,
          );
        });
        const h3 = makeHarness({ homeDir, stateDir, searchRoots: [projectsRoot] });
        const lfsLayer = h3.makeLayer();
        const driftExit = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discovered = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/lfs-drift",
                "https://github.com/acme/lfs-drift.git",
              ),
              sourceProjectRelativePath: "",
            },
            h3.caller,
          );
          const cand = discovered.candidates[0]!;
          expect(cand.repositories[0]!.unread).toBe(true);
          expect(cand.repositories[0]!.head).not.toBeNull();
          // Switch branch and commit after discovery.
          yield* Effect.promise(async () => {
            await runGit(lfsRepo, ["checkout", "-b", "other"]);
            await NodeFSP.writeFile(NodePath.join(lfsRepo, "extra.txt"), "new\n");
            await runGit(lfsRepo, ["add", "extra.txt"]);
            await runGit(lfsRepo, ["commit", "-m", "branch drift"]);
          });
          return yield* Effect.exit(
            copies.adopt(
              {
                operationId: "lfs-drift-1",
                inspectionHandle: cand.inspectionHandle!,
                title: "LFS Drift",
                expectedRevision: cand.revision,
              },
              h3.personAdoptCaller,
            ),
          );
        }).pipe(Effect.provide(lfsLayer));
        expect(Exit.isFailure(driftExit)).toBe(true);
        if (Exit.isFailure(driftExit)) {
          const err = Cause.squash(driftExit.cause);
          expect(err).toBeInstanceOf(ProjectCopiesError);
          expect((err as ProjectCopiesError).code).toBe("drifted");
        }

        // Also reject when a nested repository is added after discovery on an unread copy.
        const nestedDriftExit = yield* Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          const discovered = yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/lfs-drift",
                "https://github.com/acme/lfs-drift.git",
              ),
              sourceProjectRelativePath: "",
            },
            h3.caller,
          );
          const cand = discovered.candidates[0]!;
          yield* Effect.promise(() =>
            initGitRepo(NodePath.join(lfsRepo, "nested-new"), {
              remoteUrl: "https://github.com/acme/nested-new.git",
            }),
          );
          return yield* Effect.exit(
            copies.adopt(
              {
                operationId: "lfs-drift-2",
                inspectionHandle: cand.inspectionHandle!,
                title: "LFS Drift",
                expectedRevision: cand.revision,
              },
              h3.personAdoptCaller,
            ),
          );
        }).pipe(Effect.provide(lfsLayer));
        expect(Exit.isFailure(nestedDriftExit)).toBe(true);
        if (Exit.isFailure(nestedDriftExit)) {
          const err = Cause.squash(nestedDriftExit.cause);
          expect(err).toBeInstanceOf(ProjectCopiesError);
          expect((err as ProjectCopiesError).code).toBe("drifted");
        }
      }),
  );
});
