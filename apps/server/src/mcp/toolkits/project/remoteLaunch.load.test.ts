import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineLoad,
  type OrchestratorMcpMachinePlatform,
  type OrchestratorMcpMachineStatus,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import { ProgramSupport } from "../../../fleet/programSupport.ts";
import { IosSimulatorSupport } from "../../../device/iosSimulatorSupport.ts";
import { XcodeBuildSupport } from "../../../device/xcodeBuildSupport.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { evaluateMachineLoad } from "../../../fleet/machineLoadPolicy.ts";
import { formatBusyMachineNote } from "../../../fleet/thisMachineLoad.ts";
import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import * as WorkGrants from "../../../fleet/WorkGrants.ts";
import { unscopedGrant } from "../../../fleet/workGrantPolicy.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectLink from "../../../project/ProjectLink.ts";
import * as Project from "../../../project/ProjectService.ts";
import { projectFixture } from "../../../project/ProjectWorkspace.testkit.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const projectId = ProjectId.make("project");
const callerId = ThreadId.make("coordinator");
const providerInstanceId = ProviderInstanceId.make("codex");
const workerModel = { instanceId: providerInstanceId, model: "gpt-5.5" } as ModelSelection;
const M1 = { id: "m1", label: "M1", environmentId: EnvironmentId.make("env-m1") };
const M3 = { id: "m3", label: "M3", environmentId: EnvironmentId.make("env-m3") };
const M5 = { id: "m5", label: "M5", environmentId: EnvironmentId.make("env-m5") };

type MachineKey = "local" | "m1" | "m3" | "m5";

const envFor = (key: MachineKey): EnvironmentId =>
  key === "local"
    ? EnvironmentId.make("env-local")
    : key === "m1"
      ? M1.environmentId
      : key === "m3"
        ? M3.environmentId
        : M5.environmentId;

const listEntry = (id: MachineKey) => ({
  machineId: id,
  environmentId: envFor(id),
  projectId: null,
});

const freeLoad = (activeRuns = 0): OrchestratorMcpMachineLoad => ({
  observedAt: "2026-12-03T12:00:00.000Z",
  load5mPerCore: 0.1,
  memoryAvailableGiB: 24,
  diskFreeGiB: 100,
  activeRuns,
  busy: false,
  busyReasons: [],
});

const busyLoad = (reasons: ReadonlyArray<string>, activeRuns = 0): OrchestratorMcpMachineLoad => ({
  observedAt: "2026-12-03T12:00:00.000Z",
  load5mPerCore: 1.5,
  memoryAvailableGiB: 1.5,
  diskFreeGiB: 100,
  activeRuns,
  busy: true,
  busyReasons: reasons,
});

