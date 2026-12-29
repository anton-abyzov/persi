/**
 * checkoutUntrustedForCwd over ProjectService's projects, for code whose
 * context has no project store, such as tool handlers and machine handoff.
 * A failed read is untrusted.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../project/ProjectService.ts";
import { checkoutUntrustedAmong, dataFolder } from "./checkoutTrustForCwd.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const folderOwnerUntrustedByShells = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const baseDir = yield* dataFolder;
  return (folder: string): Effect.Effect<boolean> => {
    const judged = projects.listShells().pipe(
      Effect.flatMap((shells) =>
        checkoutUntrustedAmong(
          shells.map((shell) => ({
            projectId: shell.id,
            workspaceRoot: shell.workspaceRoot,
            workspaceSettings: shell.workspaceSettings,
          })),
          folder,
          baseDir,
        ),
      ),
      Effect.catchCause(() => Effect.succeed(true)),
    );
    return Option.isSome(projections)
      ? judged.pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections.value))
      : judged;
  };
});
