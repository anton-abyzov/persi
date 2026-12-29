import type { ProjectId, ProjectMutation } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  checkoutSettingsTrusted,
  folderInClonedRepository,
  normalizedFolder,
} from "./checkoutRemote.ts";
import type { ProjectFolderService } from "./ProjectFolderChange.ts";
import { namesFolderlessProject } from "./ProjectRuntimeRoot.ts";
import { ProjectFolderChangeError, type ProjectService } from "./ProjectService.ts";

type ProjectMutations = Pick<
  ProjectService["Service"],
  "create" | "delete" | "update" | "getById"
> & {
  /** Absent where the folder service cannot run, such as the offline CLI. */
  readonly changeFolder?: ProjectFolderService["Service"]["change"];
  /** Absent with `changeFolder`. */
  readonly detachFolder?: ProjectFolderService["Service"]["detach"];
  /**
   * Whether the closest owner of a folder (a project root or live thread
   * worktree) is untrusted; checkoutUntrustedForCwd. Absent, every folder a
   * judged caller names counts as untrusted.
   */
  readonly folderOwnerUntrusted?: (folder: string) => Effect.Effect<boolean>;
};

/**
 * Whether a judged caller's folder must start untrusted: a clone, however it
 * was made, or a folder inside a project the person does not trust. The
 * folder is judged as the project store will save it (`~/x`, ` /x ` and
 * `/x/` are `/x`).
 */
export const judgedFolderUntrusted =
  (folderOwnerUntrusted: ProjectMutations["folderOwnerUntrusted"]) =>
  (folder: string): Effect.Effect<boolean> =>
    folderInClonedRepository(folder)
      ? Effect.succeed(true)
      : (folderOwnerUntrusted ?? (() => Effect.succeed(true)))(normalizedFolder(folder));

/** The same folder, ignoring surrounding spaces and trailing separators. */
function sameRoot(left: string, right: string): boolean {
  const trim = (root: string) => {
    const trimmed = root.trim();
    const stripped = trimmed.replace(/[\\/]+$/, "");
    return stripped === "" ? trimmed : stripped;
  };
  return trim(left) === trim(right);
}

/**
 * Whether this mutation touches a workspace setting only a person may change,
 * so the caller must resolve its temporary agent session before applying it.
 * Must name every field the temporary-session strip below removes: a caller
 * that skips the lookup for one of them skips the strip with it. A create or
 * folder change needs it to judge a cloned folder (checkout trust).
 */
export const touchesPersonOnlySettings = (mutation: ProjectMutation): boolean =>
  mutation.type === "project.create" ||
  mutation.type === "project.folder.change" ||
  (mutation.type === "project.update" &&
    mutation.workspaceSettings !== undefined &&
    (mutation.workspaceSettings.origin !== undefined ||
      mutation.workspaceSettings.notifications !== undefined ||
      mutation.workspaceSettings.secretFiles !== undefined ||
      mutation.workspaceSettings.assistantAccess !== undefined ||
      mutation.workspaceSettings.sharedOrWork !== undefined ||
      mutation.workspaceSettings.narrowConversations !== undefined ||
      mutation.workspaceSettings.reach !== undefined ||
      mutation.workspaceSettings.trustCheckoutSettings !== undefined));

/**
 * What a judged caller's folder move does to checkout trust (AC-04). It
 * cannot point a trusted project at a clone, or at a folder inside an
 * untrusted project; only a person can trust those. An untrusted project, or
 * one moved into such a folder, stays untrusted with the switch off. Any
 * other move leaves it undecided, so a later clone into the new folder turns
 * it untrusted and an earlier "on" for the old checkout does not follow it.
 */
