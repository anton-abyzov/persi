/**
 * The project mutate and create-new calls the HTTP and WebSocket routes make,
 * judged by the session making them (AC-04): only the person's own app
 * session is not judged. The CLI's credential, the project CLI, tokens from
 * `auth session issue`, MCP clients and other bots are (`sessionJudgesClones`).
 */
import type { ProjectMutation } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import type { ManagedProjectFolders } from "./ManagedProjectFolders.ts";
import {
  judgedFolderUntrusted,
  projectMutationOperation,
  touchesPersonOnlySettings,
} from "./ProjectMutation.ts";
import { sessionJudgesClones } from "./TemporaryProjects.ts";

export interface ProjectCallSession {
  readonly sessionId: string;
  readonly subject: string;
  readonly clientDeviceType?: string | undefined;
}

/**
 * The mutation to run for this session: its temporary session, when it is
 * one, is looked up first, so the returned operation needs nothing more.
 */
export const projectMutationAs = Effect.fn("projectMutationAs")(function* <E, R>(
  projects: Parameters<typeof projectMutationOperation>[0],
  session: ProjectCallSession,
  mutation: ProjectMutation,
  temporarySessionIdOf: (sessionId: string) => Effect.Effect<string | undefined, E, R>,
) {
  const temporarySessionId = touchesPersonOnlySettings(mutation)
    ? yield* temporarySessionIdOf(session.sessionId)
    : undefined;
  return projectMutationOperation(
    projects,
    mutation,
    temporarySessionId,
    temporarySessionId !== undefined || sessionJudgesClones(session),
  );
});

type NamedProjectInput = Parameters<ManagedProjectFolders["Service"]["createNamedProject"]>[0];

/**
 * A named create (`projects.createNew` with a folder) for this session. For a
 * judged one, an existing folder it binds starts untrusted when it is a clone
 * or inside an untrusted project, and undecided otherwise, as with
 * studio_project_create; the person's own session binds as it always did.
 */
export const createNamedProjectAs = (
  folders: Pick<ManagedProjectFolders["Service"], "createNamedProject">,
  session: ProjectCallSession,
  input: NamedProjectInput,
  folderOwnerUntrusted: (folder: string) => Effect.Effect<boolean>,
) =>
  folders.createNamedProject(
    // A personal one is this machine's assistant, as with studio_project_create.
    sessionJudgesClones(session) && input.kind !== "personal"
      ? { ...input, untrustedIfBound: judgedFolderUntrusted(folderOwnerUntrusted) }
      : input,
  );
