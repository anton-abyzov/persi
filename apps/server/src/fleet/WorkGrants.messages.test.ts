import { describe, expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@specweave-studio/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { workerClientName } from "./workerGrantMint.ts";
import * as WorkGrants from "./WorkGrants.ts";

/** M4 was allowed before grants (legacy); M1 is a coordinator granted since. */
const M4 = EnvironmentId.make("env-m4");
const M1 = EnvironmentId.make("env-m1");

const layer = WorkGrants.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        setPrincipalRevoked: () => Effect.void,
        listSessions: () =>
          Effect.succeed([
            {
              sessionId: AuthSessionId.make(`session-${M4}`),
              principal: { kind: "coordinator", environmentId: M4 },
              subject: EnvironmentAuth.MCP_CLIENT_SUBJECT,
              client: { label: workerClientName(M4), deviceType: "bot" },
            },
          ] as never),
      }),
      ServerConfig.layerTest(process.cwd(), { prefix: "studio-work-grant-messages-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      NodeServices.layer,
    ),
  ),
);

describe("the messages permission of a work grant (2087)", () => {
  it.effect("is off for a new grant, and only the owner's own choice turns it on", () =>
    Effect.gen(function* () {
      const grants = yield* WorkGrants.WorkGrants;
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
      yield* grants.update({ coordinatorEnvironmentId: M1, projects: { kind: "all" } });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
      yield* grants.update({ coordinatorEnvironmentId: M1, messageThreads: true });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(true);
      // Another edit leaves it as it is.
      yield* grants.update({ coordinatorEnvironmentId: M1, routines: true });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(true);
      yield* grants.update({ coordinatorEnvironmentId: M1, messageThreads: false });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("is dropped for good when the machine becomes another person's", () =>
    Effect.gen(function* () {
      const grants = yield* WorkGrants.WorkGrants;
      yield* grants.forCoordinator(M1);
      yield* grants.update({ coordinatorEnvironmentId: M1, messageThreads: true });
      yield* grants.update({ coordinatorEnvironmentId: M1, owner: "other" });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
      yield* grants.update({ coordinatorEnvironmentId: M1, messageThreads: true });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
      yield* grants.update({ coordinatorEnvironmentId: M1, owner: "self" });
      expect((yield* grants.forCoordinator(M1)).messageThreads).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stays off for a grant from before grants had scopes", () =>
    Effect.gen(function* () {
      const grants = yield* WorkGrants.WorkGrants;
      expect((yield* grants.forCoordinator(M4)).messageThreads).toBe(false);
      const edited = yield* grants.update({ coordinatorEnvironmentId: M4, routines: true });
      expect(WorkGrants.effectiveGrant(edited, new Set()).messageThreads).toBe(false);
    }).pipe(Effect.provide(layer)),
  );
});
