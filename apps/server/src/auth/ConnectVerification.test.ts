// @effect-diagnostics nodeBuiltinImport:off -- only temporary policy fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@specweave-studio/contracts";
import type { ConnectVerification } from "@specweave-studio/shared/connectVerification";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ServerConfig from "../config.ts";
import { CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import {
  bindingRefused,
  requestDeviceBinding,
  requestDeviceClaim,
} from "../fleet/deviceBoundTransfers.ts";
import * as ConnectDeviceTrust from "../fleet/ConnectDeviceTrust.ts";
import {
  VerificationReader,
  readPolicyDirectory,
  verificationDirectory,
} from "./ConnectVerification.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import { makeTestDpopKey } from "./dpopProof.testkit.ts";

const destination = EnvironmentId.make("destination");
const account = "user_test";
const machine = (read: () => ConnectVerification | "off" | "blocked") =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(destination),
      }),
    ),
    Layer.provide(Layer.succeed(VerificationReader, () => async () => read())),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "independent-verification-" })),
    Layer.provide(NodeServices.layer),
  );

const setAccount = (id: string) =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(CLOUD_LINKED_USER_ID, new TextEncoder().encode(id));
  });

it.effect(
  "a prior device and its open session, file binding and tickets need current approval",
  () => {
    let policy: ConnectVerification | "off" = "off";
    return Effect.gen(function* () {
      yield* setAccount(account);
      const store = yield* SessionStore.SessionStore;
      const trust = yield* ConnectDeviceTrust.ConnectDeviceTrust;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeTestDpopKey();
      const device = {
        subject: "cloud-connect",
        method: "dpop-access-token",
        proofKeyThumbprint: key.thumbprint,
      } as const;
      const waiting = yield* trust.check(device);
      if (waiting._tag !== "refused" || !waiting.approvalCode) throw new Error("No pending code");
      yield* trust.approve({ code: waiting.approvalCode, approverKey: null, approvedBy: "owner" });
      const bound = yield* trust.bindingFor("jkt:" + key.thumbprint);
      if (!bound) throw new Error("No device binding");
      const previous = yield* store.issue(device);
      const ticket = yield* store.issueWebSocketToken(previous.sessionId);
      policy = { userId: account, issuedAt: 0, expiresAt: 10, grants: [] };
      expect((yield* Effect.flip(store.verify(previous.token)))._tag).toBe(
        "IndependentVerificationRequired",
      );
      expect((yield* Effect.flip(store.verifyWebSocketToken(ticket.token)))._tag).toBe(
        "IndependentVerificationRequired",
      );
      expect((yield* trust.checkBinding(bound))._tag).toBe("refused");
      expect(yield* trust.refuseAtMint({ thumbprint: key.thumbprint })).not.toBeNull();
      expect((yield* trust.snapshot).pending).toHaveLength(0);
      policy = { ...policy, grants: [{ purpose: "device", key: key.thumbprint, destination }] };
      const url = "https://machine.test/api/auth/session";
      const request = HttpServerRequest.fromWeb(
        new Request(url, {
          headers: {
            host: "machine.test",
            "x-forwarded-proto": "https",
            authorization: "DPoP " + previous.token,
            dpop: key.proof({ method: "GET", url, iat: 0, accessToken: previous.token }),
          },
        }),
      );
      const allowed = yield* auth.authenticateHttpRequest(request);
      expect(allowed.sessionId).toBe(previous.sessionId);
      expect((yield* trust.checkBinding(bound))._tag).toBe("allowed");
      const end = yield* auth.watchSessionEnd(allowed);
      const ended = yield* Effect.forkChild(end, { startImmediately: true });
      yield* TestClock.adjust("6 seconds");
      expect(ended.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(ended);
      expect((yield* trust.checkBinding(bound))._tag).toBe("refused");
      expect((yield* Effect.flip(store.verify(previous.token)))._tag).toBe(
        "IndependentVerificationRequired",
      );
    }).pipe(Effect.provide(machine(() => policy)), Effect.scoped);
  },
);

it.effect("a missing or invalid policy preserves only direct local recovery", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.SessionStore;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const owner = yield* store.issue({
      subject: "desktop-bootstrap",
      client: { deviceType: "desktop" },
      method: "bearer-access-token",
    });
    const local = HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1/api/auth/session", {
        headers: { authorization: "Bearer " + owner.token },
      }),
    ).modify({ remoteAddress: Option.some("127.0.0.1") });
    expect((yield* auth.authenticateHttpRequest(local)).sessionId).toBe(owner.sessionId);
    const cli = yield* auth.issueSession({ subject: "local-cli-credential", inMemory: true });
    expect(
      (yield* auth.authenticateHttpRequest(
        HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/api/auth/session", {
            headers: { authorization: "Bearer " + cli.token },
          }),
        ).modify({ remoteAddress: Option.some("127.0.0.1") }),
      )).sessionId,
    ).toBe(cli.sessionId);
    const trust = yield* ConnectDeviceTrust.ConnectDeviceTrust;
    expect(yield* bindingRefused(trust, undefined)).toBe(true);
    expect(
      yield* bindingRefused(trust, undefined).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, local),
      ),
    ).toBe(false);
    expect(
      yield* bindingRefused(trust, undefined).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          local.modify({ remoteAddress: Option.some("192.0.2.1") }),
        ),
      ),
    ).toBe(true);
    expect(yield* SessionStore.currentVerificationFields).toEqual({
      independentVerification: "blocked",
    });
    expect(
      yield* Effect.isFailure(
        auth.authenticateHttpRequest(
          local.modify({
            remoteAddress: Option.some("192.0.2.1"),
          }),
        ),
      ),
    ).toBe(true);
    expect(yield* Effect.isFailure(store.issue({ subject: "one-time-token" }))).toBe(true);
    expect(yield* Effect.isFailure(store.issue({ subject: "local-cli-credential" }))).toBe(true);
    expect(
      yield* Effect.isFailure(
        store.issue({ subject: "desktop-bootstrap", client: { deviceType: "bot" } }),
      ),
    ).toBe(true);
  }).pipe(Effect.provide(machine(() => "blocked"))),
);

