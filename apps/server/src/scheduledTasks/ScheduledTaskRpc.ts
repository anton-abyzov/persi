import {
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type CardAnswerProvenance,
  type ScheduledTask,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskListResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskUpsertInput,
  WS_METHODS,
  WsRpcGroup,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

const ScheduledTaskRpcGroup = WsRpcGroup.middleware(RpcInstrumentation);

const annotated = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
  Effect.annotateCurrentSpan({ "scheduled_task.id": id }).pipe(Effect.andThen(effect));

/**
 * The `scheduledTasks.*` handlers, registered one by one apart from the core
 * WebSocket group, whose single `toLayer` is at TypeScript's instantiation
 * limit. A webhook URL starts agent runs, so only sessions that may operate
 * see it; read-only sessions still see the task itself.
 *
 * `session` is who this connection is (1550 AC-10): a save and a run carry it,
 * so code cannot raise a routine's existing thread to Full access.
 *
 * `mayReceiveSecrets` is false for a machine marked as someone else's: a webhook URL
 * holds its token and outlives that machine's access, so it is left out (1296).
 */
export const layerRpcHandlers = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  session: Effect.Effect<CardAnswerProvenance>,
  mayReceiveSecrets: Effect.Effect<boolean>,
) => {
  const withoutWebhookUrl = ({ webhook: _webhook, ...task }: ScheduledTask): ScheduledTask => task;
  const withVisibleWebhookUrls = (result: ScheduledTaskListResult) =>
    Effect.map(mayReceiveSecrets, (allowed): ScheduledTaskListResult =>
      allowed && scopes.includes(AuthOrchestrationOperateScope)
        ? result
        : { tasks: result.tasks.map(withoutWebhookUrl) },
    );
  const withVisibleWebhookUrl = (result: ScheduledTaskMutationResult) =>
    Effect.map(mayReceiveSecrets, (allowed): ScheduledTaskMutationResult =>
      allowed ? result : { ...result, task: withoutWebhookUrl(result.task) },
    );
  const service = Effect.service(ScheduledTaskService);
  return Layer.mergeAll(
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksList,
      Effect.map(
        service,
        (tasks) => () => tasks.list().pipe(Effect.flatMap(withVisibleWebhookUrls)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksSubscribe,
      Effect.map(
        service,
        (tasks) => () => tasks.subscribeList().pipe(Stream.mapEffect(withVisibleWebhookUrls)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksUpsert,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskUpsertInput) =>
          Effect.flatMap(session, (savedBy) => tasks.upsert(input, { savedBy })).pipe(
            Effect.flatMap(withVisibleWebhookUrl),
          ),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksSetEnabled,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskSetEnabledInput) =>
          annotated(input.id, tasks.setEnabled(input)).pipe(Effect.flatMap(withVisibleWebhookUrl)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksDelete,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskDeleteInput) => annotated(input.id, tasks.delete(input)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksRunNow,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskRunNowInput) =>
          annotated(
            input.id,
            Effect.flatMap(session, (ranBy) => tasks.runNow(input, { ranBy })),
          ).pipe(Effect.flatMap(withVisibleWebhookUrl)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksRotateWebhookToken,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskRotateWebhookTokenInput) =>
          annotated(input.id, tasks.rotateWebhookToken(input)).pipe(
            Effect.flatMap(withVisibleWebhookUrl),
          ),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskListWebhookDeliveriesInput) =>
          annotated(input.id, tasks.listWebhookDeliveries(input)),
      ),
    ),
    ScheduledTaskRpcGroup.toLayerHandler(
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      Effect.map(
        service,
        (tasks) => (input: ScheduledTaskGetWebhookDeliveryInput) =>
          annotated(input.id, tasks.getWebhookDelivery(input)),
      ),
    ),
  );
};
