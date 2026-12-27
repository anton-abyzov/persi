/**
 * The `projects.instructionFile*` handlers (see `WsProjectInstructionFileRpcGroup`).
 *
 * @module ProjectInstructionFileRpc
 */
import { WS_METHODS, WsProjectInstructionFileRpcGroup } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import * as ProjectInstructionFileService from "./ProjectInstructionFileService.ts";

export const layerRpcHandlers = WsProjectInstructionFileRpcGroup.middleware(
  RpcInstrumentation,
).toLayer(
  Effect.gen(function* () {
    const service = yield* ProjectInstructionFileService.ProjectInstructionFileService;
    return {
      [WS_METHODS.projectsInstructionFileRead]: service.read,
      [WS_METHODS.projectsInstructionFileSave]: service.save,
      [WS_METHODS.projectsInstructionFileDraft]: service.draft,
    };
  }),
);

/** Capture the server-owned service before entering a request context. */
export const makeRpcHandlers = Effect.map(
  ProjectInstructionFileService.ProjectInstructionFileService,
  (service) =>
    layerRpcHandlers.pipe(
      Layer.provide(
        Layer.succeed(ProjectInstructionFileService.ProjectInstructionFileService, service),
      ),
    ),
);