const setup = (options: {
  readonly workerMachines: ReadonlyArray<MachineKey>;
  readonly loads?: Partial<Record<MachineKey, OrchestratorMcpMachineLoad | undefined>>;
  readonly workspaceRoot?: string;
  readonly offline?: MachineKey;
  readonly refusal?: {
    readonly status: OrchestratorMcpMachineStatus;
    readonly teamRulesRefused?: string;
  };
  readonly failingMachines?: ReadonlyArray<string>;
  readonly platforms?: Partial<Record<MachineKey, OrchestratorMcpMachinePlatform>>;
}) => {
  const caller = {
    id: callerId,
    projectId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    activeRunId: "active-run",
    archivedAt: null,
    deletedAt: null,
  } as OrchestrationV2ThreadShell;

  const remoteLaunches: RemoteWorkers.RemoteLaunchInput[] = [];
  const localLaunches: ThreadLaunch.ThreadLaunchInput[] = [];
  const recordedLaunches: string[] = [];
  let listMachinesCalls = 0;

  const project = projectFixture(projectId, {
    title: "Widgets",
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    defaultModelSelection: workerModel,
    workspaceSettings: {
      ...DEFAULT_PROJECT_WORKSPACE_SETTINGS,
      coordinatorThreadId: callerId,
      workerMachines: options.workerMachines.map(listEntry),
    },
  });

  const cachedMap = new Map<string, RemoteWorkers.CachedMachineFacts>();
  for (const key of ["m1", "m3", "m5"] as const) {
    const load = options.loads?.[key];
    if (load !== undefined) {
      cachedMap.set(envFor(key), { load });
    }
  }
  const localFacts: RemoteWorkers.CachedMachineFacts =
    options.loads?.local === undefined ? {} : { load: options.loads.local };

  const remote: RemoteWorkers.RemoteWorkersShape = {
    ...RemoteWorkers.RemoteWorkers.defaultValue(),
    enabled: true,
    listMachines: () =>
      Effect.sync(() => {
        listMachinesCalls += 1;
        return {
          local: { id: "local", label: "Local", environmentId: EnvironmentId.make("env-local") },
          machines: (["m1", "m3", "m5"] as const).map((key) => {
            const info = key === "m1" ? M1 : key === "m3" ? M3 : M5;
            const platform = options.platforms?.[key];
            const load = options.loads?.[key];
            return {
              ...info,
              status: "ready" as const,
              access: "full-access" as const,
              grantExpiresAt: null,
              reachable: key !== options.offline,
              ...(key === options.offline ? options.refusal : {}),
              ...(platform === undefined ? {} : { platform }),
              ...(load === undefined ? {} : { load }),
            };
          }),
          projectWorkerMachine: null,
        };
      }),
    resolveMachine: (target) =>
      target === undefined || target === "local"
        ? Effect.succeed({ kind: "local" })
        : target === "m1" || target === "M1"
          ? Effect.succeed({ kind: "remote", machine: M1 })
          : target === "m3" || target === "M3"
            ? Effect.succeed({ kind: "remote", machine: M3 })
            : target === "m5" || target === "M5"
              ? Effect.succeed({ kind: "remote", machine: M5 })
              : Effect.die(`unexpected machine ${target}`),
    launch: (input) =>
      Effect.suspend(() => {
        remoteLaunches.push(input);
        if (options.failingMachines?.includes(input.machine.id)) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "machine_unreachable",
              message: `${input.machine.label}: machine_unreachable`,
            }),
          );
        }
        return Effect.succeed({
          threadId: ThreadId.make(`thread-${input.machine.id}`),
          projectId: ProjectId.make(`proj-${input.machine.id}`),
          modelSelection: workerModel,
          runId: RunId.make(`run-${input.machine.id}`),
          status: "queued" as const,
          machine: input.machine,
          threadRef: `studio://thread/${input.machine.environmentId}/thread-${input.machine.id}`,
          threadLink: `[Task](studio://thread/${input.machine.environmentId}/thread-${input.machine.id})`,
          reportsBack: input.reportBack,
          runtimeMode: input.runtimeMode,
        });
      }),
    proxy: () => Effect.die("unexpected proxy call"),
    cachedMachineFacts: Effect.succeed(cachedMap),
    localMachineFacts: Effect.succeed(localFacts),
    recordLaunch: (machineId) =>
      Effect.sync(() => {
        recordedLaunches.push(machineId);
      }),
  };

  const layerDependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.succeed(RemoteWorkers.RemoteWorkers, remote),
    Layer.mock(ProjectLink.ProjectLink)({}),
    Layer.succeed(WorkGrants.WorkGrants, {
      ...WorkGrants.WorkGrants.defaultValue(),
      enabled: true,
      originOf: () => Effect.void.pipe(Effect.as(undefined)),
      forCoordinator: (id) => Effect.succeed({ ...unscopedGrant(id), owner: "self" }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "session",
      thread: { threadId: callerId, providerSessionId: "session", providerInstanceId },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed([]),
      getThreadShell: () => Effect.succeed(caller),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) => {
        localLaunches.push(input);
        return Effect.succeed({
          threadId: input.threadId,
          projection: {
            thread: { id: input.threadId, projectId, modelSelection: input.modelSelection },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: () => Effect.succeedSome(project),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratch: () => Effect.succeed(false),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: providerInstanceId,
          provider: "codex",
          enabled: true,
          status: "ready",
          models: [
            {
              slug: "gpt-5.5",
              name: "GPT-5.5",
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            },
          ],
        } as never,
      ]),
    }),
    options.platforms?.local === undefined
      ? Layer.empty
      : Layer.mergeAll(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("env-local"),
              label: "Local",
              platform: { os: options.platforms.local.os, arch: options.platforms.local.arch },
            } as never),
          }),
          Layer.succeed(ProgramSupport, {
            check: async (name) =>
              options.platforms?.local?.programs?.find((entry) => entry.name === name)?.status ??
              "unknown",
          }),
          Layer.succeed(IosSimulatorSupport, {
            current: () => options.platforms?.local?.iosSimulators,
          }),
          Layer.succeed(XcodeBuildSupport, {
            current: () => options.platforms?.local?.xcodeBuild,
          }),
        ),
    NodeServices.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "studio-remote-launch-load-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );

  const launch = (params: Record<string, unknown>) =>
    ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
      Effect.flatMap((toolkit) =>
        toolkit
          .handle("studio_thread_launch", params as never)
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(layerDependencies)),
      ),
      Effect.map((results) => results.at(-1)?.result as Record<string, unknown>),
    );

  return {
    launch,
    remoteLaunches,
    localLaunches,
    recordedLaunches,
    get listMachinesCalls() {
      return listMachinesCalls;
    },
  };
};

