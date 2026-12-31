/** A routine's webhook URL holds its token: not for a machine marked as someone else's (1296). */
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ScheduledTask,
  WS_METHODS,
  WsRpcGroup,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { layerRpcHandlers } from "./ScheduledTaskRpc.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

const TOKEN = "synthetic-webhook-token";
const task = {
  id: "synthetic",
  webhook: { path: `/api/hooks/${TOKEN}`, url: null, hasSecret: false },
} as unknown as ScheduledTask;
const service = Layer.mock(ScheduledTaskService)({
  list: () => Effect.succeed({ tasks: [task] }),
  subscribeList: () => Stream.make({ tasks: [task] }, { tasks: [task] }),
  upsert: () => Effect.succeed({ task }),
  setEnabled: () => Effect.succeed({ task }),
  runNow: () => Effect.succeed({ task }),
  rotateWebhookToken: () => Effect.succeed({ task }),
} as never);

/** Every answer that carries a task, as one text. */
const answers = (mayReceiveSecrets: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    const texts: Array<string> = [];
    for (const method of [
      WS_METHODS.scheduledTasksList,
      WS_METHODS.scheduledTasksUpsert,
      WS_METHODS.scheduledTasksSetEnabled,
      WS_METHODS.scheduledTasksRunNow,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ] as const) {
      const handler = yield* WsRpcGroup.accessHandler(method);
      texts.push(
        JSON.stringify(
          yield* handler({ id: task.id } as never, {} as never) as never as Effect.Effect<unknown>,
        ),
      );
    }
    const subscribe = yield* WsRpcGroup.accessHandler(WS_METHODS.scheduledTasksSubscribe);
    const lists = yield* Stream.runCollect(
      subscribe({} as never, {} as never) as never as Stream.Stream<unknown>,
    );
    texts.push(...[...lists].map((list) => JSON.stringify(list)));
    return texts;
  }).pipe(
    Effect.provide(
      layerRpcHandlers(
        [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        Effect.succeed("person" as never),
        mayReceiveSecrets,
      ).pipe(Layer.provide(service)),
    ),
  );

describe("a routine's webhook URL", () => {
  it.effect("is left out of every answer to a machine marked as someone else's", () =>
    Effect.gen(function* () {
      const guest = yield* answers(Effect.succeed(false));
      expect(guest).toHaveLength(7);
      for (const text of guest) {
        expect(text).toContain("synthetic");
        expect(text).not.toContain(TOKEN);
      }
    }),
  );

  it.effect("stays in the answers to the owner's own machines and windows", () =>
    Effect.gen(function* () {
      for (const text of yield* answers(Effect.succeed(true))) expect(text).toContain(TOKEN);
    }),
  );

  it.effect("leaves an open list as soon as the machine is marked", () =>
    Effect.gen(function* () {
      let asked = 0;
      const texts = yield* answers(Effect.sync(() => asked++ < 6));
      expect(texts.map((text) => text.includes(TOKEN))).toEqual([
        true,
        true,
        true,
        true,
        true,
        true,
        false,
      ]);
    }),
  );
});