it.effect("machine verification remains bound to its account and purpose across relinking", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.SessionStore;
    const issue = (subject: string) =>
      store.issue({
        subject,
        method: "dpop-access-token",
        proofKeyThumbprint: "coordinator",
        principal: { kind: "coordinator", environmentId: EnvironmentId.make("origin") },
      });
    yield* setAccount(account);
    const management = yield* issue("fleet-invitation");
    expect(yield* Effect.isFailure(issue("mcp-client"))).toBe(true);
    yield* setAccount("user_different");
    expect(yield* Effect.isFailure(store.verify(management.token))).toBe(true);
  }).pipe(
    Effect.provide(
      machine(() => ({
        userId: account,
        issuedAt: 0,
        expiresAt: 30,
        grants: [{ purpose: "management", key: "coordinator", destination }],
      })),
    ),
  ),
);

it.effect("activation closes an older remote desktop socket and retains the local owner", () => {
  let policy: "off" | "blocked" = "off";
  return Effect.gen(function* () {
    const store = yield* SessionStore.SessionStore;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const owner = yield* store.issue({
      subject: "desktop-bootstrap",
      client: { deviceType: "desktop" },
      method: "bearer-access-token",
    });
    const watch = (peer: string) =>
      Effect.gen(function* () {
        const request = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1/api/auth/session", {
            headers: { authorization: "Bearer " + owner.token },
          }),
        ).modify({ remoteAddress: Option.some(peer) });
        const session = yield* auth.authenticateHttpRequest(request);
        const end = yield* auth
          .watchSessionEnd(session)
          .pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
        return yield* Effect.forkChild(end, { startImmediately: true });
      });
    const local = yield* watch("127.0.0.1");
    const remote = yield* watch("192.0.2.1");
    policy = "blocked";
    yield* TestClock.adjust("31 seconds");
    yield* Fiber.join(remote);
    expect(local.pollUnsafe()).toBeUndefined();
  }).pipe(Effect.provide(machine(() => policy)), Effect.scoped);
});

