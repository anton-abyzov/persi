import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  type FolderCopyOffer,
  type LogicalProjectMember,
  ProjectLinkError,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  type RepositoryIdentity,
  ThreadId,
} from "@specweave-studio/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as MachineHandoff from "../../../fleet/MachineHandoff.ts";
import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import * as WorkGrants from "../../../fleet/WorkGrants.ts";
import { unscopedGrant, type WorkOrigin } from "../../../fleet/workGrantPolicy.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectLink from "../../../project/ProjectLink.ts";
import { projectFixture } from "../../../project/ProjectWorkspace.testkit.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectWorkspace from "../../../project/ProjectWorkspaceService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { TeamRules, teamRulesOf } from "../../../teamRules/TeamRules.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { credentialHint, destinationFor, folderIn, repositoryNameOf } from "./addToMachine.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const projectId = ProjectId.make("project");
const assistantId = ProjectId.make("assistant");
const callerId = ThreadId.make("coordinator");
const providerInstanceId = ProviderInstanceId.make("codex");
const M1 = { id: "m1", label: "M1", environmentId: EnvironmentId.make("env-m1") };

// A fork: the locator is the upstream, origin is the fork another machine clones.
const forkIdentity = {
  canonicalKey: "github.com/example-upstream/widgets",
  locator: {
    source: "git-remote",
    remoteName: "upstream",
    remoteUrl: "git@github.com:example-upstream/widgets.git",
  },
  origin: {
    canonicalKey: "github.com/example-fork/widgets",
    remoteUrl: "git@github.com:example-fork/widgets.git",
  },
} as unknown as RepositoryIdentity;

interface RemoteCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
}

