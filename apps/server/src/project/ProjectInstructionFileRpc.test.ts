import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  clientRpcRequiredScopes,
  ProjectId,
  WS_METHODS,
  WsProjectInstructionFileRpcGroup,
  type AuthEnvironmentScope,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import * as Authorization from "../auth/RpcAuthorization.ts";
import { rpcInstrumentationLayer } from "../observability/RpcInstrumentation.ts";
import * as ProjectInstructionFileService from "./ProjectInstructionFileService.ts";
import { layerRpcHandlers } from "./ProjectInstructionFileRpc.ts";

const projectId = ProjectId.make("project-1");
const file = {
  name: "AGENTS.md" as const,
  reason: "none_exists" as const,
  exists: false,
  contents: "",
  hash: null,
  locked: null,
  ruleSources: [],
};

/** A client of the real handlers over a recording service, holding `scopes`. */
const clientFor = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<string>,
  onStop?: () => void,
) =>
  RpcTest.makeClient(WsProjectInstructionFileRpcGroup).pipe(
    Effect.provide(
      Layer.mergeAll(layerRpcHandlers, Authorization.layer(scopes)).pipe(
        Layer.provide(rpcInstrumentationLayer),
        Layer.provide(
          Layer.succeed(ProjectInstructionFileService.ProjectInstructionFileService, {
            read: () => Effect.sync(() => calls.push("read")).pipe(Effect.as(file)),
            save: () => Effect.sync(() => calls.push("save")).pipe(Effect.as(file)),
            draft: () =>
              Effect.sync(() => calls.push("draft")).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Effect.sync(() => onStop?.())),
              ),
          }),
        ),
      ),
    ),
  );

const save = { projectId, name: "AGENTS.md" as const, contents: "- one\n", expectedHash: null };

describe("instruction file authorization", () => {
  it("guards save and draft in the client table with the server's scopes", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.projectsInstructionFileSave, save)).toEqual([
      AuthFilesystemWriteScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.projectsInstructionFileDraft, { projectId })).toEqual(
      [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
    );
    expect(Authorization.requiredScopeForRpcMethod(WS_METHODS.projectsInstructionFileRead)).toBe(
      AuthFilesystemReadScope,
    );
  });

  it.effect("refuses a save without filesystem:write before the handler runs", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const client = yield* clientFor(
        [AuthFilesystemReadScope, AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        calls,
      );
      expect(
        yield* client[WS_METHODS.projectsInstructionFileSave](save).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthFilesystemWriteScope,
      });
      expect(calls).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a draft without either of its scopes", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const readOnly = yield* clientFor(
        [AuthFilesystemReadScope, AuthOrchestrationReadScope],
        calls,
      );
      expect(
        yield* readOnly[WS_METHODS.projectsInstructionFileDraft]({ projectId }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
      const blind = yield* clientFor(
        [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        calls,
      );
      expect(
        yield* blind[WS_METHODS.projectsInstructionFileDraft]({ projectId }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
      expect(
        yield* blind[WS_METHODS.projectsInstructionFileRead]({ projectId }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
      expect(calls).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs each call with its scopes, and Stop interrupts a running draft", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      let stopped = false;
      const client = yield* clientFor(
        [
          AuthFilesystemReadScope,
          AuthFilesystemWriteScope,
          AuthOrchestrationReadScope,
          AuthOrchestrationOperateScope,
        ],
        calls,
        () => {
          stopped = true;
        },
      );
      yield* client[WS_METHODS.projectsInstructionFileRead]({ projectId });
      yield* client[WS_METHODS.projectsInstructionFileSave](save);
      const running = yield* client[WS_METHODS.projectsInstructionFileDraft]({ projectId }).pipe(
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      while (!calls.includes("draft")) yield* Effect.yieldNow;
      yield* Fiber.interrupt(running);
      while (!stopped) yield* Effect.yieldNow;
      expect(calls).toEqual(["read", "save", "draft"]);
      expect(stopped).toBe(true);
    }).pipe(Effect.scoped),
  );
});