const judgedMoveTrust = Effect.fn("judgedMoveTrust")(function* (
  projects: ProjectMutations,
  projectId: ProjectId,
  workspaceRoot: string,
) {
  const intoUntrusted = yield* judgedFolderUntrusted(projects.folderOwnerUntrusted)(workspaceRoot);
  const current = yield* projects.getById(projectId);
  const trustedNow = Option.isSome(current) && checkoutSettingsTrusted(current.value);
  if (intoUntrusted && (trustedNow || Option.isNone(current)))
    return yield* new ProjectFolderChangeError({
      projectId,
      reason: "folder_protected",
      detail:
        "An agent session, a temporary token or the CLI cannot move a trusted project into a cloned or untrusted folder. Ask the person to move it in Settings > Projects > Project.",
    });
  return intoUntrusted || !trustedNow ? ("untrusted" as const) : ("undecided" as const);
});

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
  /** The temporary agent session making the call, if any; see TemporaryProjects. */
  temporarySessionId?: string,
  /**
   * Whether the caller is not the person (ProjectSessionCalls.sessionJudged):
   * a temporary token, the CLI (live or offline, `workspace apply` too), an
   * MCP client, another machine or any other session. Its clones start
   * untrusted and its other folders undecided.
   */
  judgedCaller: boolean = temporarySessionId !== undefined,
) {
  switch (mutation.type) {
    case "project.create": {
      const judged = judgedCaller && mutation.workspaceRoot !== null;
      // A clone a judged caller registers starts untrusted, as with
      // studio_project_create, and any other folder it names is undecided, so
      // it turns untrusted if it becomes a clone later. A person's own app
      // session decides for itself.
      const trust = !judged
        ? {}
        : (yield* judgedFolderUntrusted(projects.folderOwnerUntrusted)(mutation.workspaceRoot!))
          ? { untrustedCheckout: true }
          : { checkoutTrustUndecided: true };
      return yield* projects.create({
        ...(temporarySessionId === undefined ? {} : { temporarySessionId }),
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        ...(mutation.kind === undefined ? {} : { kind: mutation.kind }),
        workspaceRoot: mutation.workspaceRoot,
        ...(mutation.createWorkspaceRootIfMissing === undefined
          ? {}
          : { createWorkspaceRootIfMissing: mutation.createWorkspaceRootIfMissing }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
        ...(mutation.origin === undefined ? {} : { origin: mutation.origin }),
        ...trust,
      });
    }

    case "project.update": {
      // Which list a project sits in, how loudly it alerts, which files a copy treats
      // as secrets, whether the personal assistant reaches it and whether agents load the
      // checkout's own settings are the person's choices; a temporary agent token cannot
      // change them. Checkout trust is the person's alone: no judged caller (the CLI's
      // credential, an MCP client, a bot) changes it or settles an undecided one (AC-04).
      const patch =
        !judgedCaller || mutation.workspaceSettings === undefined
          ? mutation.workspaceSettings
          : (({ trustCheckoutSettings: _trust, ...rest }) => rest)(mutation.workspaceSettings);
      const workspaceSettings =
        temporarySessionId === undefined || patch === undefined
          ? patch
          : (({
              origin: _origin,
              notifications: _notifications,
              secretFiles: _secretFiles,
              assistantAccess: _assistantAccess,
              sharedOrWork: _sharedOrWork,
              narrowConversations: _narrowConversations,
              reach: _reach,
              ...rest
            }) => rest)(patch);
      // Moving the folder keeps threads in place, confirms a different repository or
      // planning root, and relocates sessions; a plain update would skip all of that.
      // The same folder is a no-op and stays allowed for older clients that send it, so
      // the root is never passed on; an unknown project still fails as not found below.
      if (mutation.workspaceRoot !== undefined) {
        const current = yield* projects.getById(mutation.projectId);
        if (
          Option.isSome(current) &&
          (current.value.workspaceRoot === null
            ? // An older client echoes the folder it was sent for a project with none.
              !namesFolderlessProject(mutation.workspaceRoot, mutation.projectId)
            : !sameRoot(current.value.workspaceRoot, mutation.workspaceRoot))
        )
          return yield* new ProjectFolderChangeError({
            projectId: mutation.projectId,
            reason: "use_folder_change",
            detail:
              "Nothing changed: a project update cannot move the project folder. Use Project settings > General > Project folder, or `project move` in the CLI. It checks the folder first and keeps running threads where they are.",
          });
      }
      return yield* projects.update({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(workspaceSettings === undefined ? {} : { workspaceSettings }),
        ...(mutation.title === undefined ? {} : { title: mutation.title }),
        ...(mutation.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: mutation.defaultModelSelection }),
        ...(mutation.autoPull === undefined ? {} : { autoPull: mutation.autoPull }),
        ...(mutation.projectIcon === undefined ? {} : { projectIcon: mutation.projectIcon }),
        ...(mutation.faviconPath === undefined ? {} : { faviconPath: mutation.faviconPath }),
        ...(mutation.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: mutation.defaultThreadEnvMode }),
        ...(mutation.scripts === undefined ? {} : { scripts: mutation.scripts }),
      });
    }

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.confirmationTitle === undefined
          ? {}
          : { confirmationTitle: mutation.confirmationTitle }),
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
      });

    case "project.folder.change": {
      if (projects.changeFolder === undefined)
        return yield* new ProjectFolderChangeError({
          projectId: mutation.projectId,
          reason: "folder_missing",
          detail: "Start Persi to change a project's folder.",
        });
      const checkoutTrustMove = judgedCaller
        ? yield* judgedMoveTrust(projects, mutation.projectId, mutation.workspaceRoot)
        : "person";
      const changed = yield* projects.changeFolder({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        workspaceRoot: mutation.workspaceRoot,
        checkoutTrustMove,
        ...(mutation.confirmDifferentRepository === undefined
          ? {}
          : { confirmDifferentRepository: mutation.confirmDifferentRepository }),
        ...(mutation.confirmPlanningImpact === undefined
          ? {}
          : { confirmPlanningImpact: mutation.confirmPlanningImpact }),
      });
      return changed.project;
    }

    case "project.folder.detach": {
      if (projects.detachFolder === undefined)
        return yield* new ProjectFolderChangeError({
          projectId: mutation.projectId,
          reason: "folder_missing",
          detail: "Start Persi to detach a project's folder.",
        });
      return yield* projects.detachFolder({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
      });
    }
  }
});
