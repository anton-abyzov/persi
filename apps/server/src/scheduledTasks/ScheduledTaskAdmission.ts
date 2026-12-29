import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";
import {
  MachineNeeds,
  projectExecutionIsFenced,
  type ProjectWorkspaceSettings,
  type ScheduledTask,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkLocalNeeds, requiredNeeds } from "../fleet/thisMachinePlatform.ts";
import { taskError } from "./ScheduledTaskStorage.ts";

/**
 * The cause of a refusal because the routine's project is archived or paused,
 * or is the personal assistant while Persi is turned off on this machine. Unlike
 * the other refusals it lasts until a person restores the project or turns Persi
 * on, so a scheduled run moves on to its next time instead of being tried again
 * at once.
 */
export class RoutineProjectSuspended extends Schema.TaggedError<RoutineProjectSuspended>()(
  "RoutineProjectSuspended",
  { state: Schema.Literals(["archived", "paused", "assistant-off"]) },
) {}

const isRoutineProjectSuspended = Schema.is(RoutineProjectSuspended);

/** Whether `error` refused a run because its project is suspended, and how. */
export function suspendedProjectState(
  error: unknown,
): "archived" | "paused" | "assistant-off" | null {
  const cause =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return isRoutineProjectSuspended(cause) ? cause.state : null;
}

/** A runner can lose a requirement after an enabled routine was saved. */
export class RoutineMachineUnavailable extends Schema.TaggedError<RoutineMachineUnavailable>()(
  "RoutineMachineUnavailable",
  {},
) {}

export const isRoutineMachineUnavailable = Schema.is(RoutineMachineUnavailable);

type RoutineRequirements = Partial<Pick<ScheduledTask, "title" | "prompt" | "brief">>;

/** Local to one Bring back call. Never accepted from the wire or a public enable request. */
export type RoutineReturnCheck = {
  readonly task: ScheduledTask;
  readonly checkedAt: number;
};

export const matchesReturnCheck = (check: RoutineReturnCheck, task: ScheduledTask, now: number) => {
  const before = check.task;
  return (
    now >= check.checkedAt &&
    now - check.checkedAt <= 60_000 &&
    before.id === task.id &&
    before.createdAt === task.createdAt &&
    before.projectId === task.projectId &&
    before.threadId === task.threadId &&
    before.ownThread === task.ownThread &&
    before.title === task.title &&
    before.prompt === task.prompt &&
    before.brief?.needs?.join(",") === task.brief?.needs?.join(",")
  );
};

export const checkRoutineNeeds = (task: RoutineRequirements, threadNeeds?: MachineNeeds) =>
  requiredNeeds(
    [...(threadNeeds ?? []), ...(task.brief?.needs ?? [])],
    task.title,
    task.prompt,
  ).pipe(Effect.tap(checkLocalNeeds));

const decodeThreadNeeds = Schema.decodeUnknownOption(Schema.fromJsonString(MachineNeeds));

/** Re-read project policy and destination immediately before every trigger dispatch. */
export const assertTaskAdmission = Effect.fn("ScheduledTaskService.assertAdmission")(function* (
  task: Pick<ScheduledTask, "id" | "projectId" | "threadId" | "ownThread"> & RoutineRequirements,
  /**
   * `byRunner`: this machine runs the routine by its settled runner record
   * (ScheduledTaskRunner), so the coordinator thread's handover does not fence
   * it. Pause, archive and the assistant switch still do.
   */
  options?: { readonly byRunner?: boolean },
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const project = yield* projects
    .get(task.projectId)
    .pipe(
      Effect.mapError((cause) =>
        taskError("Could not read routine project.", { taskId: task.id, cause }),
      ),
    );
  if (Option.isNone(project))
    return yield* taskError("Routine project was deleted or is unavailable.", { taskId: task.id });
  const policy = (
    project.value as ProjectStore.ProjectRow & {
      readonly workspaceSettings?: ProjectWorkspaceSettings | null;
    }
  ).workspaceSettings;
  // Project-owned routines follow project ownership even after their coordinator
  // binding is migrated. Explicit worker follow-ups retain their worker scope.
  const ownershipThread = task.ownThread
    ? (policy?.coordinatorThreadId ?? `project-coordinator:${task.projectId}`)
    : task.threadId;
  if (
    options?.byRunner !== true &&
    projectExecutionIsFenced(policy, task.projectId, ownershipThread)
  )
    return yield* taskError("Routine coordinator has handed off ownership.", { taskId: task.id });
  if (policy?.paused || policy?.archived) {
    const state = policy.archived ? "archived" : "paused";
    return yield* taskError(`Routine project is ${state}.`, {
      taskId: task.id,
      cause: new RoutineProjectSuspended({ state }),
    });
  }
  // Turning Persi off stops its routines, which would otherwise keep reading mail
  // from a chat nobody can see. Settings that cannot be read count as off.
  if (isPersonalAssistantProject({ workspaceSettings: policy })) {
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    if (Option.isSome(settings)) {
      const current = yield* settings.value.getSettings.pipe(Effect.option);
      if (Option.isNone(current) || !current.value.aideEnabled) {
        return yield* taskError("The personal assistant is turned off on this machine.", {
          taskId: task.id,
          cause: new RoutineProjectSuspended({ state: "assistant-off" }),
        });
      }
    }
  }
  yield* checkRoutineDestination(task);
});

/** Bring back and dispatch must both account for the bound thread, if any. */
export const checkRoutineDestination = Effect.fn("ScheduledTaskService.checkRoutineDestination")(
  function* (task: Pick<ScheduledTask, "id" | "projectId" | "threadId"> & RoutineRequirements) {
    let threadNeeds: MachineNeeds | undefined;
    if (task.threadId !== null) {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{
        readonly project_id: string;
        readonly deleted_at: string | null;
        readonly machine_needs: string | null;
      }>`
      SELECT project_id, deleted_at, json_extract(payload_json,'$.machineNeeds') AS machine_needs
      FROM orchestration_v2_projection_threads WHERE thread_id = ${task.threadId}
    `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not read routine destination.", { taskId: task.id, cause }),
        ),
      );
      if (rows[0]?.project_id !== task.projectId || rows[0]?.deleted_at !== null)
        return yield* taskError("Routine destination must be an existing thread in this project.", {
          taskId: task.id,
        });
      if (rows[0].machine_needs != null) {
        threadNeeds = Option.getOrUndefined(decodeThreadNeeds(rows[0].machine_needs));
        if (!threadNeeds)
          return yield* taskError("Cannot verify the destination thread's machine requirements.", {
            taskId: task.id,
            cause: new RoutineMachineUnavailable(),
          });
      }
    }
    yield* checkRoutineNeeds(task, threadNeeds).pipe(
      Effect.mapError((error) =>
        taskError(error.message, { taskId: task.id, cause: new RoutineMachineUnavailable() }),
      ),
    );
  },
);