const setup = (
  options: {
    readonly outsideClient?: boolean;
    readonly clientAccess?: "read-only" | "full-access";
    /** Another machine's work started the calling thread here. */
    readonly origin?: WorkOrigin;
    /** The other machine refuses the clone with this message. */
    readonly cloneFails?: {
      readonly code: OrchestratorMcpFailure["code"];
      readonly message: string;
    };
    /** The other machine runs a version without studio_project_link_accept. */
    readonly noLinkAccept?: boolean;
    /** This machine's project was made by a check. */
    readonly automated?: boolean;
    /** Projects M1 already lists; the project here then has a known place in its repository. */
    readonly m1Projects?: ReadonlyArray<Record<string, unknown>>;
    readonly m1CopyThreads?: ReadonlyArray<Record<string, unknown>>;
    readonly listFails?: boolean;
    readonly sharedHere?: boolean;
    /** M1 runs a build that ignores includeArchived and does not echo it. */
    readonly olderM1?: boolean;
    /** The shared project here already lists a member on M1. */
    readonly m1MemberHere?: boolean;
    /** The project here has no Git remote (or no Git at all). */
    readonly noRemote?: boolean;
    /** M1 runs a version without studio_folder_copy_receive. */
    readonly noFolderCopy?: boolean;
    /** M1 refuses the first link and accepts the next. */
    readonly linkAcceptFailsOnce?: boolean;
    /** An earlier clone is at the destination; with resumeExisting M1 answers this. */
    readonly earlierClone?: "clean" | "dirty" | "older";
    /** M1 would give its coordinator up on a link, so it is never asked to. */
    readonly m1CannotLink?: boolean;
    /** The project's folder sits inside a checkout that does not track it. */
    readonly untracked?: boolean;
    /** The project's folder is a tracked folder below its repository's root. */
    readonly insideRepository?: boolean;
    /** M1 runs a version from before a folder inside a repository could be linked. */
    readonly m1CannotLinkFolders?: boolean;
    /** Where Git says this project's repository is, when its folder is not under it. */
    readonly repositoryRoot?: string;
    /** The default branch of the remote does not hold the folder, or the remote does not answer. */
    readonly defaultBranch?: "lacks-folder" | "unreachable";
    /** The link's own reading of `origin` here, when it is not the URL that is cloned. */
    readonly originKeyHere?: null;
    /** M1 refuses to register the clone. */
    readonly createFails?: boolean;
    /** Other projects here, beside the one the tests add. */
    readonly otherProjects?: ReadonlyArray<ReturnType<typeof projectFixture>>;
    readonly notesHere?: ReadonlyArray<string>;
    /** Memory note names of the copy on M1; "unreadable" for an answer in another shape. */
    readonly m1Notes?: ReadonlyArray<string> | "unreadable";
    /** The calling thread is the personal assistant's, in a project of its own. */
    readonly assistantCaller?: boolean;
    /** Git cannot say whether the project's folder is tracked. */
    readonly gitFails?: boolean;
    /** The project here has no folder. */
    readonly noFolder?: boolean;
  } = {},
) => {
  const caller = {
    id: callerId,
    projectId: options.assistantCaller ? assistantId : projectId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: "active-run",
    archivedAt: null,
    deletedAt: null,
  } as OrchestrationV2ThreadShell;
  const calls: RemoteCall[] = [];
  const handoffCalls: string[] = [];
  let linkAccepts = 0;
  const project = projectFixture(projectId, {
    title: "Widgets",
    workspaceRoot: "/Users/example/Projects/widgets",
    repositoryIdentity: options.noRemote
      ? null
      : ({
          ...forkIdentity,
          rootPath:
            options.repositoryRoot ??
            ((options.untracked ?? options.insideRepository)
              ? "/Users/example/Projects"
              : "/Users/example/Projects/widgets"),
        } as RepositoryIdentity),
    workspaceSettings: {
      ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
      coordinatorThreadId: callerId,
      ...(options.automated ? { origin: "automated" } : {}),
      ...(options.sharedHere
        ? {
            logicalProject: {
              id: "logical:widgets",
              title: "Widgets",
              coordinatorId: "coordinator:logical:widgets",
              members: [
                {
                  environmentId: EnvironmentId.make("env-m4"),
                  projectId,
                  coordinatorThreadId: ThreadId.make(`project-coordinator:${projectId}`),
                },
                ...(options.m1MemberHere
                  ? [
                      {
                        environmentId: EnvironmentId.make("env-m1"),
                        projectId: ProjectId.make("m1-gone"),
                        coordinatorThreadId: ThreadId.make("project-coordinator:m1-gone"),
                      },
                    ]
                  : []),
              ],
            },
          }
        : {}),
    },
  });
  const kept: LogicalProjectMember = {
    environmentId: EnvironmentId.make("env-m4"),
    projectId,
    coordinatorThreadId: ThreadId.make(`project-coordinator:${projectId}`),
  };
  const joined: LogicalProjectMember = {
    environmentId: M1.environmentId,
    projectId: ProjectId.make("remote-widgets"),
    coordinatorThreadId: ThreadId.make("project-coordinator:remote-widgets"),
  };
  const logicalProject = {
    id: "logical:widgets",
    title: "Widgets",
    coordinatorId: "coordinator:logical:widgets",
    members: [kept],
  };
  const linkCalls: Array<{ readonly step: string; readonly input: unknown }> = [];
  const remote: RemoteWorkers.RemoteWorkersShape = {
    ...RemoteWorkers.RemoteWorkers.defaultValue(),
    enabled: true,
    resolveMachine: (target) =>
      target === undefined || target === "local"
        ? Effect.succeed({ kind: "local" })
        : target === "m1" || target === "M1"
          ? Effect.succeed({ kind: "remote", machine: M1 })
          : Effect.fail(
              new OrchestratorMcpFailure({ code: "unknown_machine", message: "No such machine." }),
            ),
    proxy: (input) =>
      Effect.suspend((): Effect.Effect<Record<string, unknown>, OrchestratorMcpFailure> => {
        // What the machine says of itself is asked before a link, and is no step of the work.
        // The search for a copy is recorded only by a test that says what M1 has.
        if (
          input.tool !== "orchestrator_capabilities" &&
          (input.tool !== "studio_project_list" || options.m1Projects !== undefined)
        )
          calls.push({ tool: input.tool, arguments: input.arguments });
        if (input.tool === "studio_project_list")
          return options.listFails
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "M1 is offline.",
                }),
              )
            : Effect.succeed({ projects: options.m1Projects ?? [], nextCursor: null });
        if (input.tool === "studio_thread_list")
          return Effect.succeed({
            projectId: input.arguments.projectId,
            currentThreadId: null,
            threads: options.m1CopyThreads ?? [],
            nextCursor: null,
            total: (options.m1CopyThreads ?? []).length,
            ...(options.olderM1 ? {} : { includeArchived: true }),
          });
        if (input.tool === "studio_project_clone") {
          if (options.earlierClone !== undefined) {
            const resuming = input.arguments.resumeExisting === true;
            if (!resuming || options.earlierClone === "older")
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "M1: Destination path already exists and is not empty.",
                }),
              );
            if (options.earlierClone === "dirty")
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message:
                    "M1: /home/example/Projects/widgets has local changes, so it was left as it is.",
                }),
              );
          }
          if (options.cloneFails !== undefined)
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: options.cloneFails.code,
                message: `M1: ${options.cloneFails.message}`,
              }),
            );
          return Effect.succeed({
            cwd: "/home/example/Projects/widgets",
            remoteUrl: String(input.arguments.remoteUrl),
            repository: null,
            machine: M1,
          });
        }
        if (input.tool === "studio_project_create" && options.createFails)
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: "M1: No." }),
          );
        if (input.tool === "studio_project_create")
          return Effect.succeed({
            ...projectFixture(ProjectId.make("remote-widgets"), {
              title: String(input.arguments.title),
              workspaceRoot: String(input.arguments.workspaceRoot),
            }),
            machine: M1,
          });
        if (input.tool === "studio_project_link_accept") {
          linkAccepts += 1;
          if (options.noLinkAccept || (options.linkAcceptFailsOnce && linkAccepts === 1))
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "M1: Tool studio_project_link_accept not found.",
              }),
            );
          return Effect.succeed({
            operationId: input.arguments.operationId,
            member: joined,
            logicalProject: { ...logicalProject, members: [kept, joined] },
            coordinatorBinding: {
              epoch: 0,
              state: "active",
              operationId: input.arguments.operationId,
            },
            replayed: false,
          });
        }
        if (input.tool === "studio_folder_copy_receive") {
          if (options.noFolderCopy)
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "machine_unsupported",
                message: "M1 needs a newer Persi for this.",
              }),
            );
          const step = input.arguments as {
            action: string;
            targetFolder?: string;
            link?: { operationId: string; logicalProject: unknown };
          };
          if (step.action === "check")
            return Effect.succeed({
              targetFolder: String(step.targetFolder).replace("~", "/home/example"),
            });
          if (step.action === "link")
            return Effect.succeed({
              state: "applied",
              link: {
                operationId: step.link?.operationId,
                member: joined,
                logicalProject: { ...logicalProject, members: [kept, joined] },
                coordinatorBinding: {
                  epoch: 0,
                  state: "active",
                  operationId: step.link?.operationId,
                },
                replayed: false,
              },
            });
          return Effect.succeed({
            state: "applied",
            projectId: "remote-widgets",
            projectFolder: "/home/example/Projects/widgets",
          });
        }
        // The other machine says it keeps its coordinator when a copy there joins a project.
        if (input.tool === "orchestrator_capabilities")
          return Effect.succeed({
            features: {
              equalCoordinators: !options.m1CannotLink,
              ...(options.m1CannotLinkFolders ? {} : { linkRepositoryFolders: true }),
            },
          });
        if (input.tool === "studio_project_memory_list") {
          const names = options.m1Notes ?? [];
          return Effect.succeed(
            names === "unreadable"
              ? { notes: [] }
              : { files: names.map((name) => ({ name })), totalBytes: 0, totalFiles: names.length },
          );
        }
        if (input.tool === "list_scheduled_tasks")
          return Effect.succeed({
            tasks: [
              { scheduledTaskId: "routine-on", title: "Nightly check", enabled: true },
              { scheduledTaskId: "routine-off", title: "Paused check", enabled: false },
            ],
          });
        return Effect.die(`unexpected tool ${input.tool}`);
      }),
  };
  const layerDependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.succeed(RemoteWorkers.RemoteWorkers, remote),
    Layer.succeed(WorkGrants.WorkGrants, {
      ...WorkGrants.WorkGrants.defaultValue(),
      enabled: true,
      originOf: () => Effect.succeed(options.origin),
      forCoordinator: (id) => Effect.succeed(unscopedGrant(id)),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-m4"),
      requestNamespace: "session",
      thread: options.outsideClient
        ? undefined
        : { threadId: callerId, providerSessionId: "session", providerInstanceId },
      client: options.outsideClient
        ? {
            sessionId: "client",
            label: "Outside agent",
            access: options.clientAccess ?? "full-access",
          }
        : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(caller),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(options.noFolder ? { ...project, workspaceRoot: null } : project)
            : id === assistantId
              ? Option.some(
                  projectFixture(assistantId, {
                    workspaceSettings: { ...DEFAULT_PROJECT_WORKSPACE_SETTINGS, kind: "personal" },
                  }),
                )
              : Option.none(),
        ),
      snapshot: Effect.succeed({
        projects: [project, ...(options.otherProjects ?? [])],
        updatedAt: "2026-10-09T00:00:00Z",
      }),
    }),
    Layer.mock(ProjectWorkspace.ProjectWorkspaceService)({
      readWorkspace: () =>
        Effect.succeed({
          memory: { files: (options.notesHere ?? []).map((name) => ({ name })), totalBytes: 0 },
        } as never),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
    Layer.mock(ProjectLink.ProjectLink)({
      fingerprint: () =>
        Effect.succeed({
          workspaceRoot: "/Users/example/Projects/widgets",
          fingerprint: {
            root: "repository" as const,
            repositories: [
              {
                path: "",
                originKey:
                  options.originKeyHere === null ? null : "github.com/example-fork/widgets",
                worktrees: 0,
              },
            ],
            skippedLinks: 0,
            truncated: false,
          },
        }),
      prepare: (input) => {
        linkCalls.push({ step: "prepare", input });
        return Effect.succeed({
          operationId: input.operationId,
          kept,
          logicalProject,
          coordinatorBinding: { epoch: 0, state: "active" as const },
          fingerprint: {
            root: "repository" as const,
            repositories: [],
            skippedLinks: 0,
            truncated: false,
          },
          adopted: false,
        });
      },
      accept: () => Effect.fail(new ProjectLinkError({ code: "invalid" })),
      commit: (input) => {
        linkCalls.push({ step: "commit", input });
        return Effect.succeed({
          operationId: input.operationId,
          logicalProject: { ...logicalProject, members: [kept, input.joining] },
          notesWritten: 0,
          replayed: false,
        });
      },
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      execute: ({ args }) => {
        if (options.gitFails) return Effect.fail(new Error("Git failed.") as never);
        return Effect.succeed({
          exitCode: 0,
          stdout: args.includes("ls-remote")
            ? options.defaultBranch === "unreachable"
              ? ""
              : `${"a".repeat(40)}\tHEAD\n`
            : args.includes("ls-tree")
              ? options.defaultBranch === "lacks-folder"
                ? ""
                : `040000 tree ${"b".repeat(40)}\twidgets\n`
              : options.untracked
                ? ""
                : "README.md\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        } as never);
      },
    }),
    Layer.succeed(TeamRules, teamRulesOf({ status: "none" })),
    Layer.mock(MachineHandoff.MachineHandoff)({
      copyOffer: (input) => {
        handoffCalls.push(`offer:${input.mode}:${input.destinationEnvironmentId}`);
        return Effect.succeed({
          operationId: input.operationId,
          sourceEnvironmentId: EnvironmentId.make("env-m4"),
          sourceProjectId: projectId,
          sourceUrl: "https://m4.example.test",
          sourceMachine: "M4",
          token: "token",
          title: "Widgets",
          mode: "copy-only",
          status: {
            operationId: input.operationId,
            projectId,
            mode: "copy-only",
            state: "scanned",
            summary: {
              totals: {
                repository: { files: 0, bytes: 0 },
                tracked: { files: 0, bytes: 0 },
                untracked: { files: 4, bytes: 400 },
                ignoredData: { files: 0, bytes: 0 },
                rebuildable: { files: 0, bytes: 0 },
                secret: { files: 1, bytes: 10 },
              },
              repositories: [],
              secretFiles: [{ path: ".env", size: 10 }],
              linksOutside: 0,
              warnings: [],
            },
            error: null,
            releaseReason: null,
          },
        } as FolderCopyOffer);
      },
      copySourceCancel: (input) => {
        handoffCalls.push(`cancel:${input.operationId}`);
        return Effect.die("not cancelled in these tests");
      },
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    NodeServices.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "studio-add-to-machine-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const call = (tool: string, params: Record<string, unknown>) =>
    ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
      Effect.flatMap((toolkit) =>
        toolkit
          .handle(tool as "studio_project_add_to_machine", params as never)
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies)),
      ),
      Effect.map((results) => results.at(-1)?.result as unknown as Record<string, unknown>),
    );
  const add = (params: Record<string, unknown>) => call("studio_project_add_to_machine", params);
  return { add, call, calls, handoffCalls, linkCalls, joined };
};

describe("studio_project_add_to_machine", () => {
  it.effect("clones a project's fork there, registers it and says how to launch", () => {
    const { add, calls } = setup();
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId, branch: "feature/login" });
      expect(calls).toEqual([
        {
          tool: "studio_project_clone",
          arguments: {
            remoteUrl: "git@github.com:example-fork/widgets.git",
            destinationPath: "~/Projects/widgets",
          },
        },
        {
          tool: "studio_project_create",
          arguments: { title: "Widgets", workspaceRoot: "/home/example/Projects/widgets" },
        },
        {
          tool: "studio_project_link_accept",
          arguments: expect.objectContaining({
            projectId: "remote-widgets",
            logicalProject: expect.objectContaining({ id: "logical:widgets" }),
          }),
        },
      ]);
      expect(result).toMatchObject({
        machine: M1,
        projectId: "remote-widgets",
        title: "Widgets",
        workspaceRoot: "/home/example/Projects/widgets",
        remoteUrl: "git@github.com:example-fork/widgets.git",
        branch: "feature/login",
        linked: true,
      });
      expect(String(result.next)).toContain('machineProjectId:"remote-widgets"');
      expect(String(result.next)).toContain('baseRef:"feature/login"');
    });
  });

  it.effect("links the copy to the project here, so both machines list it once", () => {
    const { add, calls, linkCalls, joined } = setup();
    return Effect.gen(function* () {
      yield* add({ machine: "M1", projectId });
      const operationId = (calls[2]?.arguments as { operationId: string }).operationId;
      expect(linkCalls).toEqual([
        {
          step: "prepare",
          input: {
            operationId,
            projectId,
            equalCoordinators: true,
            joining: {
              environmentId: M1.environmentId,
              projectId: "remote-widgets",
              coordinatorThreadId: "project-coordinator:remote-widgets",
            },
          },
        },
        { step: "commit", input: { operationId, projectId, joining: joined, notes: [] } },
      ]);
    });
  });

  it.effect("keeps the copy and fails with how to link it when that machine cannot", () => {
    const { add, calls, linkCalls } = setup({ noLinkAccept: true });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      // A launch there would be refused, so this is a failure with no launch instruction.
      expect(result).toMatchObject({ code: "project_unavailable_on_machine" });
      expect(String(result.message)).toContain("remote-widgets");
      expect(String(result.message)).toContain("/home/example/Projects/widgets");
      expect(String(result.message)).toContain("Tool studio_project_link_accept not found");
      expect(String(result.message)).toContain("Link…");
      expect(String(result.message)).not.toContain("studio_thread_launch");
      expect(String(result.message)).not.toContain("studio_project_add_to_machine");
      // The link is tried once more before giving up; the copy is never cloned again.
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "prepare"]);
      expect(calls.filter((entry) => entry.tool === "studio_project_clone")).toHaveLength(1);
    });
  });

  it.effect("tries the link once more and launches when it takes", () => {
    const { add, linkCalls } = setup({ linkAcceptFailsOnce: true });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(result).toMatchObject({ projectId: "remote-widgets", linked: true });
      expect(String(result.next)).toContain('machineProjectId:"remote-widgets"');
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "prepare", "commit"]);
    });
  });

  it.effect("registers and links a clean clone an earlier call left there", () => {
    const { add, calls } = setup({ earlierClone: "clean" });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_clone",
        "studio_project_clone",
        "studio_project_create",
        "studio_project_link_accept",
      ]);
      expect(calls[0]?.arguments.resumeExisting).toBeUndefined();
      expect(calls[1]?.arguments).toMatchObject({
        destinationPath: "~/Projects/widgets",
        resumeExisting: true,
      });
      expect(result).toMatchObject({ projectId: "remote-widgets", linked: true });
    });
  });

  it.effect("still refuses a folder there with local changes, and an older M1", () => {
    const dirty = setup({ earlierClone: "dirty" });
    const older = setup({ earlierClone: "older" });
    return Effect.gen(function* () {
      const refused = yield* dirty.add({ machine: "M1", projectId });
      expect(refused).toMatchObject({ code: "orchestration_error" });
      expect(String(refused.message)).toContain("has local changes");
      expect(dirty.calls.map((entry) => entry.tool)).toEqual([
        "studio_project_clone",
        "studio_project_clone",
      ]);
      const old = yield* older.add({ machine: "M1", projectId });
      expect(String(old.message)).toBe("M1: Destination path already exists and is not empty.");
      expect(older.calls.map((entry) => entry.tool)).not.toContain("studio_project_create");
    });
  });

  it.effect("registers a copy of a check's project as automated there", () => {
    const { add, calls } = setup({ automated: true });
    return Effect.gen(function* () {
      yield* add({ machine: "M1", projectId });
      expect(calls[1]).toEqual({
        tool: "studio_project_create",
        arguments: {
          title: "Widgets",
          workspaceRoot: "/home/example/Projects/widgets",
          origin: "automated",
        },
      });
    });
  });

  it.effect("links only for another machine's work, never for an agent here", () => {
    const { call } = setup();
    const relayed = setup({
      origin: {
        coordinatorEnvironmentId: EnvironmentId.make("env-m3"),
        path: [EnvironmentId.make("env-m3")],
        hops: 1,
      } as unknown as WorkOrigin,
    });
    return Effect.gen(function* () {
      const params = {
        operationId: "00000000-0000-4000-8000-000000000000",
        projectId: "remote-widgets",
        kept: {
          environmentId: "env-m4",
          projectId: "project",
          coordinatorThreadId: "project-coordinator:project",
        },
        logicalProject: {
          id: "logical:widgets",
          title: "Widgets",
          coordinatorId: "coordinator:logical:widgets",
          members: [],
        },
        coordinatorBinding: { epoch: 0, state: "active" },
        keptFingerprint: {
          root: "repository",
          repositories: [],
          skippedLinks: 0,
          truncated: false,
        },
      };
      expect(yield* call("studio_project_link_accept", params)).toMatchObject({
        code: "capability_denied",
      });
      // An agent that other machine's work started here is refused too.
      expect(yield* relayed.call("studio_project_link_accept", params)).toMatchObject({
        code: "capability_denied",
      });
    });
  });

  it.effect("clones a URL for an outside client, with its protocol and folder", () => {
    const { add, calls } = setup({ outsideClient: true });
    return Effect.gen(function* () {
      const result = yield* add({
        machine: "m1",
        cloneUrl: "https://github.com/example/gadgets.git",
        protocol: "https",
      });
      expect(calls[0]).toEqual({
        tool: "studio_project_clone",
        arguments: {
          remoteUrl: "https://github.com/example/gadgets.git",
          destinationPath: "~/gadgets",
          protocol: "https",
        },
      });
      expect(calls[1]?.arguments).toMatchObject({ title: "gadgets" });
      expect(result).toMatchObject({ projectId: "remote-widgets" });
    });
  });

  it.effect("adds git's credential hint when the machine cannot authenticate", () => {
    const { add, calls } = setup({
      cloneFails: {
        code: "orchestration_error",
        message:
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      },
    });
    return Effect.gen(function* () {
      const refused = yield* add({ machine: "M1", projectId });
      expect(refused).toMatchObject({ code: "orchestration_error" });
      expect(String(refused.message)).toContain("gh auth setup-git");
      expect(String(refused.message)).toContain(credentialHint("M1"));
      // Nothing is registered after a failed clone.
      expect(calls.map((call) => call.tool)).toEqual(["studio_project_clone"]);
    });
  });

  it.effect("passes the machine's grant refusal through, marked final once", () => {
    const message =
      "M1: This machine lets M4's work use only some of its projects, so it cannot clone repositories here.";
    const { add } = setup({
      cloneFails: { code: "outside_grant_scope", message: message.slice(4) },
    });
    return Effect.gen(function* () {
      const refused = yield* add({ machine: "M1", projectId });
      expect(refused).toMatchObject({
        code: "outside_grant_scope",
        message: `${message} Do not retry this call.`,
      });
    });
  });

  it.effect("refuses this machine, both or neither source, and unknown projects", () => {
    const { add, calls } = setup();
    return Effect.gen(function* () {
      expect(yield* add({ machine: "local", projectId })).toMatchObject({
        code: "invalid_request",
      });
      expect(
        yield* add({ machine: "M1", projectId, cloneUrl: "https://github.com/example/x.git" }),
      ).toMatchObject({ code: "invalid_request" });
      expect(yield* add({ machine: "M1" })).toMatchObject({ code: "invalid_request" });
      expect(yield* add({ machine: "M1", projectId: ProjectId.make("missing") })).toMatchObject({
        code: "invalid_request",
        message: "The project was not found.",
      });
      expect(calls).toEqual([]);
    });
  });

  it.effect("refuses read-only clients and work another machine started here", () => {
    const readOnly = setup({ outsideClient: true, clientAccess: "read-only" });
    const relayed = setup({
      origin: {
        coordinatorEnvironmentId: EnvironmentId.make("env-m3"),
        path: [EnvironmentId.make("env-m3")],
        hops: 1,
      } as unknown as WorkOrigin,
    });
    return Effect.gen(function* () {
      expect(yield* readOnly.add({ machine: "M1", projectId })).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* relayed.add({ machine: "M1", projectId })).toMatchObject({
        code: "capability_denied",
      });
      expect([...readOnly.calls, ...relayed.calls]).toEqual([]);
    });
  });
});

