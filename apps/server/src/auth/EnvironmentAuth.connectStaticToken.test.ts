import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeTestDpopKey } from "./dpopProof.testkit.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const makeAuthLayer = () => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "studio-connect-static-token-",
  });
  return EnvironmentAuth.layer.pipe(
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(layerConfig),
    Layer.provide(NodeServices.layer),
  );
};

const mcpRequest = (input: {
  readonly url: string;
  readonly host: string;
  readonly authorization: string;
  readonly dpop?: string;
  readonly cfRay?: string;
}) =>
  HttpServerRequest.fromWeb(
    new Request(input.url, {
      method: "POST",
      headers: {
        host: input.host,
        ...(input.url.startsWith("https://") ? { "x-forwarded-proto": "https" } : {}),
        authorization: input.authorization,
        ...(input.dpop ? { dpop: input.dpop } : {}),
        ...(input.cfRay ? { "cf-ray": input.cfRay } : {}),
      },
    }),
  );

describe("EnvironmentAuth static MCP tokens over Connect (2154 T-02)", () => {
  it.live("refuses an unbound full-access static bearer token arriving over Connect", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const minted = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
        label: "remote-bot",
        access: "full-access",
      });
      expect(minted.tokenType).toBe("Bearer");

      // Over Connect (Cloudflare header / managed endpoint host): refused.
      const overConnect = yield* Effect.exit(
        auth.authenticateMcpClient(
          mcpRequest({
            url: "https://env-1.connect.spec-weave.com/mcp",
            host: "env-1.connect.spec-weave.com",
            authorization: `Bearer ${minted.token}`,
            cfRay: "9000-iad",
          }),
        ),
      );
      expect(overConnect._tag).toBe("Failure");

      // Same unbound full-access bearer on local loopback / Tailscale: still allowed.
      const local = yield* auth.authenticateMcpClient(
        mcpRequest({
          url: "http://127.0.0.1:3773/mcp",
          host: "127.0.0.1:3773",
          authorization: `Bearer ${minted.token}`,
        }),
      );
      expect(local.access).toBe("full-access");
    }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.live("allows unbound static bearer tokens at auto or below over Connect", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      for (const access of [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
      ] as const) {
        const minted = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: `bot-${access}`,
          access,
        });
        const verified = yield* auth.authenticateMcpClient(
          mcpRequest({
            url: "https://env-1.connect.spec-weave.com/mcp",
            host: "env-1.connect.spec-weave.com",
            authorization: `Bearer ${minted.token}`,
            cfRay: "9001-iad",
          }),
        );
        expect(verified.access).toBe(access);
      }
    }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.live(
    "allows a DPoP-bound full-access static token over Connect only with a valid DPoP proof",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeTestDpopKey();
        const wrongKey = makeTestDpopKey();
        const minted = yield* EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "dpop-full-access",
          access: "full-access",
          proofKeyThumbprint: key.thumbprint,
        });
        expect(minted.tokenType).toBe("DPoP");

        const url = "https://env-1.connect.spec-weave.com/mcp";
        const host = "env-1.connect.spec-weave.com";

        // Valid DPoP proof with matching key: accepted over Connect.
        const ok = yield* auth.authenticateMcpClient(
          mcpRequest({
            url,
            host,
            authorization: `DPoP ${minted.token}`,
            dpop: key.proof({ method: "POST", url, accessToken: minted.token }),
            cfRay: "9002-iad",
          }),
        );
        expect(ok.access).toBe("full-access");

        // Presented as Bearer without DPoP: refused.
        const asBearer = yield* Effect.exit(
          auth.authenticateMcpClient(
            mcpRequest({
              url,
              host,
              authorization: `Bearer ${minted.token}`,
              cfRay: "9003-iad",
            }),
          ),
        );
        expect(asBearer._tag).toBe("Failure");

        // Presented with a proof signed by another key: refused.
        const badProof = yield* Effect.exit(
          auth.authenticateMcpClient(
            mcpRequest({
              url,
              host,
              authorization: `DPoP ${minted.token}`,
              dpop: wrongKey.proof({ method: "POST", url, accessToken: minted.token }),
              cfRay: "9004-iad",
            }),
          ),
        );
        expect(badProof._tag).toBe("Failure");
      }).pipe(Effect.provide(makeAuthLayer())),
  );

  it.live("rejects a malformed proofKeyThumbprint at static token creation", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const result = yield* Effect.exit(
        EnvironmentAuth.mintStaticMcpClientToken(auth, {
          label: "bad-key",
          access: "full-access",
          proofKeyThumbprint: "not-a-thumbprint",
        }),
      );
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.provide(makeAuthLayer())),
  );
});
