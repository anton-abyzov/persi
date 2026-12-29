import { OrchestratorMcpFailure } from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import * as ServerConfig from "../../../config.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import { missingProjectFolderFact } from "../../../orchestration-v2/ThreadLaunchFolder.ts";
import { describeMissingProjectFolder } from "../../../project/ProjectRunFolder.ts";
import * as Project from "../../../project/ProjectService.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { WorktreeToolkit } from "./tools.ts";

const handlers = {
  studio_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot inspect worktrees.",
        });
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      const cwd = thread.worktreePath ?? project.value.workspaceRoot;
      if (cwd === null)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This project has no folder. Attach a folder first.",
        });
      if (
        thread.worktreePath === null &&
        Option.isSome(yield* Effect.serviceOption(ServerConfig.ServerConfig))
      ) {
        const missing = yield* Effect.promise(() => missingProjectFolderFact(cwd));
        if (missing !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${describeMissingProjectFolder(missing)} Its branches and worktrees cannot be read. Reconnect or relink the project folder, then try again.`,
          });
      }
      const git = yield* GitWorkflow.GitWorkflowService;
      return yield* git.listRefs({ ...refs, cwd }).pipe(Effect.mapError(unavailable));
    }),
  ),
  studio_worktree_handoff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input);
    }),
  ),
  studio_worktree_add_repository: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.addRepository(scope, input);
    }),
  ),
  studio_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
