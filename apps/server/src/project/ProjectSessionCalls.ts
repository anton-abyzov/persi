/**
 * The project mutate and create-new calls the HTTP and WebSocket routes make,
 * judged by the session making them (AC-04). An allowlist: only a session a
 * card answer counts as the person (answerProvenance.ts: the app on this
 * machine and the person's paired devices) may change checkout trust or bind
 * a folder unjudged. Every other session is judged: another machine's
 * credential, the startup link, the command line's credentials, a fleet
 * invitation, an MCP client, a bot and any subject the table does not know.
 */
import type { CardAnswerPresence, ProjectMutation } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import {
  type AnswerProvenanceContext,
  type AnswerSession,
  sessionCardAnswerPresence,
} from "../auth/answerProvenance.ts";

import type { ManagedProjectFolders } from "./ManagedProjectFolders.ts";
import {
  judgedFolderUntrusted,
  projectMutationOperation,
  touchesPersonOnlySettings,
} from "./ProjectMutation.ts";

export interface ProjectCallSession {
  readonly sessionId: string;
  /** Who the session is on a card, from its own session row; never from the client. */
  readonly presence: CardAnswerPresence;
}

/** A WebSocket connection's session, by its connection's classification (`answeredBy`). */
export const projectCallSessionFrom = (
  sessionId: string,
  answeredBy: Effect.Effect<{ readonly presence: CardAnswerPresence }>,
): Effect.Effect<ProjectCallSession> =>
  answeredBy.pipe(Effect.map(({ presence }) => ({ sessionId, presence })));

/** Whether a session's creates, binds and moves are judged: it is not the person. */
export const sessionJudged = (session: Pick<ProjectCallSession, "presence">): boolean =>
  session.presence !== "person";

/**
 * The route's session, classified as a card answer would be. The WebSocket
 * route has its connection's classification already (`answeredBy`).
 */
export const projectCallSessionOf = (
  session: Omit<AnswerSession, "arrivedFromThisMachine"> & { readonly sessionId: string },
  arrivedFromThisMachine: boolean,
  context: Pick<AnswerProvenanceContext, "approvedDevice" | "devMode">,
): Effect.Effect<ProjectCallSession> =>
  sessionCardAnswerPresence(session, arrivedFromThisMachine, context).pipe(
    Effect.map((presence) => ({ sessionId: session.sessionId, presence })),
  );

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
    temporarySessionId !== undefined || sessionJudged(session),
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
    sessionJudged(session) && input.kind !== "personal"
      ? { ...input, untrustedIfBound: judgedFolderUntrusted(folderOwnerUntrusted) }
      : input,
  );
