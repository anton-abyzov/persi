/** The `projectCopies.*` handlers (see `WsProjectCopiesRpcGroup`, 1543). */
import {
  type CardAnswerPresence,
  PROJECT_COPIES_RPC_METHODS,
  WsProjectCopiesRpcGroup,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import { folderOwnerUntrustedHere } from "../orchestration-v2/checkoutTrustForCwd.ts";
import * as TemporaryProjects from "../orchestration-v2/TemporaryProjects.ts";
import * as ProjectCopies from "./ProjectCopies.ts";
import { projectCallSessionFrom } from "./ProjectSessionCalls.ts";

/** Caller key binding inspection handles to the authenticated session and principal. */
export function callerKeyForSession(session: EnvironmentAuth.AuthenticatedSession): string {
  const principal =
    session.principal === undefined
      ? "owner"
      : `${session.principal.kind}:${"environmentId" in session.principal ? session.principal.environmentId : ""}`;
  return `${session.sessionId}|${session.subject}|${principal}|${session.deviceKey ?? ""}`;
}

/**
 * Per-connection RPC handlers merged in `ws.ts` (like `BundleRpc`), sharing the
 * server-wide `ProjectCopies` service while binding handles and checkout trust
 * to this connection's authenticated session.
 */
export const layerRpcHandlers = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  answeredBy: Effect.Effect<{ readonly presence: CardAnswerPresence }>,
) =>
  WsProjectCopiesRpcGroup.middleware(RpcInstrumentation).toLayer(
    Effect.gen(function* () {
      const copies = yield* ProjectCopies.ProjectCopies;
      const sql = yield* SqlClient.SqlClient;
      const folderOwnerUntrusted = yield* folderOwnerUntrustedHere;
      const callerKey = callerKeyForSession(currentSession);
      const callSession = projectCallSessionFrom(currentSession.sessionId, answeredBy);
      const temporarySessionIdOf = (sessionId: string) =>
        TemporaryProjects.temporarySessionIdFor(sessionId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orElseSucceed(() => undefined),
        );

      return {
        [PROJECT_COPIES_RPC_METHODS.projectCopiesDiscover]: (input) =>
          copies.discover(input, { callerKey }),
        [PROJECT_COPIES_RPC_METHODS.projectCopiesAdopt]: (input) =>
          Effect.flatMap(callSession, (session) =>
            copies.adopt(input, {
              callerKey,
              session,
              temporarySessionIdOf,
              folderOwnerUntrusted,
            }),
          ),
      };
    }),
  );
