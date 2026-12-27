// @effect-diagnostics nodeBuiltinImport:off - tests create real scratch Git repos in OS temp directories
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  ProjectId,
  type OrchestrationProjectShell,
  type Project,
  type RepositoryIdentity,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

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
    getById: (id) =>
      Effect.succeed(projects.has(id) ? Option.some(projects.get(id)!.project) : Option.none()),
    create: (input) =>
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
  it("finds an unregistered checkout at a different path, matches SSH/HTTPS, strips credentials, and runs zero Git network commands", async () => {
    const root = await makeTempDir("pc-discover-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");
    await NodeFSP.mkdir(projectsRoot, { recursive: true });
    await NodeFSP.mkdir(stateDir, { recursive: true });

    const actualClone = NodePath.join(projectsRoot, "team", "fortnite-3js-alt");
    const head = await initGitRepo(actualClone, {
      remoteUrl: "https://user:super-secret-token@github.com/Acme/Fortnite-3JS.git",
    });
    // Also place a secret file inside the checkout to verify it is untouched and never leaked.
    const envPath = NodePath.join(actualClone, ".env");
    await NodeFSP.writeFile(envPath, "API_KEY=do-not-leak-me\n", "utf8");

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

    const result = await Effect.runPromise(
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(harness.makeLayer())),
    );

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
  });

  it("distinguishes forks, different hosts, monorepo subfolders, non-Git repos, symlinks, and linked worktrees", async () => {
    const root = await makeTempDir("pc-match-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");
    await NodeFSP.mkdir(projectsRoot, { recursive: true });

    // Matching monorepo with tracked apps/web and apps/api
    const mono = NodePath.join(projectsRoot, "mono");
    await initGitRepo(mono, {
      remoteUrl: "https://github.com/acme/mono.git",
      files: {
        "apps/web/index.ts": "export const web = 1;\n",
        "apps/api/index.ts": "export const api = 1;\n",
      },
    });
    // Untracked folder with same relative path in another checkout of same remote -> must not match
    const monoMissingWeb = NodePath.join(projectsRoot, "mono-no-web");
    await initGitRepo(monoMissingWeb, {
      remoteUrl: "https://github.com/acme/mono.git",
      files: { "apps/api/index.ts": "export const api = 1;\n" },
    });
    await NodeFSP.mkdir(NodePath.join(monoMissingWeb, "apps", "web"), { recursive: true });
    // Fork
    await initGitRepo(NodePath.join(projectsRoot, "fork-mono"), {
      remoteUrl: "https://github.com/other-user/mono.git",
      files: { "apps/web/index.ts": "export const web = 1;\n" },
    });
    // Different host
    await initGitRepo(NodePath.join(projectsRoot, "gitlab-mono"), {
      remoteUrl: "https://gitlab.com/acme/mono.git",
      files: { "apps/web/index.ts": "export const web = 1;\n" },
    });
    // Symlink pointing to matching repo -> must be skipped
    await NodeFSP.symlink(mono, NodePath.join(projectsRoot, "mono-symlink"));
    // Linked worktree of matching repo -> flagged with isLinkedWorktree: true, confidence: "manual"
    const wtDir = NodePath.join(projectsRoot, "mono-wt");
    await runGit(mono, ["worktree", "add", "-b", "wt-branch", wtDir]);

    const harness = makeHarness({
      homeDir,
      stateDir,
      searchRoots: [projectsRoot],
    });

    const webResult = await Effect.runPromise(
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(harness.makeLayer())),
    );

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
    const noIdentity = await Effect.runPromise(
      Effect.gen(function* () {
        const copies = yield* ProjectCopies.ProjectCopies;
        return yield* copies.discover(
          {
            sourceRepositoryIdentity: null,
            suggestedPath: NodePath.join(projectsRoot, "mono"),
          },
          harness.caller,
        );
      }).pipe(Effect.provide(harness.makeLayer())),
    );
    expect(noIdentity.identitySupported).toBe(false);
    expect(noIdentity.candidates).toEqual([]);
    expect(noIdentity.suggestedPath?.status).toBe("occupied-unrelated");
  });

  it("enforces entry and depth limits cleanly", async () => {
    const root = await makeTempDir("pc-bounds-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");
    await NodeFSP.mkdir(NodePath.join(projectsRoot, "a", "b", "c", "d"), { recursive: true });
    await initGitRepo(NodePath.join(projectsRoot, "a", "b", "c", "d", "too-deep"), {
      remoteUrl: "https://github.com/acme/deep.git",
    });

    const harness = makeHarness({
      homeDir,
      stateDir,
      searchRoots: [projectsRoot],
      limits: { maxDepth: 2, maxEntries: 50 },
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(harness.makeLayer())),
    );

    expect(result.candidates).toHaveLength(0);
    expect(result.complete).toBe(false);
    expect(result.limitedBy).toBe("depth");
  });

  it("adopts link-only once, persists durable retry receipts across restarts, serializes concurrent attempts, and catches intervening registrations and drift", async () => {
    const root = await makeTempDir("pc-adopt-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");
    await NodeFSP.mkdir(stateDir, { recursive: true });

    const repoDir = NodePath.join(projectsRoot, "app");
    await initGitRepo(repoDir, {
      remoteUrl: "https://github.com/acme/app.git",
    });
    const secretFile = NodePath.join(repoDir, ".env.local");
    await NodeFSP.writeFile(secretFile, "SECRET=keep-me\n", "utf8");

    let currentTime = 1_700_000_000_000;
    const harness = makeHarness({
      homeDir,
      stateDir,
      searchRoots: [projectsRoot],
      now: () => currentTime,
    });

    const rt1 = ManagedRuntime.make(harness.makeLayer());
    try {
      const discoverResult = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/app",
                "https://github.com/acme/app.git",
              ),
            },
            harness.caller,
          );
        }),
      );
      const candidate = discoverResult.candidates[0]!;
      expect(candidate.inspectionHandle).toBeTruthy();

      // Another caller cannot replay the handle.
      const wrongCallerErr = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.flip(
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
        }),
      );
      expect(wrongCallerErr.code).toBe("handle-invalid");

      // Concurrent adoptions with the same operationId register exactly once.
      const opId = NodeCrypto.randomUUID();
      const [first, second] = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.all(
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
        }),
      );

      expect(first.projectId).toBe(second.projectId);
      expect(harness.createdInputs).toHaveLength(1);
      // Judged caller preserves checkout trust (cloned folder starts untrusted).
      expect(harness.createdInputs[0]?.untrustedCheckout).toBe(true);
      // Files on disk are untouched.
      expect(await NodeFSP.readFile(secretFile, "utf8")).toBe("SECRET=keep-me\n");

      // Different operationId on the already-registered path fails with already-registered (not silent reuse).
      const interveningErr = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: candidate.inspectionHandle!,
                title: "app",
              },
              harness.personAdoptCaller,
            ),
          );
        }),
      );
      expect(interveningErr.code).toBe("already-registered");
      expect(interveningErr.existingProjectId).toBe(first.projectId);

      // Drift detection on a second repo: modifying files between discover and adopt returns "drifted".
      const repo2 = NodePath.join(projectsRoot, "app-drift");
      await initGitRepo(repo2, {
        remoteUrl: "https://github.com/acme/drift.git",
      });
      const driftDiscover = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/drift",
                "https://github.com/acme/drift.git",
              ),
            },
            harness.caller,
          );
        }),
      );
      const driftCandidate = driftDiscover.candidates[0]!;
      await NodeFSP.writeFile(NodePath.join(repo2, "uncommitted.txt"), "changed\n", "utf8");

      const driftErr = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.flip(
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
        }),
      );
      expect(driftErr.code).toBe("drifted");

      // Expired handle fails cleanly with handle-expired.
      currentTime += 11 * 60_000;
      const expiredErr = await rt1.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* Effect.flip(
            copies.adopt(
              {
                operationId: NodeCrypto.randomUUID(),
                inspectionHandle: driftCandidate.inspectionHandle!,
                title: "app-drift",
              },
              harness.personAdoptCaller,
            ),
          );
        }),
      );
      expect(expiredErr.code).toBe("handle-expired");
    } finally {
      await rt1.dispose();
    }
  });

  it("reports linked and registered-unlinked projects without emitting inspection handles", async () => {
    const root = await makeTempDir("pc-registered-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");

    const linkedDir = NodePath.join(projectsRoot, "linked-app");
    const unlinkedDir = NodePath.join(projectsRoot, "unlinked-app");
    await initGitRepo(linkedDir, { remoteUrl: "https://github.com/acme/app.git" });
    await initGitRepo(unlinkedDir, { remoteUrl: "https://github.com/acme/app.git" });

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

    const result = await Effect.runPromise(
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(harness.makeLayer())),
    );

    expect(result.candidates).toHaveLength(2);
    const linked = result.candidates.find((c) => c.projectId === linkedId)!;
    const unlinked = result.candidates.find((c) => c.projectId === unlinkedId)!;
    expect(linked.registration).toBe("linked");
    expect(linked.inspectionHandle).toBeUndefined();
    expect(unlinked.registration).toBe("registered-unlinked");
    expect(unlinked.logicalProjectId).toBe("logical-other");
    expect(unlinked.inspectionHandle).toBeUndefined();
  });

  it("refuses unsafe roots, .git internals, symlinks, and persists receipts across restarts", async () => {
    const root = await makeTempDir("pc-unsafe-");
    const homeDir = NodePath.join(root, "home");
    const projectsRoot = NodePath.join(homeDir, "Projects");
    const stateDir = NodePath.join(root, "state");
    await NodeFSP.mkdir(stateDir, { recursive: true });

    const repoDir = NodePath.join(projectsRoot, "safe-app");
    await initGitRepo(repoDir, { remoteUrl: "https://github.com/acme/safe-app.git" });
    const symlinkPath = NodePath.join(projectsRoot, "link-to-safe");
    await NodeFSP.symlink(repoDir, symlinkPath);

    const harness = makeHarness({
      homeDir,
      stateDir,
      searchRoots: [projectsRoot],
    });

    // Suggested paths pointing at .git, home, or symlinks are marked unsafe.
    for (const badPath of [NodePath.join(repoDir, ".git"), homeDir, symlinkPath]) {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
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
        }).pipe(Effect.provide(harness.makeLayer())),
      );
      expect(res.suggestedPath?.status, badPath).toBe("unsafe");
    }

    // Durable receipt survives a fresh ProjectCopies instance (simulating server restart).
    const rtA = ManagedRuntime.make(harness.makeLayer());
    const opId = NodeCrypto.randomUUID();
    let adoptedA: Awaited<
      ReturnType<
        typeof rtA.runPromise<{ readonly projectId: ProjectId; readonly created: boolean }>
      >
    >;
    try {
      const discoveredA = await rtA.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.discover(
            {
              sourceRepositoryIdentity: makeSourceIdentity(
                "github.com/acme/safe-app",
                "https://github.com/acme/safe-app.git",
              ),
            },
            harness.caller,
          );
        }),
      );
      adoptedA = await rtA.runPromise(
        Effect.gen(function* () {
          const copies = yield* ProjectCopies.ProjectCopies;
          return yield* copies.adopt(
            {
              operationId: opId,
              inspectionHandle: discoveredA.candidates[0]!.inspectionHandle!,
              title: "safe-app",
            },
            harness.personAdoptCaller,
          );
        }),
      );
    } finally {
      await rtA.dispose();
    }
    expect(adoptedA.created).toBe(true);
    expect(harness.createdInputs[0]?.untrustedCheckout).toBeUndefined();

    // Verify receipt file was written to stateDir
    const receiptJson = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "project-copies-receipts.json"), "utf8"),
    ) as {
      version: number;
      receipts: Record<string, { projectId: string; canonicalPath: string }>;
    };
    expect(receiptJson.version).toBe(1);
    expect(receiptJson.receipts[opId]?.projectId).toBe(adoptedA.projectId);
    expect(receiptJson.receipts[opId]?.canonicalPath).toBe(repoDir);
  });
});