describe("studio_project_add_to_machine without a Git remote", () => {
  it.effect("copies the folder there, links it and lists the secrets left here", () => {
    const { add, calls, handoffCalls, linkCalls } = setup({ noRemote: true });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => `${entry.tool}:${String(entry.arguments.action)}`)).toEqual([
        "studio_folder_copy_receive:check",
        "studio_folder_copy_receive:start",
        "studio_folder_copy_receive:link",
      ]);
      expect(calls[0]?.arguments).toEqual({ action: "check", targetFolder: "~/Projects/widgets" });
      expect(calls[1]?.arguments).toMatchObject({
        start: {
          targetFolder: "/home/example/Projects/widgets",
          mode: "copy-only",
          selection: ["repository", "tracked", "untracked", "ignoredData"],
        },
      });
      expect(handoffCalls).toEqual(["offer:copy-only:env-m1"]);
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "commit"]);
      expect(result).toMatchObject({
        machine: M1,
        projectId: "remote-widgets",
        workspaceRoot: "/home/example/Projects/widgets",
        copied: true,
        linked: true,
        leftOut: { files: 1, secretFiles: [".env"], rebuildableFolders: 0 },
      });
      expect(result.remoteUrl).toBeUndefined();
      expect(String(result.next)).toContain('machineProjectId:"remote-widgets"');
      expect(String(result.next)).toContain("studio_file_transfer");
      expect(String(result.next)).toContain(".env");
    });
  });

  it.effect("tells the agent to update Persi there when M1 cannot receive a copy", () => {
    const { add, handoffCalls } = setup({ noRemote: true, noFolderCopy: true });
    return Effect.gen(function* () {
      const refused = yield* add({ machine: "M1", projectId });
      expect(refused).toMatchObject({ code: "machine_unsupported" });
      expect(String(refused.message)).toContain("Update Persi on M1");
      expect(String(refused.message)).not.toContain("cloneUrl");
      expect(handoffCalls).toEqual([]);
    });
  });
});

