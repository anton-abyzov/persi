/**
 * A machine the owner marked as someone else's keeps that mark, and its limits,
 * when it joins with a join line: driven through the real invite and redeem
 * routes, the real auth service and the real grant store. Synthetic ids only.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
  EnvironmentId,
} from "@specweave-studio/contracts";
import type { StudioWorkGrantsSnapshot } from "@specweave-studio/contracts/studioFleet";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { ChildProcessSpawner } from "effect/process";

import * as CredentialFailureLimiter from "../auth/CredentialFailureLimiter.ts";
import { makeTestDpopKey } from "../auth/dpopProof.testkit.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_ENDPOINT_PUBLIC_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
} from "../cloud/config.ts";
import * as Config from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { persistServerRuntimeState } from "../serverRuntimeState.ts";
import * as FleetHttp from "../studioFleetHttp.ts";
import { FLEET_INVITE_MAKER_SCOPES } from "../studioFleetInvite.ts";
import { decodeFleetJoinCode } from "../studioFleetJoin.ts";
import * as FleetTargets from "./FleetTargets.ts";
import * as FleetWorkerGrants from "./FleetWorkerGrants.ts";
import * as WorkGrants from "./WorkGrants.ts";

const WORKER = EnvironmentId.make("env-worker");
const COORDINATOR = EnvironmentId.make("env-coordinator");
const CONNECT_HOST = "prod-0123456789abcdef.spec-weave.com";
const CONNECT = `https://${CONNECT_HOST}`;
const LOCAL = "http://127.0.0.1:8319";
const GRANTS_PATH = "/api/studio/fleet/work-grants";

class JoinHttpApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.studioFleet) {}

const config = Config.layerTest(process.cwd(), { prefix: "studio-work-grant-other-" }).pipe(
  Layer.provide(NodeServices.layer),
);
const auth = EnvironmentAuth.layer.pipe(
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(WORKER),
    }),
  ),
  Layer.provideMerge(config),
);
const store = WorkGrants.layer.pipe(
  Layer.provideMerge(auth),
  Layer.provideMerge(NodeServices.layer),
);

/** The Connect address answers as this worker; nothing else is reachable. */
const connectFetch = Layer.succeed(FetchHttpClient.Fetch, (async (url: string | URL | Request) => {
  if (new URL(url instanceof Request ? url.url : String(url)).origin !== CONNECT)
    throw new TypeError("unreachable");
  return Response.json({
    environmentId: WORKER,
    label: "Worker",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.1.0-test",
    orchestrationProtocolVersion: 2,
    capabilities: { repositoryIdentity: true },
  });
}) as typeof fetch);
const serverEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getEnvironmentId: Effect.succeed(WORKER),
  getDescriptor: Effect.succeed({ environmentId: WORKER, label: "Worker" } as never),
});
const noTailscale = Layer.merge(
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          cause: new Error("not installed"),
        }),
      ),
    ),
  ),
  Layer.succeed(HostProcessPlatform, "linux"),
);

interface Services {
  readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly grants: WorkGrants.WorkGrantsShape;
  readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
  readonly config: Config.ServerConfig["Service"];
}

const makeRoutes = (capture: (services: Services) => void) =>
  Layer.mergeAll(
    Layer.effectDiscard(
      Effect.gen(function* () {
        capture({
          auth: yield* EnvironmentAuth.EnvironmentAuth,
          grants: yield* WorkGrants.WorkGrants,
          secrets: yield* ServerSecretStore.ServerSecretStore,
          config: yield* Config.ServerConfig,
        });
      }),
    ),
    HttpApiBuilder.layer(JoinHttpApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(
        FleetHttp.layer.pipe(
          Layer.provide(serverEnvironment),
          Layer.provide(noTailscale),
          Layer.provide(FetchHttpClient.layer.pipe(Layer.provide(connectFetch))),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getShellSnapshot: () => Effect.succeed({ threads: [] } as never),
              }),
              Layer.mock(ProjectService.ProjectService)({
                snapshot: Effect.succeed({ projects: [] } as never),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([] as never),
              }),
              FleetTargets.layer.pipe(Layer.provide(connectFetch)),
            ),
          ),
          Layer.provide(
            FleetWorkerGrants.layer.pipe(
              Layer.provide(FleetTargets.layer.pipe(Layer.provide(connectFetch))),
              Layer.provide(serverEnvironment),
            ),
          ),
        ),
      ),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
    Layer.provide(CredentialFailureLimiter.layer),
    Layer.provideMerge(store),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

