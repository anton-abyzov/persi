import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProjectSpecweaveSetUpError,
  ProviderInstanceId,
  SPECWEAVE_SET_UP_WAKE,
  WS_METHODS,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as MachineHandoff from "../fleet/MachineHandoff.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectUsageService from "../usage/ProjectUsageService.ts";
import * as DeclaredRepositories from "./DeclaredRepositories.ts";
import * as ProjectConnectionService from "./ProjectConnectionService.ts";
import * as ProjectCoordinatorService from "./ProjectCoordinatorService.ts";
import * as ProjectEnvironmentService from "./ProjectEnvironmentService.ts";
import * as ProjectPlanService from "./ProjectPlanService.ts";
import * as ProjectSkillsService from "./ProjectSkillsService.ts";
import * as ProjectStarterSuggestions from "./ProjectStarterSuggestions.ts";
import * as ProjectWorkspaceRpc from "./ProjectWorkspaceRpc.ts";
import * as ProjectWorkspaceService from "./ProjectWorkspaceService.ts";
import {
  openSetupRequest,
  readProjectFacts,
  specweaveSetupFile,
} from "./SpecweaveSetupRequests.ts";
import * as ThreadReportService from "./ThreadReportService.ts";

const projectId = ProjectId.make("project-setup");

it.effect("SpecWeave setup wakes the card's thread once it succeeds, never on a failure", () => {
  const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  let nodeMissing = true;
  const layer = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "studio-workspace-rpc-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    Layer.mock(ProjectWorkspaceService.ProjectWorkspaceService)({
      setUpSpecweave: () =>
        nodeMissing
          ? Effect.fail(
              new ProjectSpecweaveSetUpError({
                projectId,
                reason: "unavailable",
                detail: "Node.js is missing.",
                needs: "node",
              }),
            )
          : Effect.succeed({ alreadySetUp: false }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      sendToThread: (input) =>
        Effect.sync(() => {
          sent.push(input);
          return {} as ThreadManagementService.ThreadManagementSendResult;
        }),
    }),
    Layer.mock(DeclaredRepositories.DeclaredRepositories)({}),
    Layer.mock(MachineHandoff.MachineHandoff)({}),
    Layer.mock(ProjectConnectionService.ProjectConnectionService)({}),
    Layer.mock(ProjectCoordinatorService.ProjectCoordinatorService)({
      nextTurnModel: (_pid, threadId) =>
        Effect.succeed(
          threadId === "coordinator"
            ? { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" }
            : undefined,
        ),
    }),
    Layer.mock(ProjectEnvironmentService.ProjectEnvironmentService)({}),
    Layer.mock(ProjectPlanService.ProjectPlanService)({}),
    Layer.mock(ProjectSkillsService.ProjectSkillsService)({}),
    Layer.mock(ProjectStarterSuggestions.ProjectStarterSuggestionsService)({}),
    Layer.mock(ProjectUsageService.ProjectUsageService)({}),
    Layer.mock(ThreadReportService.ThreadReportService)({}),
  );
  return Effect.gen(function* () {
    const file = specweaveSetupFile((yield* ServerConfig.ServerConfig).stateDir);
    const handlers = yield* ProjectWorkspaceRpc.handlers;
    const { request } = yield* Effect.promise(() =>
      openSetupRequest(file, { projectId, threadId: "coordinator", gitRepository: true }),
    );
    const press = { projectId, requestId: request.requestId };
    const card = Effect.promise(() => readProjectFacts(file, projectId)).pipe(
      Effect.map((facts) => facts.request),
    );

    const failure = yield* handlers[WS_METHODS.projectsSpecweaveSetUp](press).pipe(Effect.flip);
    expect(failure.message).toBe("Node.js is missing.");
    expect(yield* card).toMatchObject({ state: "node_missing", detail: "Node.js is missing." });
    expect(sent).toEqual([]);

    nodeMissing = false;
    expect(yield* handlers[WS_METHODS.projectsSpecweaveSetUp](press)).toEqual({
      alreadySetUp: false,
    });
    expect(yield* card).toMatchObject({ requestId: request.requestId, state: "on" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      projectId,
      threadId: "coordinator",
      text: SPECWEAVE_SET_UP_WAKE,
      nextTurnModelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
      mode: "queue",
    });
  }).pipe(Effect.provide(layer));
});