describe("add-to-machine helpers", () => {
  it("mirrors the folder relative to home, else uses its name under home", () => {
    expect(destinationFor("/Users/example/Projects/widgets/")).toBe("~/Projects/widgets");
    expect(destinationFor("/home/example/code/app")).toBe("~/code/app");
    expect(destinationFor("/srv/repos/app")).toBe("~/app");
    expect(destinationFor("~/work/app")).toBe("~/work/app");
  });

  it("names the repository from any clone URL form", () => {
    expect(repositoryNameOf("git@github.com:example/widgets.git")).toBe("widgets");
    expect(repositoryNameOf("https://github.com/example/widgets")).toBe("widgets");
    expect(repositoryNameOf("ssh://git@host:2222/example/widgets.git/")).toBe("widgets");
  });

  const m1Widgets = (id: string) =>
    projectFixture(ProjectId.make(id), {
      title: "widgets",
      workspaceRoot: "/home/example/Projects/widgets",
      repositoryIdentity: {
        ...forkIdentity,
        rootPath: "/home/example/Projects/widgets",
      } as RepositoryIdentity,
    });

  it.effect("links the repository M1 already has instead of cloning a second copy", () => {
    const { add, calls, linkCalls } = setup({ m1Projects: [m1Widgets("m1-widgets")] });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_thread_list",
        "studio_project_memory_list",
        "studio_project_link_accept",
      ]);
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "commit"]);
      expect(result).toMatchObject({
        projectId: "m1-widgets",
        workspaceRoot: "/home/example/Projects/widgets",
        linked: true,
        existingCopy: true,
      });
      expect(String(result.next)).toContain('machineProjectId:"m1-widgets"');
    });
  });

  it.effect("leaves a copy with threads of its own for the person to link", () => {
    const { add, calls, linkCalls } = setup({
      m1Projects: [m1Widgets("m1-widgets")],
      m1CopyThreads: [{ threadId: "thread-on-m1" }],
    });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_thread_list",
        "studio_project_memory_list",
      ]);
      expect(calls[1]?.arguments).toMatchObject({
        projectId: "m1-widgets",
        includeArchived: true,
        includeSubagents: true,
      });
      expect(linkCalls).toEqual([]);
      expect(result).toMatchObject({ code: "project_unavailable_on_machine" });
      expect(String(result.message)).toContain("m1-widgets");
      expect(String(result.message)).toContain("threads of its own");
      expect(String(result.message)).toContain("Link…");
      expect(String(result.message)).toContain('linkExisting:"m1-widgets"');
      expect(String(result.message)).not.toContain("coordinator");
      expect(String(result.message)).not.toContain("studio_thread_launch");
    });
  });

  it.effect("leaves a copy with notes, a goal or instructions of its own, or unread ones", () => {
    const withSettings = (settings: Record<string, unknown>) => ({
      ...m1Widgets("m1-widgets"),
      workspaceSettings: { ...DEFAULT_PROJECT_WORKSPACE_SETTINGS, ...settings },
    });
    const plain = [m1Widgets("m1-widgets")];
    const cases = [
      [{ m1Projects: plain, m1Notes: ["repositories.md", "plan.md"] }, "memory notes of its own"],
      [{ m1Projects: plain, m1Notes: "unreadable" }, "memory notes could not be read"],
      [{ m1Projects: [withSettings({ goal: "Ship it" })] }, "a goal of its own"],
      [{ m1Projects: [withSettings({ instructions: "Use tabs" })] }, "instructions of its own"],
    ] as const;
    const machineNoteOnly = setup({ m1Projects: plain, m1Notes: ["repositories.md"] });
    return Effect.gen(function* () {
      for (const [options, reason] of cases) {
        const { add, calls, linkCalls } = setup(options);
        const refused = yield* add({ machine: "M1", projectId });
        expect(refused).toMatchObject({ code: "project_unavailable_on_machine" });
        expect(String(refused.message)).toContain(reason);
        expect(String(refused.message)).toContain('linkExisting:"m1-widgets"');
        expect(linkCalls).toEqual([]);
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_clone");
      }
      expect(yield* machineNoteOnly.add({ machine: "M1", projectId })).toMatchObject({
        projectId: "m1-widgets",
        linked: true,
      });
    });
  });

  it.effect("asks about a copy whose place in the repository is unknown", () => {
    const { rootPath: _unknown, ...noRoot } = m1Widgets("m1-widgets").repositoryIdentity!;
    const m1Projects = [{ ...m1Widgets("m1-widgets"), repositoryIdentity: noRoot }];
    const asked = setup({ m1Projects });
    const named = setup({ m1Projects });
    return Effect.gen(function* () {
      const refused = yield* asked.add({ machine: "M1", projectId });
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect(String(refused.message)).toContain("m1-widgets");
      expect(String(refused.message)).toContain("linkExisting");
      expect(asked.calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
      expect(
        yield* named.add({ machine: "M1", projectId, linkExisting: "m1-widgets" }),
      ).toMatchObject({ projectId: "m1-widgets", linked: true });
    });
  });

  it.effect("clones no URL that M1 already has as a project, even with no project here", () => {
    const params = {
      machine: "M1",
      cloneUrl: "https://github.com/example/gadgets.git",
      destinationPath: "~/gadgets-2",
    };
    const gadgets = (workspaceRoot: string, rootPath?: string) =>
      projectFixture(ProjectId.make("m1-gadgets"), {
        workspaceRoot,
        repositoryIdentity: {
          canonicalKey: "github.com/example/gadgets",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/gadgets.git",
          },
          ...(rootPath === undefined ? {} : { rootPath }),
        },
      });
    const root = gadgets("/srv/gadgets", "/srv/gadgets");
    const cases = [
      [{ m1Projects: [root] }, 'machineProjectId:"m1-gadgets"'],
      [{ m1Projects: [gadgets("/srv/gadgets")] }, 'machineProjectId:"m1-gadgets"'],
      [{ m1Projects: [], listFails: true }, "M1 is offline."],
    ] as const;
    const separate = setup({ m1Projects: [root] });
    const folderOfIt = setup({ m1Projects: [gadgets("/srv/gadgets/docs", "/srv/gadgets")] });
    return Effect.gen(function* () {
      for (const [options, reason] of cases) {
        const { add, calls } = setup(options);
        const refused = yield* add(params);
        expect(refused).toMatchObject({ code: "invalid_request" });
        expect(String(refused.message)).toContain(reason);
        expect(String(refused.message)).toContain("separate:true");
        expect(calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
      }
      expect(yield* separate.add({ ...params, separate: true })).toMatchObject({ separate: true });
      expect(yield* folderOfIt.add(params)).toMatchObject({ projectId: "remote-widgets" });
    });
  });

  it.effect("never lets the personal assistant change the machines of another project", () => {
    const cloneUrl = "https://github.com/example-fork/widgets";
    const cases = [
      [{ m1Projects: [] }, { projectId }],
      [{ m1Projects: [m1Widgets("m1-widgets")] }, { projectId }],
      [{ m1Projects: [] }, { cloneUrl }],
      [{ noRemote: true }, { projectId }],
      [{ noFolder: true }, { projectId }],
    ] as const;
    const own = setup({ assistantCaller: true });
    return Effect.gen(function* () {
      for (const [options, params] of cases) {
        const world = setup({ ...options, assistantCaller: true });
        const refused = yield* world.add({ machine: "M1", ...params });
        expect(refused).toMatchObject({ code: "capability_denied" });
        expect([...world.calls, ...world.handoffCalls, ...world.linkCalls]).toEqual([]);
      }
      expect(
        yield* own.add({
          machine: "M1",
          cloneUrl: "https://github.com/example/gadgets",
          separate: true,
        }),
      ).toMatchObject({ separate: true });
    });
  });

  it.effect("adds nothing when Git cannot say whether the folder is tracked", () => {
    const { add, calls, handoffCalls } = setup({
      insideRepository: true,
      gitFails: true,
      m1Projects: [],
    });
    return Effect.gen(function* () {
      const refused = yield* add({ machine: "M1", projectId });
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect(String(refused.message)).toContain("could not be checked. Nothing was added there.");
      expect([...calls, ...handoffCalls]).toEqual([]);
    });
  });

  it.effect("links a copy with threads the caller names, and lists its routines", () => {
    const { add, calls, linkCalls } = setup({
      m1Projects: [m1Widgets("m1-widgets"), m1Widgets("m1-other")],
      m1CopyThreads: [{ threadId: "thread-on-m1" }],
      notesHere: ["here.md"],
      m1Notes: ["there.md"],
    });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId, linkExisting: "m1-widgets" });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_project_memory_list",
        "studio_project_link_accept",
        "list_scheduled_tasks",
      ]);
      expect(calls[2]?.arguments).toMatchObject({ projectId: "m1-widgets" });
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "commit"]);
      expect(result).toMatchObject({
        projectId: "m1-widgets",
        linked: true,
        existingCopy: true,
        routines: [{ id: "routine-on", title: "Nightly check" }],
      });
    });
  });

  it.effect("changes nothing when the named copy shares a note, hides them, or is no copy", () => {
    const sharedNote = setup({
      m1Projects: [m1Widgets("m1-widgets")],
      notesHere: ["MEMORY.md", "here.md"],
      m1Notes: ["MEMORY.md"],
    });
    const unreadable = setup({ m1Projects: [m1Widgets("m1-widgets")], m1Notes: "unreadable" });
    const otherRepository = setup({
      m1Projects: [{ ...m1Widgets("m1-widgets"), repositoryIdentity: null }],
    });
    return Effect.gen(function* () {
      const params = { machine: "M1", projectId, linkExisting: "m1-widgets" };
      const refused = yield* sharedNote.add(params);
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect(String(refused.message)).toContain("MEMORY.md");
      expect(String(refused.message)).not.toContain("here.md");
      expect(String(refused.message)).toContain("Link…");
      expect(yield* unreadable.add(params)).toMatchObject({ code: "invalid_request" });
      const other = yield* otherRepository.add(params);
      expect(String(other.message)).toContain("not a checkout of the same repository");
      for (const { calls, linkCalls } of [sharedNote, unreadable, otherRepository]) {
        expect(linkCalls).toEqual([]);
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_link_accept");
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_clone");
      }
    });
  });

  it.effect("adds nothing to a machine that cannot link", () => {
    const { add, calls } = setup({ m1Projects: [], m1CannotLink: true });
    const folder = setup({ noRemote: true, m1CannotLink: true });
    return Effect.gen(function* () {
      const refused = yield* add({ machine: "M1", projectId });
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: "Update Persi on M1 to link projects. Nothing was added there.",
      });
      expect(calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
      expect(yield* folder.add({ machine: "M1", projectId })).toMatchObject({
        code: "invalid_request",
      });
      expect([...folder.calls, ...folder.handoffCalls]).toEqual([]);
    });
  });

  it.effect("copies a folder its repository does not track, never that repository", () => {
    // M1 has the surrounding repository at the same place: still not a copy of this folder.
    const { add, calls } = setup({
      untracked: true,
      m1Projects: [
        projectFixture(ProjectId.make("m1-widgets"), {
          workspaceRoot: "/home/example/Projects/widgets",
          repositoryIdentity: {
            ...forkIdentity,
            rootPath: "/home/example/Projects",
          } as RepositoryIdentity,
        }),
      ],
    });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_folder_copy_receive",
        "studio_folder_copy_receive",
        "studio_folder_copy_receive",
      ]);
      expect(result).toMatchObject({ projectId: "remote-widgets", copied: true, linked: true });
    });
  });

  it.effect("adds a cloneUrl as the one project here of that repository", () => {
    const cloneUrl = "https://github.com/Example-Fork/widgets";
    const one = setup({ m1Projects: [m1Widgets("m1-widgets")] });
    const several = setup({
      m1Projects: [],
      otherProjects: [
        projectFixture(ProjectId.make("second"), {
          title: "Widgets again",
          workspaceRoot: "/Users/example/widgets-2",
          repositoryIdentity: {
            ...forkIdentity,
            rootPath: "/Users/example/widgets-2",
          } as RepositoryIdentity,
        }),
      ],
    });
    const unplaced = setup({
      m1Projects: [],
      otherProjects: [
        projectFixture(ProjectId.make("second"), {
          workspaceRoot: "/Users/example/widgets-2",
          repositoryIdentity: forkIdentity,
        }),
      ],
    });
    const separate = setup({ m1Projects: [m1Widgets("m1-widgets")] });
    return Effect.gen(function* () {
      // One checkout here, and a project that may be another: neither is guessed.
      const ambiguous = yield* unplaced.add({ machine: "M1", cloneUrl });
      expect(ambiguous).toMatchObject({ code: "invalid_request" });
      expect(String(ambiguous.message)).toContain("(second,");
      expect(String(ambiguous.message)).toContain(`(${projectId},`);
      expect(unplaced.calls).toEqual([]);
      expect(yield* one.add({ machine: "M1", cloneUrl })).toMatchObject({
        projectId: "m1-widgets",
        linked: true,
        linkedTo: projectId,
      });
      const refused = yield* several.add({ machine: "M1", cloneUrl });
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect(String(refused.message)).toContain("second");
      expect(String(refused.message)).toContain("separate:true");
      expect(several.calls).toEqual([]);
      expect(yield* separate.add({ machine: "M1", cloneUrl, separate: true })).toMatchObject({
        projectId: "remote-widgets",
        linked: false,
        separate: true,
      });
      expect(separate.calls.map((entry) => entry.tool)).toEqual([
        "studio_project_clone",
        "studio_project_create",
      ]);
      expect(separate.linkCalls).toEqual([]);
    });
  });

  it.effect("reports a failed search for a copy instead of cloning a second one", () => {
    const { add, calls } = setup({ m1Projects: [], listFails: true });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(String(result.message)).toContain("M1 is offline.");
      expect(calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
    });
  });

  it.effect("finishes a link whose last step here did not run", () => {
    const halfLinked = projectFixture(ProjectId.make("m1-widgets"), {
      title: "widgets",
      workspaceRoot: "/home/example/Projects/widgets",
      workspaceSettings: {
        ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
        logicalProject: {
          id: "logical:widgets",
          title: "Widgets",
          coordinatorId: "coordinator:logical:widgets",
          members: [
            {
              environmentId: EnvironmentId.make("env-m4"),
              projectId,
              coordinatorThreadId: ThreadId.make(`project-coordinator:${projectId}`),
            },
            {
              environmentId: M1.environmentId,
              projectId: ProjectId.make("m1-widgets"),
              coordinatorThreadId: ThreadId.make("project-coordinator:m1-widgets"),
            },
          ],
        },
      },
    });
    const { add, calls, linkCalls } = setup({
      m1Projects: [halfLinked],
      m1CopyThreads: [{ threadId: "thread-on-m1" }],
      sharedHere: true,
    });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_project_link_accept",
      ]);
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "commit"]);
      expect(result).toMatchObject({ projectId: "m1-widgets", linked: true, existingCopy: true });
    });
  });

  it.effect("never links a copy someone unlinked, nor one an older M1 cannot vouch for", () => {
    const unlinked = setup({
      m1Projects: [
        {
          ...m1Widgets("m1-widgets"),
          workspaceSettings: {
            ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
            coordinatorBinding: { epoch: 0, state: "active", operationId: "unlink-1" },
          },
        },
      ],
    });
    const older = setup({ m1Projects: [m1Widgets("m1-widgets")], olderM1: true });
    return Effect.gen(function* () {
      yield* unlinked.add({ machine: "M1", projectId });
      // It clones a fresh copy and links that one; the unlinked copy stays as it is.
      expect(unlinked.calls.map((entry) => entry.tool)).toContain("studio_project_clone");
      expect(
        unlinked.calls.filter(
          (entry) =>
            entry.tool === "studio_project_link_accept" &&
            entry.arguments.projectId === "m1-widgets",
        ),
      ).toEqual([]);
      const result = yield* older.add({ machine: "M1", projectId });
      expect(older.linkCalls).toEqual([]);
      expect(result).toMatchObject({ code: "project_unavailable_on_machine" });
      expect(String(result.message)).toContain("m1-widgets");
      expect(String(result.message)).toContain("Link…");
    });
  });

  it.effect("refuses to add another copy where this project already names one", () => {
    const { add, calls } = setup({
      m1Projects: [m1Widgets("m1-widgets")],
      sharedHere: true,
      m1MemberHere: true,
    });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(String(result.message)).toContain("m1-gone");
      expect(calls).toEqual([]);
    });
  });

  it.effect("asks which copy to link when M1 has several, and clones none", () => {
    const { add, calls } = setup({ m1Projects: [m1Widgets("m1-a"), m1Widgets("m1-b")] });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(String(result.message)).toContain("m1-a");
      expect(String(result.message)).toContain("destinationPath");
      expect(calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
    });
  });

  it.effect("still clones when M1 has no copy of the repository", () => {
    const { add, calls } = setup({ m1Projects: [] });
    return Effect.gen(function* () {
      yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_project_clone",
        "studio_project_create",
        "studio_project_link_accept",
      ]);
    });
  });

  it.effect("makes no second copy for destinationPath where this project already has one", () => {
    const linked = setup({
      m1Projects: [m1Widgets("m1-widgets")],
      sharedHere: true,
      m1MemberHere: true,
    });
    const unlinked = setup({
      m1Projects: [m1Widgets("m1-widgets")],
      m1CopyThreads: [{ id: "thread-1" }],
    });
    return Effect.gen(function* () {
      for (const [{ add, calls }, way] of [
        [linked, "separate:true"],
        [unlinked, "linkExisting"],
      ] as const) {
        const result = yield* add({ machine: "M1", projectId, destinationPath: "~/widgets-2" });
        expect(String(result.message)).toContain(way);
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_clone");
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_create");
      }
    });
  });

  it.effect("clones the repository for a folder inside it, and links that folder there", () => {
    const { add, calls, linkCalls } = setup({ insideRepository: true, m1Projects: [] });
    return Effect.gen(function* () {
      const result = yield* add({ machine: "M1", projectId });
      expect(calls.map((entry) => entry.tool)).toEqual([
        "studio_project_list",
        "studio_project_clone",
        "studio_project_create",
        "studio_project_link_accept",
      ]);
      // The clone is the repository; the project there is the folder in it.
      expect(calls[1]?.arguments).toMatchObject({ destinationPath: "~/Projects" });
      expect(calls[2]?.arguments).toMatchObject({
        workspaceRoot: "/home/example/Projects/widgets/widgets",
      });
      expect(linkCalls.map((entry) => entry.step)).toEqual(["prepare", "commit"]);
      expect(result).toMatchObject({ projectId: "remote-widgets", linked: true });
    });
  });

  it.effect("clones nothing it could not register or link there", () => {
    const cases = [
      [{ insideRepository: true, defaultBranch: "lacks-folder" }, "Push widgets to the default"],
      [{ insideRepository: true, defaultBranch: "unreachable" }, "could not be checked"],
      [{ repositoryRoot: "/srv/checkout" }, "could not be read"],
      [{ originKeyHere: null }, "set origin to that URL"],
    ] as const;
    return Effect.gen(function* () {
      for (const [options, reason] of cases) {
        const { add, calls, linkCalls } = setup({ ...options, m1Projects: [] });
        const refused = yield* add({ machine: "M1", projectId });
        expect(refused).toMatchObject({ code: "invalid_request" });
        expect(String(refused.message)).toContain("Nothing was added there.");
        expect(String(refused.message)).toContain(reason);
        expect(calls.map((entry) => entry.tool)).not.toContain("studio_project_clone");
        expect(linkCalls).toEqual([]);
      }
    });
  });

  it.effect("names the clone and the folder in it when M1 does not register it", () => {
    const { add } = setup({ insideRepository: true, m1Projects: [], createFails: true });
    return Effect.gen(function* () {
      const message = String((yield* add({ machine: "M1", projectId })).message);
      expect(message).toContain("The clone is at /home/example/Projects/widgets on M1");
      expect(message).toContain("add /home/example/Projects/widgets/widgets as a project");
    });
  });

  it.effect("changes nothing on either side when an older M1 cannot link such a folder", () => {
    const older = { insideRepository: true, m1CannotLinkFolders: true } as const;
    const refused = setup({ ...older, m1Projects: [] });
    const copyThere = setup({
      ...older,
      m1Projects: [
        {
          ...m1Widgets("m1-widgets"),
          repositoryIdentity: { ...forkIdentity, rootPath: "/home/example/Projects" },
        },
      ],
    });
    const separate = setup({ ...older, m1Projects: [] });
    return Effect.gen(function* () {
      const result = yield* refused.add({ machine: "M1", projectId });
      expect(result).toMatchObject({ code: "invalid_request" });
      expect(String(result.message)).toContain("Update Persi on M1");
      expect(refused.calls.map((entry) => entry.tool)).toEqual(["studio_project_list"]);
      // A copy that is already there is named, and no identity is written here for it.
      const unlinked = yield* copyThere.add({ machine: "M1", projectId });
      expect(unlinked).toMatchObject({ code: "project_unavailable_on_machine" });
      expect(String(unlinked.message)).toContain("Update Persi on M1");
      expect(copyThere.linkCalls).toEqual([]);
      expect(yield* separate.add({ machine: "M1", projectId, separate: true })).toMatchObject({
        linked: false,
        separate: true,
      });
      expect(separate.calls.map((entry) => entry.arguments)).toMatchObject([
        { destinationPath: "~/Projects" },
        { workspaceRoot: expect.stringMatching(/\/widgets$/u) },
      ]);
      expect(separate.linkCalls).toEqual([]);
    });
  });

  it("names a folder below a clone in that machine's separators", () => {
    expect(folderIn("/home/a/repo/", "apps/web")).toBe("/home/a/repo/apps/web");
    expect(folderIn("C:\\Users\\a\\repo", "apps/web")).toBe("C:\\Users\\a\\repo\\apps\\web");
    expect(folderIn("/home/a/repo", "")).toBe("/home/a/repo");
  });
});