describe("studio_thread_launch load-based skipping (Skip and say why)", () => {
  it.effect(
    "skips a busy first machine to the next free machine and reports why without extra probes",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["m1", "m3", "local"],
          loads: {
            m1: busyLoad(["low memory (1.5 GB free)", "high CPU load (1.50/core)"]),
            m3: freeLoad(),
            local: freeLoad(),
          },
        });
        const result = yield* env.launch({ title: "Build feature" });
        expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m3"]);
        expect(env.listMachinesCalls).toBe(0);
        expect(result.placement).toEqual({
          machine: "M3",
          reason: "project_worker_machine",
          note: "Skipped busy machine: M1 (low memory (1.5 GB free), high CPU load (1.50/core)).",
          skipped: [
            {
              machine: "M1",
              reason: "Busy (low memory (1.5 GB free), high CPU load (1.50/core))",
            },
          ],
        });
      }),
  );

  it.effect("skips multiple busy machines in saved order and lands on local", () =>
    Effect.gen(function* () {
      const env = setup({
        workerMachines: ["m1", "m3", "local"],
        loads: {
          m1: busyLoad(["at run cap (9/9)"]),
          m3: busyLoad(["low disk (3.0 GB free)"]),
          local: freeLoad(),
        },
      });
      const result = yield* env.launch({ title: "Run tests" });
      expect(env.remoteLaunches).toHaveLength(0);
      expect(env.localLaunches).toHaveLength(1);
      expect(env.recordedLaunches).toEqual(["local"]);
      expect(result.placement).toEqual({
        machine: "this machine",
        reason: "this_machine",
        note: "Skipped busy machines: M1 (at run cap (9/9)); M3 (low disk (3.0 GB free)).",
        skipped: [
          { machine: "M1", reason: "Busy (at run cap (9/9))" },
          { machine: "M3", reason: "Busy (low disk (3.0 GB free))" },
        ],
      });
    }),
  );

  it.effect(
    "falls back to the first machine when every machine is busy with an all-busy note",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["m1", "m3"],
          loads: {
            m1: busyLoad(["at run cap (9/9)"]),
            m3: busyLoad(["low memory (1.2 GB free)"]),
          },
        });
        const result = yield* env.launch({ title: "Urgent fix" });
        expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m1"]);
        expect(result.placement).toEqual({
          machine: "M1",
          reason: "project_worker_machine",
          note: "All available worker machines are currently busy; using M1 (at run cap (9/9)).",
          skipped: [],
        });
      }),
  );

  it.effect(
    "does not list the landed busy machine in placement.skipped when free fallback fails",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["m1", "m3"],
          loads: {
            m1: busyLoad(["high CPU load (1.20/core)"]),
            m3: freeLoad(),
          },
          failingMachines: ["m3"],
        });
        const result = yield* env.launch({ title: "Fallback test" });
        expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m3", "m1"]);
        expect(result.placement).toEqual({
          machine: "M1",
          reason: "project_worker_machine",
          note: "All available worker machines are currently busy; using M1 (high CPU load (1.20/core)).",
          skipped: [{ machine: "M3", reason: "M3: machine_unreachable" }],
        });
      }),
  );

  it.effect(
    "does not reorder remote workers ahead of busy local for local-only launch parameters",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["local", "m1"],
          loads: {
            local: busyLoad(["low memory (1.4 GB free)"]),
            m1: freeLoad(),
          },
        });
        const result = yield* env.launch({
          title: "Local-only effort launch",
          effort: "high",
        });
        expect(env.remoteLaunches).toHaveLength(0);
        expect(env.localLaunches).toHaveLength(1);
        // It stays here and says here is busy. M1 is free but is not known to hold
        // this project, so it is not named.
        expect(result.placement).toEqual({
          machine: "this machine",
          reason: "this_machine",
          skipped: [],
          note: formatBusyMachineNote({
            label: "Local",
            busyReasons: ["low memory (1.4 GB free)"],
            free: [],
          }),
        });
      }),
  );

  it.effect("avoids a saturated CPU before the load average rises unless explicitly pinned", () =>
    Effect.gen(function* () {
      const env = setup({
        workerMachines: ["local", "m1"],
        loads: {
          local: evaluateMachineLoad({ ...freeLoad(), cpuUtilization: 0.99 }),
          m1: freeLoad(),
        },
      });
      const automatic = yield* env.launch({ title: "Check changes" });
      expect(automatic.placement).toMatchObject({
        machine: "M1",
        note: expect.stringContaining("99%"),
      });
      const pinned = yield* env.launch({ title: "Check local files", machine: "local" });
      expect(pinned.placement).toMatchObject({ machine: "this machine", reason: "explicit" });
      expect(env.localLaunches).toHaveLength(1);
    }),
  );

  it.effect("never skips an explicitly named busy machine", () =>
    Effect.gen(function* () {
      const env = setup({
        workerMachines: ["m1", "m3"],
        loads: {
          m1: busyLoad(["at run cap (9/9)"]),
          m3: freeLoad(),
        },
      });
      const result = yield* env.launch({ title: "Pinned job", machine: "m1" });
      expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m1"]);
      expect(result.placement).toEqual({
        machine: "M1",
        reason: "explicit",
        skipped: [],
      });
    }),
  );

  it.effect("treats missing or older-peer load as neutral (free)", () =>
    Effect.gen(function* () {
      const env = setup({
        workerMachines: ["m1", "m3"],
        loads: {
          m1: undefined,
          m3: freeLoad(),
        },
      });
      const result = yield* env.launch({ title: "Older peer" });
      expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m1"]);
      expect(result.placement).toEqual({
        machine: "M1",
        reason: "project_worker_machine",
        skipped: [],
      });
    }),
  );

  it.effect("preserves needs priority tiers while skipping busy peers inside the same tier", () =>
    Effect.gen(function* () {
      // M1 is a busy Mac with full Xcode (tier 0); M3 is a free Mac WITHOUT Xcode (tier 2);
      // M5 is a free Mac with full Xcode (tier 0).
      // Load-skipping picks M5 (same tier 0, free) over M1 and keeps M1's skip reason
      // alongside the needs placement note.
      const env = setup({
        workerMachines: ["m1", "m3", "m5"],
        platforms: {
          local: { os: "linux", arch: "x64", iosSimulators: false, xcodeBuild: false },
          m1: { os: "darwin", arch: "arm64", iosSimulators: true, xcodeBuild: true },
          m3: { os: "darwin", arch: "arm64", iosSimulators: false, xcodeBuild: false },
          m5: { os: "darwin", arch: "arm64", iosSimulators: true, xcodeBuild: true },
        },
        loads: {
          m1: busyLoad(["high CPU load (1.40/core)"]),
          m3: freeLoad(),
          m5: freeLoad(),
        },
      });
      const result = yield* env.launch({ title: "Xcode build", needs: ["macos"] });
      expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m5"]);
      const placement = result.placement as {
        machine: string;
        reason: string;
        note?: string;
        skipped: ReadonlyArray<{ machine: string; reason: string }>;
      };
      expect(placement.machine).toBe("M5");
      expect(placement.note).toContain("M5");
      expect(placement.note).toContain("Skipped busy machine: M1 (high CPU load (1.40/core)).");
      expect(placement.skipped).toContainEqual({
        machine: "M1",
        reason: "Busy (high CPU load (1.40/core))",
      });
    }),
  );

  it.effect(
    "never demotes a busy full-Xcode Mac below a free no-Xcode Mac when needs includes macos",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["m1", "m3"],
          platforms: {
            local: { os: "linux", arch: "x64", iosSimulators: false, xcodeBuild: false },
            m1: { os: "darwin", arch: "arm64", iosSimulators: true, xcodeBuild: true },
            m3: { os: "darwin", arch: "arm64", iosSimulators: false, xcodeBuild: false },
          },
          loads: {
            m1: busyLoad(["at run cap (9/9)"]),
            m3: freeLoad(),
          },
        });
        const result = yield* env.launch({ title: "Xcode build", needs: ["macos"] });
        expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m1"]);
        const placement = result.placement as {
          machine: string;
          skipped: ReadonlyArray<{ machine: string; reason: string }>;
        };
        expect(placement.machine).toBe("M1");
        expect(placement.skipped.some((s) => s.machine === "M1")).toBe(false);
      }),
  );

  it.effect(
    "skips a busy local machine to a free remote worker when local is first in worker order",
    () =>
      Effect.gen(function* () {
        const env = setup({
          workerMachines: ["local", "m1"],
          loads: {
            local: busyLoad(["low memory (1.4 GB free)"]),
            m1: freeLoad(),
          },
        });
        const result = yield* env.launch({ title: "Offload from busy local" });
        expect(env.localLaunches).toHaveLength(0);
        expect(env.remoteLaunches.map((item) => item.machine.id)).toEqual(["m1"]);
        expect(result.placement).toEqual({
          machine: "M1",
          reason: "project_worker_machine",
          note: "Skipped busy machine: this machine (low memory (1.4 GB free)).",
          skipped: [{ machine: "this machine", reason: "Busy (low memory (1.4 GB free))" }],
        });
      }),
  );
});

