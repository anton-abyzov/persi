import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const makeAuthLayer = () => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "studio-static-mcp-token-store-",
  });
  return EnvironmentAuth.layer.pipe(
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(layerConfig),
    Layer.provide(NodeServices.layer),
  );
};

const localMcpRequest = (token: string) =>
  HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1:3773/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3773",
        authorization: `Bearer ${token}`,
      },
    }),
  );

describe("Static MCP token scope, notices, and one-click reissue (2154 T-03)", () => {
  it.live(
    "enforces default-off fleet, preserves project allowlist, and rejects empty allowlist",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const projA = ProjectId.make("proj-a");
        const projB = ProjectId.make("proj-b");

        // Empty allowlist is refused so callers do not accidentally mint an unscoped token.
        const emptyExit = yield* Effect.exit(
          EnvironmentAuth.mintStaticMcpClientToken(auth, {
            label: "bad-bot",
            access: "auto",
            projectIds: [],
          }),
        );
        expect(emptyExit._tag).toBe("Failure");

        // Default static token: fleet disabled, project allowlist preserved & deduplicated.
        const minted = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "scoped-bot",
          access: "auto",
          projectIds: [projA, projB, projA],
        });
        expect(minted.allowFleet).toBe(false);
        expect(minted.projectIds).toEqual([projA, projB]);

        const verified = yield* auth.authenticateMcpClient(localMcpRequest(minted.token));
        expect(verified.staticToken).toBe(true);
        expect(verified.allowFleet).toBe(false);
        expect(verified.projectIds).toEqual([projA, projB]);

        // Explicit fleet opt-in works as a positive control.
        const fleetMinted = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "fleet-bot",
          access: "auto",
          allowFleet: true,
        });
        expect(fleetMinted.allowFleet).toBe(true);
        const fleetVerified = yield* auth.authenticateMcpClient(localMcpRequest(fleetMinted.token));
        expect(fleetVerified.staticToken).toBe(true);
        expect(fleetVerified.allowFleet).toBe(true);
        expect(fleetVerified.projectIds).toBeUndefined();
      }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.live(
    "surfaces narrowed legacy tokens and revoked static tokens, and clears them on one-click reissue",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const projA = ProjectId.make("proj-a");

        // Simulate a pre-hardening legacy static token (no `source` claim, bot metadata).
        const legacy = yield* auth.issueMcpClientSession({
          label: "legacy-bot",
          access: "full-access",
          client: { label: "legacy-bot", deviceType: "bot" },
        });

        // Legacy static token authenticates with staticToken=true and fleet disabled by default.
        const legacyVerified = yield* auth.authenticateMcpClient(localMcpRequest(legacy.token));
        expect(legacyVerified.staticToken).toBe(true);
        expect(legacyVerified.allowFleet).toBe(false);

        // Owner notices include the narrowed legacy static token.
        const initialNotices = yield* auth.listStaticMcpTokenNotices!();
        const legacyNotice = initialNotices.find((n) => n.sessionId === legacy.sessionId);
        expect(legacyNotice).toBeDefined();
        expect(legacyNotice?.status).toBe("narrowed");
        expect(legacyNotice?.reasons).toContain("fleet_disabled_by_default");
        expect(legacyNotice?.reasons).toContain("connect_dpop_required");

        // One-click reissue replaces and revokes the legacy token, clearing the notice.
        const reissued = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "legacy-bot",
          access: "auto",
          projectIds: [projA],
          allowFleet: false,
          replacesSessionId: legacy.sessionId,
        });
        const oldLegacyAuth = yield* Effect.exit(
          auth.authenticateMcpClient(localMcpRequest(legacy.token)),
        );
        expect(oldLegacyAuth._tag).toBe("Failure");
        const noticesAfterReissue = yield* auth.listStaticMcpTokenNotices!();
        expect(noticesAfterReissue.find((n) => n.sessionId === legacy.sessionId)).toBeUndefined();

        // Revoking the reissued token surfaces it as a "revoked" notice for one-click reissue.
        expect(yield* auth.revokeSession(reissued.sessionId)).toBe(true);
        const noticesAfterRevoke = yield* auth.listStaticMcpTokenNotices!();
        const revokedNotice = noticesAfterRevoke.find((n) => n.sessionId === reissued.sessionId);
        expect(revokedNotice).toBeDefined();
        expect(revokedNotice?.status).toBe("revoked");
        expect(revokedNotice?.reasons).toEqual(["revoked"]);
        expect(revokedNotice?.projectIds).toEqual([projA]);

        // Reissuing the revoked token clears its revoked notice too.
        const secondReissue = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "legacy-bot",
          access: "auto",
          projectIds: [projA],
          allowFleet: false,
          replacesSessionId: reissued.sessionId,
        });
        expect(secondReissue.sessionId).not.toBe(reissued.sessionId);
        const noticesAfterSecond = yield* auth.listStaticMcpTokenNotices!();
        expect(noticesAfterSecond.find((n) => n.sessionId === reissued.sessionId)).toBeUndefined();
      }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.live(
    "keeps OAuth clients and coordinator grants untouched and refuses replacing coordinator grants",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;

        const oauth = yield* auth.issueMcpClientSession({
          label: "Claude Desktop",
          access: "auto",
          source: "oauth",
          client: { label: "Claude Desktop", deviceType: "bot", userAgent: "Claude/1.0" },
        });
        const oauthVerified = yield* auth.authenticateMcpClient(localMcpRequest(oauth.token));
        expect(oauthVerified.staticToken).toBeUndefined();
        expect(oauthVerified.allowFleet).toBe(true);

        const coordinator = yield* auth.issueMcpClientSession({
          label: "Persi workers · m4",
          access: "full-access",
          principal: { kind: "coordinator", environmentId: EnvironmentId.make("env-m4") },
          client: { label: "Persi workers · m4", deviceType: "bot" },
        });
        const coordVerified = yield* auth.authenticateMcpClient(localMcpRequest(coordinator.token));
        expect(coordVerified.staticToken).toBeUndefined();
        expect(coordVerified.allowFleet).toBe(true);

        // Cannot use static reissue to revoke/replace a coordinator grant.
        const replaceCoordExit = yield* Effect.exit(
          EnvironmentAuth.mintStaticMcpClientToken(auth, {
            label: "sneaky",
            access: "auto",
            replacesSessionId: coordinator.sessionId,
          }),
        );
        expect(replaceCoordExit._tag).toBe("Failure");
      }).pipe(Effect.provide(makeAuthLayer())),
  );
});
