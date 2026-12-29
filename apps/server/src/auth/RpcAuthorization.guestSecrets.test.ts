/**
 * Calls that hand out one of the owner's secrets, asked by a machine that holds every
 * scope a join line gives: the owner's own machine may, one marked as someone else's
 * may not (1296 AC-11, first slice).
 */
import {
  CLOUD_ENVIRONMENT_RPC_METHODS,
  EnvironmentId,
  GITHUB_CREDENTIAL_RPC_METHODS,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { FLEET_INVITE_SCOPES } from "../fleet/fleetRedemption.ts";
import { GUEST_SECRET_REFUSAL } from "../fleet/guestAccess.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

const coordinator = {
  kind: "coordinator" as const,
  environmentId: EnvironmentId.make("env-guest"),
};
const SECRET_CALLS: ReadonlyArray<readonly [string, unknown]> = [
  [GITHUB_CREDENTIAL_RPC_METHODS.gitHubCredentialCopy, { targetEnvironmentId: "env-guest" }],
  [WS_METHODS.googleAccountDrivePicker, { account: "primary" }],
  [WS_METHODS.machineHandoffCopyOffer, {}],
  [WS_METHODS.machineHandoffCopySecrets, { paths: [".env"] }],
  // Input that cannot be read is taken as asking for the secret.
  [WS_METHODS.machineHandoffCopySecrets, {}],
  [WS_METHODS.serverUpdateSettings, { patch: {} }],
  [WS_METHODS.browserExtensionPairing, {}],
  // It would allow itself the owner's signed-in Chrome.
  [WS_METHODS.browserExtensionPeer, { id: "synthetic", allow: true }],
  [WS_METHODS.serverSetAcpRegistryProvider, { baseUrl: "https://elsewhere.example" }],
  [WS_METHODS.scheduledTasksRotateWebhookToken, { id: "synthetic" }],
  [CLOUD_ENVIRONMENT_RPC_METHODS.sshRun, {}],
  // Each sends an enrolment code to the cloud account whose token is stored.
  [CLOUD_ENVIRONMENT_RPC_METHODS.setToken, { token: "synthetic" }],
  [CLOUD_ENVIRONMENT_RPC_METHODS.create, {}],
  [CLOUD_ENVIRONMENT_RPC_METHODS.wake, {}],
  // Both answers carry the saved ChatGPT sign-in's ID token.
  [WS_METHODS.providerAuthStart, { instanceId: "codex" }],
  [WS_METHODS.chatGptReconnectProfile, { instanceId: "codex" }],
];

/** What the check answers: the refusal's words, or "ran" when the handler was reached. */
const call = (
  method: string,
  payload: unknown,
  mayReceiveSecrets: Effect.Effect<boolean> | undefined,
  principal: typeof coordinator | undefined = coordinator,
) =>
  Effect.gen(function* () {
    const authorize = yield* RpcScopeAuthorization;
    const rpc = WsRpcGroup.requests.get(method as never);
    expect(rpc, method).toBeDefined();
    let ran = false;
    const result = yield* authorize(
      Effect.sync(() => {
        ran = true;
      }) as never,
      { rpc, payload } as never,
    ).pipe(Effect.result);
    if (result._tag === "Success") return ran ? "ran" : "not run";
    expect(ran, method).toBe(false);
    return (result.failure as { readonly message: string }).message;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcAuthorization.layer(
        FLEET_INVITE_SCOPES,
        principal,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mayReceiveSecrets,
      ),
    ),
  );

describe("owner secrets over the WebSocket", () => {
  it.effect("are refused to a machine marked as someone else's, with every join-line scope", () =>
    Effect.gen(function* () {
      for (const [method, payload] of SECRET_CALLS)
        expect(yield* call(method, payload, Effect.succeed(false)), method).toBe(
          GUEST_SECRET_REFUSAL,
        );
    }),
  );

  it.effect("are refused to another machine when nobody says whose it is", () =>
    Effect.gen(function* () {
      for (const [method, payload] of SECRET_CALLS)
        expect(yield* call(method, payload, undefined), method).toBe(GUEST_SECRET_REFUSAL);
    }),
  );

  it.effect("stay open to the owner's own machine and window", () =>
    Effect.gen(function* () {
      for (const [method, payload] of SECRET_CALLS) {
        expect(yield* call(method, payload, Effect.succeed(true)), method).toBe("ran");
        const window = yield* call(method, payload, undefined, null as never);
        expect(window, method).toBe("ran");
      }
    }),
  );

  it.effect("follow the mark as it is at each call, not as it was when the socket opened", () =>
    Effect.gen(function* () {
      let own = true;
      const now = Effect.sync(() => own);
      const ask = call(WS_METHODS.browserExtensionPairing, {}, now);
      expect(yield* ask).toBe("ran");
      own = false;
      expect(yield* ask).toBe(GUEST_SECRET_REFUSAL);
    }),
  );

  it.effect("leaves a guest what gives nothing away, such as taking secret files back", () =>
    Effect.gen(function* () {
      expect(
        yield* call(WS_METHODS.machineHandoffCopySecrets, { paths: [] }, Effect.succeed(false)),
      ).toBe("ran");
      expect(yield* call(WS_METHODS.serverGetSettings, {}, Effect.succeed(false))).toBe("ran");
    }),
  );
});
