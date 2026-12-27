// @effect-diagnostics nodeBuiltinImport:off - disposable real Git fixtures only.
/**
 * Server side of "Run on: add a project to another machine" between two
 * isolated stacks. M4MAX holds the project; MINI is where it is added. Each
 * has its own home, state folder, Git driver, repository service and clone
 * tracker, and a local bare repository stands in for the hosted origin, so
 * nothing reaches the network. Covers MINI's pre-checks (can it read the
 * remote, what is already at the folder) and the clone it then runs. Moving an
 * out-of-sync folder between machines is covered by
 * folderTransfer/twoServer.verify.test.ts.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type OrchestrationProjectShell,
  type Project,
} from "@specweave-studio/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCopies from "../project/ProjectCopies.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceSensitivePaths from "../workspace/WorkspaceSensitivePaths.ts";

const stackLayer = (root: string) =>
  ProjectCloneTracker.layer.pipe(
    Layer.provideMerge(SourceControlRepositoryService.layer),
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => undefined,
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(`${root}/home`, `${root}/state`)),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

/** One machine's server-side stack, built on its own and torn down with the test. */
const machine = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${root}/home`, { recursive: true });
    yield* fs.makeDirectory(`${root}/state`, { recursive: true });
    const context = yield* Layer.build(stackLayer(root));
    return yield* Effect.gen(function* () {
      return {
        config: yield* ServerConfig.ServerConfig,
        tracker: yield* ProjectCloneTracker.ProjectCloneTracker,
        // What `sourceControl.checkRemoteAccess` and `sourceControl.inspectDestination` serve.
        checkRemoteAccess: yield* SourceControlRepositoryService.checkRemoteAccessHandler,
        inspectDestination: yield* SourceControlRepositoryService.inspectDestinationHandler,
      };
    }).pipe(Effect.provideContext(context));
  });

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs
    .makeTempDirectoryScoped({ prefix: "swc-add-to-machine-" })
    .pipe(Effect.flatMap(fs.realPath));
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: base,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
  /** A bare repository with one commit, standing in for a hosted origin. */
  const origin = (name: string, readme: string) =>
    Effect.gen(function* () {
      const seed = `${base}/seed-${name}`;
      yield* fs.makeDirectory(seed, { recursive: true });
      yield* fs.writeFileString(`${seed}/README.md`, readme);
      const bare = `${base}/origins/${name}.git`;
      yield* Effect.sync(() => {
        git(seed, "-c", "init.defaultBranch=main", "init", "-q");
        git(seed, "add", "README.md");
        git(
          seed,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-qm",
          `Seed ${name}`,
        );
        git(base, "clone", "-q", "--bare", seed, bare);
      });
      return bare;
    });
  const app = yield* origin("app", "app\n");
  const other = yield* origin("other", "other\n");
  const m4max = yield* machine(`${base}/m4max`);
  const mini = yield* machine(`${base}/mini`);
  // The project as it lives on the source machine: a checkout of the origin.
  const sourceProject = path.join(m4max.config.cwd, "projects", "app");
  yield* fs.makeDirectory(`${m4max.config.cwd}/projects`, { recursive: true });
  yield* Effect.sync(() => git(base, "clone", "-q", app, sourceProject));
  /** The origin key a local bare repository canonicalizes to: its file URL. */
  const originKey = (bare: string) => decodeURIComponent(NodeURL.pathToFileURL(bare).href);
  return { fs, path, base, git, app, other, m4max, mini, sourceProject, originKey };
});

describe("add a project to another machine, server side", () => {
  it.effect("the destination checks it can read the origin before cloning", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      expect(yield* f.mini.checkRemoteAccess({ remoteUrl: f.app })).toEqual({
        status: "ok",
        detail: null,
      });
      const missing = yield* f.mini.checkRemoteAccess({ remoteUrl: `${f.base}/origins/gone.git` });
      expect(["no-access", "error"]).toContain(missing.status);
      expect(missing.detail).not.toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("the destination classifies what is already at the chosen folder", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const projects = f.path.join(f.mini.config.cwd, "projects");
      yield* f.fs.makeDirectory(projects, { recursive: true });
      const sameClone = f.path.join(projects, "app-existing");
      const otherClone = f.path.join(projects, "other");
      const plain = f.path.join(projects, "notes");
      yield* Effect.sync(() => {
        f.git(f.base, "clone", "-q", f.app, sameClone);
        f.git(f.base, "clone", "-q", f.other, otherClone);
      });
      yield* f.fs.makeDirectory(plain);
      yield* f.fs.writeFileString(`${plain}/todo.txt`, "mine\n");

      const fresh = yield* f.mini.inspectDestination({
        path: `${projects}/app`,
        remoteUrl: f.app,
      });
      expect(fresh).toMatchObject({ state: "missing", sameRepository: false });
      expect(yield* f.mini.inspectDestination({ path: sameClone, remoteUrl: f.app })).toMatchObject(
        {
          state: "repository",
          originKey: f.originKey(f.app),
          sameRepository: true,
          checkedOut: true,
        },
      );
      expect(
        yield* f.mini.inspectDestination({ path: otherClone, remoteUrl: f.app }),
      ).toMatchObject({
        state: "repository",
        originKey: f.originKey(f.other),
        sameRepository: false,
      });
      expect(yield* f.mini.inspectDestination({ path: plain, remoteUrl: f.app })).toMatchObject({
        state: "not-repository",
        sameRepository: false,
      });
      expect(yield* f.fs.readFileString(`${plain}/todo.txt`)).toBe("mine\n");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("the destination clones into the missing folder with the same origin", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const projectId = ProjectId.make("add-to-machine-app");
      const destination = f.path.join(f.mini.config.cwd, "projects", "app");
      const created: Array<string> = [];
      const cloned: Array<string> = [];
      const clonedDone = yield* Deferred.make<void>();
      const hooks: ProjectCloneTracker.ProjectCloneHooks = {
        createProject: ({ workspaceRoot }) => Effect.sync(() => void created.push(workspaceRoot)),
        onCloned: ({ workspaceRoot }) =>
          Effect.sync(() => void cloned.push(workspaceRoot)).pipe(
            Effect.andThen(Deferred.succeed(clonedDone, undefined)),
            Effect.asVoid,
          ),
      };
      const result = yield* f.mini.tracker.start(
        {
          projectId,
          title: "app",
          createdAt: "2026-10-20T00:00:00.000Z",
          remoteUrl: f.app,
          destinationPath: destination,
        },
        hooks,
      );
      expect(result).toMatchObject({ projectId, cwd: destination, remoteUrl: f.app });
      expect(created).toEqual([destination]);

      yield* Deferred.await(clonedDone).pipe(
        Effect.race(
          f.mini.tracker.stream.pipe(
            Stream.filter((list) =>
              list.some((item) => item.projectId === projectId && item.phase === "failed"),
            ),
            Stream.runHead,
            Effect.asVoid,
          ),
        ),
      );
      expect(yield* f.mini.tracker.get(projectId)).toMatchObject({ phase: "done", error: null });
      expect(cloned).toEqual([destination]);
      // Only MINI ran a clone; M4MAX's tracker never heard of the project.
      expect(yield* f.m4max.tracker.get(projectId)).toBeNull();

      expect(f.git(destination, "remote", "get-url", "origin")).toBe(f.app);
      expect(f.git(destination, "rev-parse", "HEAD")).toBe(f.git(f.app, "rev-parse", "HEAD"));
      expect(f.git(destination, "rev-parse", "HEAD")).toBe(
        f.git(f.sourceProject, "rev-parse", "HEAD"),
      );
      expect(yield* f.fs.readFileString(`${destination}/README.md`)).toBe("app\n");
      expect(
        yield* f.mini.inspectDestination({ path: destination, remoteUrl: f.app }),
      ).toMatchObject({ state: "repository", sameRepository: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const makeMiniCopies = (
    miniHome: string,
    miniState: string,
    searchRoots: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const registered = new Map<
        ProjectId,
        { project: Project; shell: OrchestrationProjectShell }
      >();
      const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
        listShells: () => Effect.succeed([...registered.values()].map((entry) => entry.shell)),
        getById: (id: ProjectId) =>
          Effect.succeed(
            registered.has(id) ? Option.some(registered.get(id)!.project) : Option.none(),
          ),
        create: (input: ProjectService.ProjectCreateInput) =>
          Effect.sync(() => {
            const nowIso = "2026-12-27T00:00:00.000Z";
            const project = {
              id: input.projectId,
              title: input.title,
              workspaceRoot: input.workspaceRoot ?? "",
              scripts: [],
              workspaceSettings: {},
              createdAt: nowIso,
              updatedAt: nowIso,
            } as unknown as Project;
            const shell = {
              id: input.projectId,
              title: input.title,
              workspaceRoot: input.workspaceRoot ?? "",
              scripts: [],
              workspaceSettings: {},
              createdAt: nowIso,
              updatedAt: nowIso,
            } as unknown as OrchestrationProjectShell;
            registered.set(input.projectId, { project, shell });
            return project;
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
        scratchRoot: Effect.succeed(Option.some(`${miniState}/scratch`)),
        namedProjectsRoot: `${miniState}/projects`,
        suggestedProjectsRoot: searchRoots[0],
      } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

      const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
        stateDir: miniState,
        baseDir: miniState,
        secretsDir: `${miniState}/secrets`,
        settingsPath: `${miniState}/settings.json`,
        dbPath: `${miniState}/statev2.sqlite`,
      } as unknown as ServerConfig.ServerConfig["Service"]);

      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({ environmentId: EnvironmentId.make("mini") }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]);

      const sensitiveLayer = Layer.succeed(
        WorkspaceSensitivePaths.SensitivePaths,
        WorkspaceSensitivePaths.makeSensitivePathGuard({
          baseDir: miniState,
          stateDir: miniState,
          secretsDir: `${miniState}/secrets`,
          settingsPath: `${miniState}/settings.json`,
          dbPath: `${miniState}/statev2.sqlite`,
          homeDir: miniHome,
          identityCacheMillis: 0,
        }),
      );

      const copiesLayer = Layer.effect(
        ProjectCopies.ProjectCopies,
        ProjectCopies.make({
          homeDir: miniHome,
          searchRoots,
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
      const ctx = yield* Layer.build(copiesLayer);
      const service = yield* ProjectCopies.ProjectCopies.pipe(Effect.provideContext(ctx));
      const caller: ProjectCopies.ProjectCopiesCaller = { callerKey: "session-1|desktop|owner|" };
      const adoptCaller: ProjectCopies.ProjectCopiesAdoptCaller = {
        ...caller,
        session: { sessionId: "session-1", presence: "person" },
        temporarySessionIdOf: () => Effect.succeed(undefined),
        folderOwnerUntrusted: () => Effect.succeed(false),
      };
      return { service, registered, caller, adoptCaller };
    });

  it.effect(
    "discovers and adopts a dirty existing clone link-only without leaking secrets or touching files (AC-05, AC-06, AC-07)",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const projectsRoot = f.path.join(f.mini.config.cwd, "projects");
        const existingClone = f.path.join(projectsRoot, "app-local");
        yield* f.fs.makeDirectory(projectsRoot, { recursive: true });
        yield* Effect.sync(() => {
          f.git(f.base, "clone", "-q", f.app, existingClone);
          f.git(existingClone, "remote", "set-url", "origin", "https://github.com/acme/app.git");
        });
        // Add uncommitted work and a secret file on MINI: neither may be leaked or modified.
        yield* f.fs.writeFileString(`${existingClone}/README.md`, "mini-local-edits\n");
        yield* f.fs.writeFileString(
          `${existingClone}/.env`,
          "TOP_SECRET_API_KEY=do-not-leak-123\n",
        );

        const { service, registered, caller, adoptCaller } = yield* makeMiniCopies(
          f.mini.config.cwd,
          f.mini.config.stateDir,
          [projectsRoot],
        );

        const sourceRepositoryIdentity = {
          canonicalKey: "github.com/acme/app",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/app.git",
          },
          rootPath: f.sourceProject,
        };

        const discovered = yield* service.discover(
          {
            sourceRepositoryIdentity,
            sourceProjectRelativePath: "",
            suggestedPath: f.path.join(projectsRoot, "app"),
          },
          caller,
        );

        expect(discovered.candidates).toHaveLength(1);
        const found = discovered.candidates[0]!;
        expect(found.canonicalPath).toBe(existingClone);
        expect(found.registration).toBe("unregistered");
        expect(found.confidence).toBe("exact");
        expect(found.repositories[0]?.clean).toBe(false);
        expect(found.repositories[0]?.uncommitted).toBeGreaterThan(0);
        // Secret filenames and values never appear in discovery responses.
        const serialized = JSON.stringify(discovered);
        expect(serialized).not.toContain("TOP_SECRET_API_KEY");
        expect(serialized).not.toContain("do-not-leak-123");

        const adopted = yield* service.adopt(
          {
            operationId: "00000000-0000-4000-8000-000000000101",
            inspectionHandle: found.inspectionHandle!,
            title: "App",
            expectedRevision: found.revision,
          },
          adoptCaller,
        );
        expect(adopted.created).toBe(true);
        expect(adopted.canonicalPath).toBe(existingClone);
        expect(registered.size).toBe(1);

        // Local edits and secrets are completely untouched.
        expect(yield* f.fs.readFileString(`${existingClone}/README.md`)).toBe("mini-local-edits\n");
        expect(yield* f.fs.readFileString(`${existingClone}/.env`)).toBe(
          "TOP_SECRET_API_KEY=do-not-leak-123\n",
        );

        // Idempotent retry returns the exact same projectId without duplicating registration.
        const retried = yield* service.adopt(
          {
            operationId: "00000000-0000-4000-8000-000000000101",
            inspectionHandle: found.inspectionHandle!,
            title: "App",
            expectedRevision: found.revision,
          },
          adoptCaller,
        );
        expect(retried.projectId).toBe(adopted.projectId);
        expect(retried.idempotentRetry).toBe(true);
        expect(registered.size).toBe(1);

        // Subsequent discovery sees the adopted copy as registered-unlinked.
        const after = yield* service.discover(
          {
            sourceRepositoryIdentity,
            sourceProjectRelativePath: "",
            suggestedPath: f.path.join(projectsRoot, "app"),
          },
          caller,
        );
        expect(after.candidates[0]?.registration).toBe("registered-unlinked");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses adoption with drifted when the destination folder changes before apply (AC-09)",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const projectsRoot = f.path.join(f.mini.config.cwd, "projects");
        const existingClone = f.path.join(projectsRoot, "app-drift");
        yield* f.fs.makeDirectory(projectsRoot, { recursive: true });
        yield* Effect.sync(() => {
          f.git(f.base, "clone", "-q", f.app, existingClone);
          f.git(existingClone, "remote", "set-url", "origin", "https://github.com/acme/app.git");
        });

        const { service, registered, caller, adoptCaller } = yield* makeMiniCopies(
          f.mini.config.cwd,
          f.mini.config.stateDir,
          [projectsRoot],
        );

        const discovered = yield* service.discover(
          {
            sourceRepositoryIdentity: {
              canonicalKey: "github.com/acme/app",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/app.git",
              },
              rootPath: f.sourceProject,
            },
            sourceProjectRelativePath: "",
            suggestedPath: f.path.join(projectsRoot, "app"),
          },
          caller,
        );
        expect(discovered.candidates).toHaveLength(1);
        const found = discovered.candidates[0]!;

        // Mutate destination repo state after discovery.
        yield* f.fs.writeFileString(`${existingClone}/README.md`, "changed-after-discover\n");

        const exit = yield* Effect.exit(
          service.adopt(
            {
              operationId: "00000000-0000-4000-8000-000000000102",
              inspectionHandle: found.inspectionHandle!,
              title: "App",
              expectedRevision: found.revision,
            },
            adoptCaller,
          ),
        );
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Cause.squash(exit.cause)).toMatchObject({ code: "drifted" });
        }
        expect(registered.size).toBe(0);
        expect(yield* f.fs.readFileString(`${existingClone}/README.md`)).toBe(
          "changed-after-discover\n",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