/** The owner's app and the joining machine, against one worker's real routes. */
const withWorker = <A, E>(
  use: (worker: {
    readonly services: Services;
    /** The owner's own request, as Settings > Machines sends it. */
    readonly owner: (path: string, body?: unknown) => Effect.Effect<Response>;
    /** The owner makes a join line for the coordinator. */
    readonly makeLine: Effect.Effect<string>;
    /** The coordinator redeems a line and gets its management token. */
    readonly redeem: (line: string) => Effect.Effect<string>;
    /** The coordinator's request with its management token. */
    readonly manager: (token: string, path: string, body: unknown) => Effect.Effect<Response>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const context = Context.make(Crypto.Crypto, yield* Crypto.Crypto);
    let captured: Services | undefined;
    const routes = makeRoutes((services) => {
      captured = services;
    });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (web) =>
        Effect.gen(function* () {
          const call = (path: string, init?: RequestInit) =>
            Effect.promise(() => web.handler(new Request(`${LOCAL}${path}`, init), context));
          // The router builds its layer on first request.
          yield* call("/api/auth/session");
          const services = captured!;
          const secret = (name: string, value: unknown) =>
            services.secrets.set(
              name,
              new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)),
            );
          yield* secret(CLOUD_ENDPOINT_RUNTIME_CONFIG, {
            providerKind: "cloudflare_tunnel",
            connectorToken: "synthetic-connector",
            tunnelId: "synthetic-tunnel",
          });
          yield* secret(CLOUD_LINKED_USER_ID, "synthetic-user");
          yield* secret(CLOUD_ENDPOINT_PUBLIC_ORIGIN, {
            origin: CONNECT,
            source: "link",
            recordedAt: "2026-10-18T00:00:00.000Z",
          });
          yield* persistServerRuntimeState({
            path: services.config.serverRuntimeStatePath,
            state: {
              version: 1,
              pid: process.pid,
              port: 8319,
              origin: LOCAL,
              startedAt: "2026-10-18T00:00:00.000Z",
            },
          });
          const ownerSession = yield* services.auth.issueSession({
            subject: "local-owner",
            scopes: [
              ...new Set([
                ...AuthStandardClientScopes,
                ...FLEET_INVITE_MAKER_SCOPES,
                AuthAccessReadScope,
              ]),
            ],
            label: "Owner",
          });
          const owner = (path: string, body?: unknown) =>
            call(path, {
              method: body === undefined ? "GET" : "POST",
              headers: {
                host: "localhost:8319",
                authorization: `Bearer ${ownerSession.token}`,
                "content-type": "application/json",
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
          const key = makeTestDpopKey();
          const connectPost = (path: string, body: unknown, token?: string) =>
            call(path, {
              method: "POST",
              headers: {
                host: CONNECT_HOST,
                "x-forwarded-proto": "https",
                "content-type": "application/json",
                ...(token === undefined ? {} : { authorization: `DPoP ${token}` }),
                dpop: key.proof({
                  method: "POST",
                  url: `${CONNECT}${path}`,
                  ...(token === undefined ? {} : { accessToken: token }),
                }),
              },
              body: JSON.stringify(body),
            });
          return yield* use({
            services,
            owner,
            makeLine: Effect.gen(function* () {
              const response = yield* owner("/api/studio/fleet/invite", {
                coordinatorEnvironmentId: COORDINATOR,
                via: "connect",
              });
              expect(response.status).toBe(200);
              return (yield* Effect.promise(() => response.json() as Promise<{ code: string }>))
                .code;
            }),
            redeem: (line) =>
              Effect.gen(function* () {
                const decoded = decodeFleetJoinCode(line);
                if (!("redeem" in decoded)) throw new Error("expected a v2 line");
                const response = yield* connectPost("/api/studio/fleet/invitation/redeem", {
                  credential: decoded.redeem,
                  coordinatorEnvironmentId: COORDINATOR,
                });
                expect(response.status).toBe(200);
                return (yield* Effect.promise(
                  () => response.json() as Promise<{ managementToken: string }>,
                )).managementToken;
              }),
            manager: (token, path, body) => connectPost(path, body, token),
          });
        }),
      (web) => Effect.promise(() => web.dispose()),
    );
  }).pipe(Effect.provide(NodeServices.layer));

type Worker = Parameters<Parameters<typeof withWorker>[0]>[0];

const markSomeoneElses = (worker: Worker) =>
  Effect.gen(function* () {
    const response = yield* worker.owner(`${GRANTS_PATH}/update`, {
      coordinatorEnvironmentId: COORDINATOR,
      owner: "other",
      projects: { kind: "linked" },
    });
    expect(response.status).toBe(200);
  });

/** What the coordinator may do here, by every way the server reads it. */
const expectSomeoneElses = (worker: Worker) =>
  Effect.gen(function* () {
    const { grants, auth: sessions } = worker.services;
    // It does hold a management key: the state that used to reset the mark.
    expect([...(yield* grants.managers)]).toEqual([COORDINATOR]);
    const limited = {
      owner: "other",
      projects: { kind: "linked" },
      accounts: { kind: "none" },
      kind: "team",
      routines: false,
      messageThreads: false,
    };
    expect(yield* grants.forCoordinator(COORDINATOR)).toMatchObject({ ...limited, revoked: false });
    const work = yield* sessions.issueSession({
      subject: EnvironmentAuth.MCP_CLIENT_SUBJECT,
      principal: { kind: "coordinator", environmentId: COORDINATOR },
      scopes: [AuthOrchestrationReadScope],
      label: `fleet-worker:${COORDINATOR}`,
    });
    expect(
      yield* grants.forClient({
        principal: { kind: "coordinator", environmentId: COORDINATOR },
        label: work.client.label ?? "",
        access: "full-access",
      }),
    ).toMatchObject({ ...limited, revoked: false });
    const response = yield* worker.owner(GRANTS_PATH);
    expect(response.status).toBe(200);
    const snapshot = yield* Effect.promise(
      () => response.json() as Promise<StudioWorkGrantsSnapshot>,
    );
    expect(snapshot.grants).toHaveLength(1);
    expect(snapshot.grants[0]).toMatchObject({ ...limited, status: "active" });
    // Saved, not only shown.
    expect((yield* grants.policies)[0]).toMatchObject({
      owner: "other",
      projects: { kind: "linked" },
      accounts: { kind: "none" },
    });
  });

describe("a machine marked as someone else's that joins with a join line", () => {
  it.live("keeps the mark on its first join", () =>
    withWorker((worker) =>
      Effect.gen(function* () {
        // It ran work here before it ever held a management key.
        yield* worker.services.grants.forCoordinator(COORDINATOR);
        yield* markSomeoneElses(worker);
        yield* worker.redeem(yield* worker.makeLine);
        yield* expectSomeoneElses(worker);
      }),
    ),
  );

  it.live("keeps the mark when it joins again, also after Stop", () =>
    withWorker((worker) =>
      Effect.gen(function* () {
        yield* worker.redeem(yield* worker.makeLine);
        // Unmarked, a machine that manages this one is the owner's own.
        expect(yield* worker.services.grants.forCoordinator(COORDINATOR)).toMatchObject({
          kind: "own",
          projects: { kind: "all" },
        });
        yield* markSomeoneElses(worker);
        yield* expectSomeoneElses(worker);
        yield* worker.redeem(yield* worker.makeLine);
        yield* expectSomeoneElses(worker);

        const stop = yield* worker.owner(`${GRANTS_PATH}/revoke`, {
          coordinatorEnvironmentId: COORDINATOR,
        });
        expect(stop.status).toBe(200);
        yield* worker.redeem(yield* worker.makeLine);
        yield* expectSomeoneElses(worker);
      }),
    ),
  );

  it.live("keeps the mark when the line was made before the mark changed", () =>
    withWorker((worker) =>
      Effect.gen(function* () {
        yield* worker.services.grants.forCoordinator(COORDINATOR);
        const line = yield* worker.makeLine;
        yield* markSomeoneElses(worker);
        yield* worker.redeem(line);
        yield* expectSomeoneElses(worker);
      }),
    ),
  );

  it.live("cannot change its own mark with the key the line gave it", () =>
    withWorker((worker) =>
      Effect.gen(function* () {
        const token = yield* worker.redeem(yield* worker.makeLine);
        yield* worker.services.grants.forCoordinator(COORDINATOR);
        yield* markSomeoneElses(worker);
        const response = yield* worker.manager(token, `${GRANTS_PATH}/update`, {
          coordinatorEnvironmentId: COORDINATOR,
          owner: "self",
          projects: { kind: "all" },
          accounts: { kind: "all" },
        });
        expect(response.status).toBe(403);
        yield* expectSomeoneElses(worker);
      }),
    ),
  );

  it.live("becomes the owner's own again only by the owner's choice", () =>
    withWorker((worker) =>
      Effect.gen(function* () {
        yield* worker.redeem(yield* worker.makeLine);
        yield* worker.services.grants.forCoordinator(COORDINATOR);
        yield* markSomeoneElses(worker);
        yield* expectSomeoneElses(worker);
        const response = yield* worker.owner(`${GRANTS_PATH}/update`, {
          coordinatorEnvironmentId: COORDINATOR,
          owner: "self",
        });
        expect(response.status).toBe(200);
        expect(yield* worker.services.grants.forCoordinator(COORDINATOR)).toMatchObject({
          owner: "self",
          kind: "own",
          projects: { kind: "all" },
          accounts: { kind: "all" },
        });
      }),
    ),
  );
});

describe("when the marks cannot be read", () => {
  const principal = { kind: "coordinator" as const, environmentId: COORDINATOR };
  /** A joined, working coordinator marked as someone else's, and the file that says so. */
  const marked = Effect.gen(function* () {
    const sessions = yield* EnvironmentAuth.EnvironmentAuth;
    const grants = yield* WorkGrants.WorkGrants;
    for (const subject of [
      EnvironmentAuth.FLEET_INVITATION_SUBJECT,
      EnvironmentAuth.MCP_CLIENT_SUBJECT,
    ])
      yield* sessions.issueSession({
        subject,
        principal,
        scopes: [AuthOrchestrationReadScope],
        label: "synthetic",
      });
    yield* grants.forCoordinator(COORDINATOR);
    yield* grants.update({ coordinatorEnvironmentId: COORDINATOR, owner: "other" });
    const path = yield* Path.Path;
    return path.join((yield* Config.ServerConfig).stateDir, "work-grants.json");
  });
  const expectRefused = (grants: WorkGrants.WorkGrantsShape) =>
    Effect.gen(function* () {
      const results = [
        yield* Effect.result(grants.forCoordinator(COORDINATOR)),
        yield* Effect.result(
          grants.forClient({ principal, label: "synthetic", access: "full-access" }),
        ),
        yield* Effect.result(grants.policies),
      ];
      expect(results.map((result) => result._tag)).toEqual(["Failure", "Failure", "Failure"]);
    });

  it.live("refuses, and grants nothing new, when the saved marks are gone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const file = yield* marked;
      yield* fileSystem.remove(file);
      yield* expectRefused(yield* WorkGrants.WorkGrants);
      // The same after a restart: it is not taken for a first start.
      yield* expectRefused(yield* WorkGrants.make);
      expect(yield* fileSystem.exists(file)).toBe(false);
    }).pipe(Effect.provide(store)),
  );

  it.live("refuses, and keeps the file, when the saved marks are damaged", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const file = yield* marked;
      yield* fileSystem.writeFileString(file, '{"version":1,"policies":[');
      yield* expectRefused(yield* WorkGrants.WorkGrants);
      yield* expectRefused(yield* WorkGrants.make);
      expect(yield* fileSystem.readFileString(file)).toBe('{"version":1,"policies":[');
    }).pipe(Effect.provide(store)),
  );

  it.live("protects a file saved by an earlier version from its first read on", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* marked;
      yield* fileSystem.remove(path.join(path.dirname(file), "work-grants.initialized"));
      const restarted = yield* WorkGrants.make;
      expect((yield* restarted.forCoordinator(COORDINATOR)).owner).toBe("other");
      yield* fileSystem.remove(file);
      yield* expectRefused(yield* WorkGrants.make);
    }).pipe(Effect.provide(store)),
  );
});
