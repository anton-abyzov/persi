/**
 * Whether a folder an agent registers as a project (studio_project_create)
 * starts with "Trust this checkout's agent settings" off. studio_project_clone
 * remembers its clones only until a restart, and an agent may also clone with
 * git in its own shell, so any folder in a git repository that names a remote
 * counts as a clone, as does a repository made with git init inside one. A
 * folder inside a project the person does not trust stays untrusted however
 * it is registered. A person adding a folder in the app is not judged here.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  checkoutUntrustedAmong,
  checkoutUntrustedForCwd,
  dataFolder,
} from "../../../orchestration-v2/checkoutTrustForCwd.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { folderInClonedRepository } from "../../../project/checkoutRemote.ts";
import { isAgentClone } from "./agentClone.ts";

/**
 * Whether a folder an agent registers is a clone, however it was made. A link
 * is judged as written and by the folder it points to.
 */
export const agentRegisteredFolderIsClone = (folder: string): boolean =>
  isAgentClone(folder) || folderInClonedRepository(folder);

/**
 * Whether a folder an agent registers starts untrusted: a clone, or a folder
 * whose closest owner (a project root or live thread worktree) is untrusted,
 * so registering a subfolder never trusts what its project does not.
 * `baseDir` is the data folder, for projects with no folder of their own.
 */
export const agentRegisteredFolderUntrusted = (folder: string, baseDir?: string) =>
  agentRegisteredFolderIsClone(folder)
    ? Effect.succeed(true)
    : checkoutUntrustedForCwd(folder, baseDir);

/**
 * agentRegisteredFolderUntrusted over ProjectService's projects, for a tool
 * handler whose context has no project store. A failed read is untrusted.
 */
export const agentRegistrationJudge = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const baseDir = yield* dataFolder;
  return (folder: string): Effect.Effect<boolean> => {
    if (agentRegisteredFolderIsClone(folder)) return Effect.succeed(true);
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