it("canonicalizes state aliases and latches an invalid first opt-in", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "verification-policy-"));
  try {
    const real = NodePath.join(dir, "state");
    const alias = NodePath.join(dir, "alias");
    NodeFS.mkdirSync(real);
    NodeFS.symlinkSync(real, alias, "junction");
    expect(verificationDirectory(real, "darwin")).toBe(verificationDirectory(alias, "darwin"));
    const marker = NodePath.join(dir, "marker");
    const read = readPolicyDirectory(marker, "darwin");
    expect(await read()).toBe("off");
    NodeFS.writeFileSync(marker, "invalid");
    expect(await read()).toBe("blocked");
    NodeFS.unlinkSync(marker);
    expect(await read()).toBe("blocked");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it.effect("protected copies and worker URLs require their original live session on every use", () =>
  Effect.gen(function* () {
    yield* setAccount(account);
    const store = yield* SessionStore.SessionStore;
    const trust = yield* ConnectDeviceTrust.ConnectDeviceTrust;
    const owner = yield* store.issue({
      subject: "desktop-bootstrap",
      client: { deviceType: "desktop" },
      method: "bearer-access-token",
    });
    const worker = yield* store.issue({
      subject: "mcp-client",
      proofKeyThumbprint: "worker",
      method: "dpop-access-token",
    });
    const copy = yield* requestDeviceBinding(trust).pipe(
      Effect.provideService(ConnectDeviceTrust.RequestTransferSession, {
        kind: "owner",
        sessionId: owner.sessionId,
      }),
    );
    const url = yield* requestDeviceClaim(trust).pipe(
      Effect.provideService(McpInvocationContext, {
        environmentId: destination,
        capabilities: new Set<never>(),
        issuedAt: 0,
        requestNamespace: "test",
        thread: undefined,
        client: { sessionId: worker.sessionId, access: "read-only", label: "test" },
      }),
    );
    if (!copy || !url) throw new Error("missing session binding");
    expect(yield* bindingRefused(trust, undefined)).toBe(true);
    expect(yield* bindingRefused(trust, copy)).toBe(false);
    expect(yield* bindingRefused(trust, url)).toBe(false);
    expect(
      yield* requestDeviceBinding(trust).pipe(
        Effect.provideService(ConnectDeviceTrust.RequestTransferSession, {
          kind: "worker",
          sessionId: owner.sessionId,
        }),
      ),
    ).toBeNull();
    yield* store.revoke(owner.sessionId);
    expect(yield* bindingRefused(trust, copy)).toBe(true);
    yield* TestClock.adjust("31 seconds");
    expect(yield* bindingRefused(trust, url)).toBe(true);
  }).pipe(
    Effect.provide(
      machine(() => ({
        userId: account,
        issuedAt: 0,
        expiresAt: 30,
        grants: [{ purpose: "worker", key: "worker", destination }],
      })),
    ),
  ),
);

it.effect(
  "denied browser and token requests leave a one-time code usable by the approved key",
  () => {
    const key = makeTestDpopKey();
    const grant = { purpose: "device", key: key.thumbprint, destination } as const;
    return Effect.gen(function* () {
      yield* setAccount(account);
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const pairing = yield* auth.createPairingLink({
        subject: "cloud-connect",
        proofKeyThumbprint: key.thumbprint,
      });
      const client = { deviceType: "desktop" } as const;
      expect((yield* Effect.flip(auth.createBrowserSession(pairing.credential, client)))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
      const exchange = (proofKeyThumbprint: string) =>
        auth.exchangeBootstrapCredentialForAccessToken(pairing.credential, undefined, client, {
          proofKeyThumbprint,
        });
      expect((yield* Effect.flip(exchange("unapproved")))._tag).toBe(
        "ServerAuthInvalidCredentialError",
      );
      expect((yield* exchange(key.thumbprint)).token_type).toBe("DPoP");
      expect(yield* Effect.isFailure(exchange(key.thumbprint))).toBe(true);
    }).pipe(
      Effect.provide(
        machine(() => ({
          userId: account,
          issuedAt: 0,
          expiresAt: 30,
          grants: [grant],
        })),
      ),
    );
  },
);