it.effect("keeps a probe's specific refusal when it also marked the peer unreachable", () =>
  Effect.gen(function* () {
    for (const [refusal, reason] of [
      [{ status: "ready", teamRulesRefused: "Outside project policy" }, "Outside project policy"],
      [{ status: "grant_expired" }, "expired work grant"],
      [{ status: "identity_mismatch" }, "different machine identity"],
    ] as const) {
      const env = setup({
        workerMachines: ["m1"],
        offline: "m1",
        refusal,
        platforms: { local: { os: "linux", arch: "x64" } },
      });
      const result = yield* env.launch({ machine: "m1", title: "Render", needs: ["ffmpeg"] });
      expect(result.code).toBe("invalid_request");
      expect(String(result.message)).toContain(reason);
      expect(String(result.message)).not.toContain("is unreachable");
      expect(env.remoteLaunches).toEqual([]);
      expect(env.localLaunches).toEqual([]);
    }
  }),
);

it.effect("checks the installed Skydive app before load ordering with no machine or needs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(workspaceRoot + "/.specweave/increments", { recursive: true });
    yield* fs.writeFileString(workspaceRoot + "/.specweave/config.json", "{}");
    for (const status of ["enabled", "missing", "disabled", "unknown"] as const) {
      const env = setup({
        workerMachines: ["local", "m3", "m1"],
        workspaceRoot,
        offline: "m3",
        failingMachines: ["m3"],
        platforms: {
          local: {
            os: "darwin",
            arch: "arm64",
            programs: [{ name: "skydive", status, observedAt: 0 }],
          },
          m3: {
            os: "darwin",
            arch: "arm64",
            programs: [{ name: "skydive", status: "enabled", observedAt: 0 }],
          },
          m1: { os: "linux", arch: "x64" },
        },
        loads: { local: busyLoad(["high CPU load (4.47/core)"]), m1: freeLoad() },
      });
      const result = yield* env.launch({
        title: "Skydive internals investigation for Jarvis 2",
        message: "Investigate using the copy of Skydive and the tools already installed.",
        taskLane: "complex",
        taskClass: "research",
        increment: "new",
      });
      expect(env.remoteLaunches).toEqual([]);
      if (status === "enabled") {
        expect(env.localLaunches).toMatchObject([{ machineNeeds: ["skydive"] }]);
        expect(result.placement).toMatchObject({
          machine: "this machine",
          note: expect.stringContaining("Skydive"),
        });
      } else {
        expect(env.localLaunches).toEqual([]);
        expect(result.code).toBe("invalid_request");
        for (const reason of [
          "Linux",
          "M3",
          "unreachable",
          "Skydive",
          status === "missing" ? "not installed" : status,
        ])
          expect(String(result.message)).toContain(reason);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
