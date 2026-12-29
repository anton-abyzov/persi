import type { MachineNeeds, OrchestrationV2ThreadShell } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { requiredNeeds } from "../fleet/thisMachinePlatform.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

/** Plans have no transcript. Read just the opening prompt for threads without stored requirements. */
export const handoffPlanNeeds = (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  shell: OrchestrationV2ThreadShell,
): Effect.Effect<MachineNeeds | undefined, { readonly message: string }> =>
  Effect.gen(function* () {
    if (shell.machineNeeds) return shell.machineNeeds;
    const records = yield* projections
      .getThreadRecords(shell.id, ["messages"], {
        messageRoles: ["user"],
        firstMessageOnly: true,
      })
      .pipe(
        Effect.mapError(() => ({
          message: "Could not read the opening request to verify machine requirements.",
        })),
      );
    return (
      records.thread?.machineNeeds ??
      (yield* requiredNeeds(undefined, shell.title, records.messages[0]?.text))
    );
  });
