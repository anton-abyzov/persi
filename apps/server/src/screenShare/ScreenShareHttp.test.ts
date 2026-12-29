// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetch:off globalFetchInEffect:off cryptoRandomUUIDInEffect:off - serves real WebSocket upgrades from a Node HTTP server on the wall clock: proofs and signed handshakes carry real time.
/**
 * The two screen sharing routes over real sockets (1490): a real Node HTTP
 * server, the real sign-in checks, sessions minted through the session store
 * and sockets opened with a `wsTicket`, the way the app and a viewer open them.
 * The relay's and the session's own rules are tested next to them; this file
 * proves the glue between a socket and those rules runs.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  encodeScreenShareHostFrame,
  packScreenShareUnlock,
  decodeScreenShareHostFrame,
  MACHINE_COLOR_IDS,
  SCREEN_SHARE_ACCESS_PATH,
  SCREEN_SHARE_CLOSE_ENDED,
  SCREEN_SHARE_CLOSE_REFUSED,
  SCREEN_SHARE_HOST_HELLO_MS,
  SCREEN_SHARE_HOST_PATH,
  EnvironmentId,
  SCREEN_SHARE_ASK_SETUP_PATH,
  SCREEN_SHARE_MAX_WAITING,
  SCREEN_SHARE_READINESS_PATH,
  SCREEN_SHARE_RECORD,
  SCREEN_SHARE_RELAY_OPENS,
  SCREEN_SHARE_ROUTE_PREFIX,
  SCREEN_SHARE_TAKE_BACK_PATH,
  SCREEN_SHARE_VIEW_PATH,
  SCREEN_SHARE_WIRE,
} from "@specweave-studio/contracts";
import {
  currentDesktopBootstrapToken,
  currentScreenShareHostProof,
} from "@specweave-studio/shared/desktopBootstrapToken";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@specweave-studio/shared/dpop";
import {
  acceptScreenShareProof,
  answerScreenShareChallenge,
  makeScreenShareKnock,
  makeScreenShareOpener,
  makeScreenShareSealer,
  newScreenShareMachineKey,
  startScreenShareTarget,
  startScreenShareViewer,
} from "@specweave-studio/shared/screenShareChannel";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { signSystemHostProof } from "@specweave-studio/shared/systemHostProof";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import type * as Scope from "effect/Scope";
import { HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import { DESKTOP_OWNER_SUBJECT } from "../auth/deviceApprover.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ConnectDeviceTrust from "../fleet/ConnectDeviceTrust.ts";
import { writeFleetList } from "../fleet/linkedMachineNames.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { routeLayer } from "./ScreenShareHttp.ts";
import { SystemHostKeyFile } from "./systemHostKey.ts";

const SECRET = "launch-secret-for-this-test";
const ON = { t: "status", status: { enabled: true, supported: true, busy: false } };
/** 2101: the same from a host that takes access back when it is told to. */
const TAKES_BACK = { t: "status", status: { ...ON.status, takesBack: true } };
/** The routes a person's approved device may post to, and nobody else. */
const PERSON_ROUTES = [
  SCREEN_SHARE_READINESS_PATH,
  SCREEN_SHARE_ASK_SETUP_PATH,
  SCREEN_SHARE_ACCESS_PATH,
  SCREEN_SHARE_TAKE_BACK_PATH,
];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A device with a real P-256 key, the way a viewer holds one. */
const makeDevice = Effect.promise(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: exported.x!, y: exported.y! } as DpopPublicJwk;
  const sign = async (data: Uint8Array<ArrayBuffer>) =>
    new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data),
    );
  const jws = async (header: Record<string, unknown>, payload: Record<string, unknown>) => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = `${part({ ...header, alg: "ES256", jwk })}.${part(payload)}`;
    return `${signed}.${Buffer.from(await sign(encoder.encode(signed))).toString("base64url")}`;
  };
  return { jwk, thumbprint: computeDpopJwkThumbprint(jwk), sign, jws };
});

/** Another of the owner's machines, as this machine's fleet list holds it. */
const OFFICE = "env-office-machine";

/** 1519: what the screen sharing routes log about refusals, to prove each one leaves a line. */
const refusalLines: Array<string> = [];
const routeLog: Array<string> = [];
const refusalLogger = Logger.layer(
  [
    Logger.make(({ message, fiber }) => {
      const text = JSON.stringify(message);
      routeLog.push(text, JSON.stringify(fiber.getRef(References.CurrentLogAnnotations)));
      if (!text.includes("Refused a screen sharing setup request")) return;
      refusalLines.push(
        `${text} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`,
      );
    }),
  ],
  { mergeWithExisting: false },
);

/** `system`: a Linux machine (or the named one) whose screen service has its key at `path`. */
const startServer = (
  thumbprint: string,
  system?: { readonly path: string; readonly platform?: NodeJS.Platform },
) =>
  Effect.gen(function* () {
    const config = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.gen(function* () {
        const base = yield* ServerConfig.ServerConfig;
        return ServerConfig.ServerConfig.of({ ...base, desktopBootstrapSecret: SECRET });
      }),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "studio-screen-share-http-test-" }),
      ),
    );
    // The routes ask only for this machine's id; it comes from the real identity.
    // Given to the routes alone: sign-in reads the descriptor where it finds one.
    const environment = Layer.effect(
      ServerEnvironment.ServerEnvironment,
      Effect.gen(function* () {
        const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
        return ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: identity.getEnvironmentId,
          getDescriptor: Effect.die("The screen sharing routes do not read the descriptor."),
        });
      }),
    );
    const settings = ServerSettings.layerTest();
    const routes = routeLayer.pipe(
      Layer.provide(Layer.succeed(HostProcessPlatform, system?.platform ?? "linux")),
      Layer.provide(
        Layer.succeed(SystemHostKeyFile, {
          path: system?.path ?? "/nonexistent/screen-host.pub",
          ownerUid: process.getuid?.() ?? 0,
        }),
      ),
    );
    const context = yield* Layer.build(
      HttpRouter.serve(
        (system === undefined ? routeLayer : routes).pipe(
          Layer.provide(environment),
          Layer.provide(settings),
        ),
        {
          disableListenLog: true,
          disableLogger: true,
        },
      ).pipe(
        Layer.provide(refusalLogger),
        Layer.provideMerge(EnvironmentAuth.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerEnvironment.layerIdentity),
        Layer.provideMerge(config),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
        ),
      ),
    );
    const address = Context.get(context, HttpServer.HttpServer).address;
    const port = NetAddress.isInetAddress(address) ? address.port : 0;
    const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
    const sessions = Context.get(context, SessionStore.SessionStore);
    const environmentId = yield* Context.get(context, ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    // The real approved list: the device asks once as "Work laptop", gets a code,
    // and a person at this machine types it. That is the name the list keeps.
    const trust = Context.get(context, ConnectDeviceTrust.ConnectDeviceTrust);
    yield* trust.snapshot;
    // This machine's own fleet list: one other machine of the owner's.
    writeFleetList(Context.get(context, ServerConfig.ServerConfig).baseDir, [
      { id: "office", label: "Office Mac", environmentId: OFFICE },
    ]);
    const asked = yield* trust.check({
      subject: ConnectDeviceTrust.CONNECT_SUBJECT,
      proofKeyThumbprint: thumbprint,
      clientLabel: "Work laptop",
      clientDeviceType: "desktop",
    });
    if (asked._tag !== "refused" || asked.approvalCode === undefined)
      return yield* Effect.die("A device that was never approved must be given a code.");
    const approved = yield* trust.approve({
      code: asked.approvalCode,
      approvedBy: "this machine",
      approverKey: null,
    });
    assert.strictEqual(approved.status, "approved");
    const ticketFor = (input: Parameters<typeof sessions.issue>[0]) =>
      Effect.gen(function* () {
        const issued = yield* sessions.issue(input);
        return (yield* auth.issueWebSocketTicket(issued)).ticket;
      });
    return {
      issue: sessions.issue,
      http: `http://127.0.0.1:${port}`,
      ws: `ws://127.0.0.1:${port}`,
      environmentId: String(environmentId),
      /** Notes on the approved list which machine the device is a window of. */
      linkTo: (machine: string) => trust.linkMachine(`jkt:${thumbprint}`, machine),
      /** Takes the device off the approved list and, as the devices route does, ends its sign-ins. */
      removeDevice: (endSignIns: boolean) =>
        Effect.gen(function* () {
          yield* trust.remove(`jkt:${thumbprint}`);
          if (endSignIns) yield* auth.revokeSessionsByProofKeyThumbprints([thumbprint]);
        }),
      /** Ends the device's sign-ins and leaves it on the approved list. */
      endDeviceSignIns: auth.revokeSessionsByProofKeyThumbprints([thumbprint]),
      /** This machine's own app, as its session reads. */
      appTicket: ticketFor({
        subject: DESKTOP_OWNER_SUBJECT,
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope, AuthOrchestrationReadScope],
      }),
      /** The approved device, signed in through Connect with its proof key, under a new name. */
      deviceTicket: ticketFor({
        subject: ConnectDeviceTrust.CONNECT_SUBJECT,
        method: "dpop-access-token",
        proofKeyThumbprint: thumbprint,
        scopes: [AuthOrchestrationReadScope],
        ttl: Duration.hours(1),
        client: { deviceType: "desktop", os: "macOS", browser: "Chrome", label: "Renamed laptop" },
      }),
      /** A paired browser: signed in, but no person's approved device. */
      browserTicket: ticketFor({
        method: "bearer-access-token",
        scopes: [AuthOrchestrationReadScope],
      }),
    };
  });

/** A real WebSocket and what arrived on it, text and bytes in order. */
const open = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      const heard: Array<string | Uint8Array> = [];
      const waiting: Array<() => void> = [];
      let ended: { readonly code: number; readonly reason: string } | null = null;
      const wake = () => {
        for (const check of waiting.splice(0)) check();
      };
      socket.addEventListener("message", (event) => {
        const data: unknown = event.data;
        heard.push(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
        wake();
      });
      socket.addEventListener("close", (event) => {
        ended = { code: event.code, reason: event.reason };
        wake();
      });
      // A refused handshake reports only an error, never a close.
      socket.addEventListener("error", () => {
        ended ??= { code: 0, reason: "handshake refused" };
        wake();
      });
      const opened = new Promise<boolean>((resolve) => {
        socket.addEventListener("open", () => resolve(true));
        socket.addEventListener("error", () => resolve(false));
        socket.addEventListener("close", () => resolve(false));
      });
      let read = 0;
      /** The next message `pick` accepts, in arrival order. Fails if the socket closes first. */
      const next = <T>(pick: (message: string | Uint8Array) => T | undefined) =>
        Effect.promise(
          () =>
            new Promise<T>((resolve, reject) => {
              const check = () => {
                for (; read < heard.length; read += 1) {
                  const found = pick(heard[read]!);
                  if (found !== undefined) {
                    read += 1;
                    return resolve(found);
                  }
                }
                if (ended !== null)
                  return reject(new Error(`closed ${ended.code} ${ended.reason} before it came`));
                waiting.push(check);
              };
              check();
            }),
        );
      return {
        socket,
        heard,
        opened: Effect.promise(() => opened),
        send: (data: string | Uint8Array) => Effect.sync(() => socket.send(data)),
        /** The next text message of kind `t`, parsed. */
        text: (t: string) =>
          next((message) => {
            if (typeof message !== "string") return undefined;
            const parsed = JSON.parse(message) as Record<string, unknown>;
            return parsed.t === t ? parsed : undefined;
          }),
        bytes: next((message) => (typeof message === "string" ? undefined : message)),
        closed: Effect.promise(
          () =>
            new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
              const check = () => (ended === null ? void waiting.push(check) : resolve(ended));
              check();
            }),
        ),
      };
    }),
    ({ socket }) => Effect.sync(() => socket.close()),
  );

/**
 * The status line a WebSocket upgrade request gets, read off the raw
 * connection: 101 when it was upgraded, 0 when the server closed without one.
 */
const upgradeStatus = (url: string, headers: ReadonlyArray<string> = []) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const { hostname, port, pathname, search } = new URL(url);
        const socket = NodeNet.connect(Number(port), hostname, () => {
          socket.write(
            [
              `GET ${pathname}${search} HTTP/1.1`,
              `Host: ${hostname}:${port}`,
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              ...headers,
              "",
              "",
            ].join("\r\n"),
          );
        });
        let head = "";
        const done = (status: number) => {
          socket.destroy();
          resolve(status);
        };
        socket.on("data", (chunk) => {
          head += chunk.toString("latin1");
          const line = /^HTTP\/1\.1 (\d{3})/.exec(head);
          if (line !== null) done(Number(line[1]));
        });
        socket.on("end", () => done(0));
        socket.on("error", reject);
      }),
  );

type Server = Effect.Success<ReturnType<typeof startServer>>;

/** This machine's app, attached with the right proof and saying sharing is on. */
const attachedHost = (server: Server, status: typeof ON = ON) =>
  Effect.gen(function* () {
    const host = yield* open(
      `${server.ws}${SCREEN_SHARE_HOST_PATH}?wsTicket=${yield* server.appTicket}`,
    );
    assert.isTrue(yield* host.opened);
    yield* host.send(
      JSON.stringify({ t: "hello", proof: currentScreenShareHostProof(SECRET, Date.now()) }),
    );
    yield* host.text("attached");
    yield* host.send(JSON.stringify(status));
    return host;
  });

type Device = Effect.Success<typeof makeDevice>;
type Socket = Effect.Success<ReturnType<typeof open>>;

/** The device's signature over the nonce a viewer socket was sent, as the knock message. */
const knockFor = (server: Server, device: Device, viewer: Socket) =>
  Effect.gen(function* () {
    const prove = yield* viewer.text("prove");
    assert.strictEqual(prove.environmentId, server.environmentId);
    const jws = yield* Effect.promise(() =>
      makeScreenShareKnock({
        deviceJwk: device.jwk,
        environmentId: server.environmentId,
        nonce: String(prove.nonce),
        nowEpochSeconds: Math.floor(Date.now() / 1000),
        sign: device.sign,
      }),
    );
    return new Uint8Array([SCREEN_SHARE_WIRE.knock, ...encoder.encode(jws)]);
  });

/** A viewer socket on the device's ticket that answered the server's nonce with the device's key. */
const knockedViewer = (server: Server, device: Device) =>
  Effect.gen(function* () {
    const viewer = yield* open(
      `${server.ws}${SCREEN_SHARE_VIEW_PATH}?wsTicket=${yield* server.deviceTicket}`,
    );
    yield* viewer.send(yield* knockFor(server, device, viewer));
    return viewer;
  });

/**
 * A viewer whose session the machine's app was told of. The app's status has
 * no answer to wait for, so a viewer that arrived before it is read tries again.
 */
const openedViewer = (server: Server, device: Device) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const viewer = yield* knockedViewer(server, device);
      const opened = yield* viewer.text("open").pipe(Effect.option);
      if (opened._tag === "Some") return { viewer, opened: opened.value };
      const { reason } = yield* viewer.closed;
      assert.include(["unsupported", "off"], reason);
      yield* Effect.sleep("25 millis");
    }
    return yield* Effect.die("The relay never read the app's status.");
  });

const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.scoped(effect).pipe(Effect.provide(NodeServices.layer));

describe("the host socket", () => {
  it.live("refuses the bootstrap token the app's window holds, and anything that is no hello", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const proofs = [
          JSON.stringify({ t: "hello", proof: currentDesktopBootstrapToken(SECRET, Date.now()) }),
          JSON.stringify({ t: "hello", proof: currentScreenShareHostProof("another", Date.now()) }),
          JSON.stringify(ON),
        ];
        for (const first of proofs) {
          const host = yield* open(
            `${server.ws}${SCREEN_SHARE_HOST_PATH}?wsTicket=${yield* server.appTicket}`,
          );
          assert.isTrue(yield* host.opened);
          yield* host.send(first);
          assert.deepStrictEqual(yield* host.closed, {
            code: SCREEN_SHARE_CLOSE_REFUSED,
            reason: "not_this_machines_app",
          });
          assert.deepStrictEqual(host.heard, []);
        }
        // Refused hosts never became the host: a viewer still finds none.
        const viewer = yield* knockedViewer(server, device);
        assert.deepStrictEqual(yield* viewer.closed, {
          code: SCREEN_SHARE_CLOSE_REFUSED,
          reason: "no_host",
        });
      }),
    ),
  );

  it.live(
    "closes a host that says nothing before the hello deadline",
    () =>
      live(
        Effect.gen(function* () {
          const device = yield* makeDevice;
          const server = yield* startServer(device.thumbprint);
          const host = yield* open(
            `${server.ws}${SCREEN_SHARE_HOST_PATH}?wsTicket=${yield* server.appTicket}`,
          );
          assert.isTrue(yield* host.opened);
          const started = Date.now();
          assert.deepStrictEqual(yield* host.closed, {
            code: SCREEN_SHARE_CLOSE_REFUSED,
            reason: "no_hello",
          });
          assert.isAtLeast(Date.now() - started, SCREEN_SHARE_HOST_HELLO_MS - 250);
          assert.deepStrictEqual(host.heard, []);
        }),
      ),
    SCREEN_SHARE_HOST_HELLO_MS + 8_000,
  );
});

describe("who may open which socket", () => {
  it.live("answers 403 to every session of the wrong kind, and 404 off the two paths", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const view = `${server.http}${SCREEN_SHARE_VIEW_PATH}`;
        const host = `${server.http}${SCREEN_SHARE_HOST_PATH}`;
        const other = `${server.http}${SCREEN_SHARE_ROUTE_PREFIX}/other`;
        const { browserTicket, appTicket, deviceTicket } = server;
        const cases = [
          // A paired browser and this machine's own app are no person's approved device.
          [view, browserTicket, 403],
          [view, appTicket, 403],
          // A person's device, and a paired browser, are not this machine's app.
          [host, deviceTicket, 403],
          [host, browserTicket, 403],
          // Nothing else answers under the prefix, whoever asks.
          [other, appTicket, 404],
          // The right kinds are upgraded.
          [view, deviceTicket, 101],
          [host, appTicket, 101],
        ] as const;
        for (const [path, ticket, status] of cases)
          assert.strictEqual(
            yield* upgradeStatus(`${path}?wsTicket=${yield* ticket}`),
            status,
            `${path} answered the wrong status`,
          );
        assert.strictEqual(yield* upgradeStatus(other), 404);
      }),
    ),
  );
});

describe("the viewer socket", () => {
  it.live("refuses with no app attached, then opens a session named from the approved list", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const early = yield* knockedViewer(server, device);
        assert.deepStrictEqual(yield* early.closed, {
          code: SCREEN_SHARE_CLOSE_REFUSED,
          reason: "no_host",
        });

        const host = yield* attachedHost(server);
        // A viewer comes in on a ticket, and the route lets in no session without
        // an expiry: this opening is the proof that a ticketed session carries one.
        const { opened } = yield* openedViewer(server, device);
        assert.strictEqual(opened.environmentId, server.environmentId);
        const told = yield* host.text("open");
        assert.strictEqual(told.sid, opened.sid);
        assert.strictEqual(told.environmentId, server.environmentId);
        const named = told.device as Record<string, unknown>;
        // The approved list's name, not the one this sign-in gave itself.
        assert.strictEqual(named.label, "Work laptop");
        assert.strictEqual(named.claimedLabel, "Renamed laptop");
        assert.strictEqual(named.thumbprint, device.thumbprint);
        assert.strictEqual(named.kind, "connect");
        // Not linked to a machine: it is named as it was approved, and no more.
        assert.isFalse("machine" in named);
        // 1958: and the host does not read it as a proven machine link.
        assert.isFalse("linked" in named);
      }),
    ),
  );

  it.live("names a device linked to one of the owner's machines from this machine's records", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const host = yield* attachedHost(server);
        const openedAs = Effect.gen(function* () {
          const { viewer } = yield* openedViewer(server, device);
          const told = yield* host.text("open");
          viewer.socket.close();
          yield* host.text("closed");
          return told.device as Record<string, unknown>;
        });

        assert.isTrue(yield* server.linkTo(OFFICE));
        const named = yield* openedAs;
        const machine = named.machine as Record<string, unknown>;
        // The fleet list's name for that machine. The approved name and what the
        // sign-in calls itself ride along unchanged.
        assert.strictEqual(machine.environmentId, OFFICE);
        assert.strictEqual(machine.name, "Office Mac");
        assert.isFalse("detail" in machine);
        assert.include(MACHINE_COLOR_IDS as ReadonlyArray<string>, machine.color);
        assert.strictEqual(named.label, "Work laptop");
        assert.strictEqual(named.claimedLabel, "Renamed laptop");
        // 1958: a proven link the host can gate the lock screen on.
        assert.strictEqual(named.linked, true);

        // Linked to a machine this machine's records do not name: no machine name,
        // and still a proven link (1958).
        assert.isTrue(yield* server.linkTo("env-nobody-listed"));
        const unnamed = yield* openedAs;
        assert.isFalse("machine" in unnamed);
        assert.strictEqual(unnamed.linked, true);
      }),
    ),
  );

  it.live("passes a sealed Unlock through both sockets without logging its contents", () =>
    live(
      Effect.gen(function* () {
        routeLog.length = 0;
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const host = yield* attachedHost(server);
        const { viewer, opened } = yield* openedViewer(server, device);
        const sid = String(opened.sid);
        const environmentId = server.environmentId;
        yield* host.text("open");
        const wire = (type: number, body: Uint8Array) => new Uint8Array([type, ...body]);
        const json = (value: unknown) => encoder.encode(JSON.stringify(value));
        const fromViewer = host.bytes.pipe(
          Effect.map((message) => {
            const frame = decodeScreenShareHostFrame(message);
            assert.strictEqual(frame?.sid, sid);
            return frame!.payload;
          }),
        );
        const now = () => Math.floor(Date.now() / 1000);

        // Viewer hello, through the route, to the app.
        const start = startScreenShareViewer({
          mode: "view",
          deviceJwk: device.jwk,
          knowsMachine: false,
        });
        yield* viewer.send(wire(SCREEN_SHARE_WIRE.hello, json(start.hello)));
        const hello = yield* fromViewer;
        assert.strictEqual(hello[0], SCREEN_SHARE_WIRE.hello);

        // The app's challenge, signed with the machine's key, back to the viewer.
        const machineKey = newScreenShareMachineKey();
        const target = startScreenShareTarget({
          hello: JSON.parse(decoder.decode(hello.subarray(1))),
          environmentId,
          sessionId: sid,
          attestedThumbprint: device.thumbprint,
          machineKey,
        });
        yield* host.send(
          encodeScreenShareHostFrame(
            sid,
            wire(SCREEN_SHARE_WIRE.challenge, json(target.challenge)),
          ),
        );
        const challenge = yield* viewer.bytes;
        assert.strictEqual(challenge[0], SCREEN_SHARE_WIRE.challenge);

        // The viewer's proof, signed with the approved device key.
        const answer = yield* Effect.promise(() =>
          answerScreenShareChallenge({
            start,
            challenge: JSON.parse(decoder.decode(challenge.subarray(1))),
            environmentId,
            sessionId: sid,
            pinnedMachineKey: undefined,
            nowEpochSeconds: now(),
            sign: device.sign,
          }),
        );
        assert.strictEqual(answer.machineKey, machineKey.publicKey);
        yield* viewer.send(wire(SCREEN_SHARE_WIRE.proof, json(answer.proof)));
        const proof = yield* fromViewer;
        assert.strictEqual(proof[0], SCREEN_SHARE_WIRE.proof);
        const accepted = acceptScreenShareProof({
          start: target,
          proof: JSON.parse(decoder.decode(proof.subarray(1))),
          environmentId,
          sessionId: sid,
          nowEpochSeconds: now(),
        });
        // Both ends hold the same first-use code without it having crossed the wire.
        assert.strictEqual(accepted.code, answer.code);

        // One sealed record each way.
        const state = { phase: "waiting_for_approval" };
        const sealed = yield* Effect.promise(() =>
          makeScreenShareSealer(accepted.keys.toViewer, sid).seal(
            SCREEN_SHARE_RECORD.state,
            json(state),
          ),
        );
        yield* host.send(encodeScreenShareHostFrame(sid, wire(SCREEN_SHARE_WIRE.sealed, sealed)));
        const arrived = yield* viewer.bytes;
        assert.strictEqual(arrived[0], SCREEN_SHARE_WIRE.sealed);
        const record = yield* Effect.promise(() =>
          makeScreenShareOpener(answer.keys.toViewer, sid).open(arrived.subarray(1)),
        );
        assert.strictEqual(record.type, SCREEN_SHARE_RECORD.state);
        assert.deepStrictEqual(JSON.parse(decoder.decode(record.data)), state);

        const marker = "test-only-λ-1958";
        const body = packScreenShareUnlock(marker);
        if (typeof body === "string") throw new Error(body);
        const sealer = makeScreenShareSealer(answer.keys.toTarget, sid);
        const opener = makeScreenShareOpener(accepted.keys.toTarget, sid);
        const request = yield* Effect.promise(() =>
          sealer.seal(SCREEN_SHARE_RECORD.unlock, body).finally(() => body.fill(0)),
        );
        yield* viewer.send(wire(SCREEN_SHARE_WIRE.sealed, request));
        const received = yield* fromViewer;
        assert.isFalse(Buffer.from(received).includes(Buffer.from(marker)));
        const unlocked = yield* Effect.promise(() => opener.open(received.subarray(1)));
        try {
          assert.strictEqual(unlocked.type, SCREEN_SHARE_RECORD.unlock);
          assert.strictEqual(unlocked.data.length, 256);
          assert.strictEqual(
            decoder.decode(unlocked.data.subarray(1, unlocked.data[0]! + 1)),
            marker,
          );
        } finally {
          unlocked.data.fill(0);
        }
        assert.include(routeLog.join(" "), "A device asked to view");
        for (const representation of [
          marker,
          Buffer.from(marker).toString("hex"),
          Buffer.from(marker).toString("base64"),
        ]) {
          assert.notInclude(routeLog.join(" "), representation);
        }

        const back = yield* Effect.promise(() => sealer.seal(SCREEN_SHARE_RECORD.end, json({})));
        yield* viewer.send(wire(SCREEN_SHARE_WIRE.sealed, back));
        const returned = yield* fromViewer;
        const end = yield* Effect.promise(() => opener.open(returned.subarray(1)));
        assert.strictEqual(end.type, SCREEN_SHARE_RECORD.end);
      }),
    ),
  );

  it.live(
    "a copy of the device's ticket without its key opens nothing, costs the device nothing and never reaches the app",
    () =>
      live(
        Effect.gen(function* () {
          const device = yield* makeDevice;
          const thief = yield* makeDevice;
          const server = yield* startServer(device.thumbprint);
          const host = yield* attachedHost(server);
          const url = () =>
            server.deviceTicket.pipe(
              Effect.map((ticket) => `${server.ws}${SCREEN_SHARE_VIEW_PATH}?wsTicket=${ticket}`),
            );
          const refused = { code: SCREEN_SHARE_CLOSE_REFUSED, reason: "handshake_failed" };
          const wire = (type: number, text: string) =>
            new Uint8Array([type, ...encoder.encode(text)]);

          // More copies than the device may open in a window, each failing a different way.
          for (let round = 0; round < SCREEN_SHARE_RELAY_OPENS + 4; round += 1) {
            const copy = yield* open(yield* url());
            const prove = yield* copy.text("prove");
            const forged = yield* Effect.promise(() =>
              makeScreenShareKnock({
                // Another key, or another key under the device's name.
                deviceJwk: round % 2 === 0 ? thief.jwk : device.jwk,
                environmentId: server.environmentId,
                nonce: String(prove.nonce),
                nowEpochSeconds: Math.floor(Date.now() / 1000),
                sign: thief.sign,
              }),
            );
            yield* copy.send(
              round % 3 === 0
                ? wire(SCREEN_SHARE_WIRE.hello, "{}")
                : round % 3 === 1
                  ? wire(SCREEN_SHARE_WIRE.knock, forged)
                  : "text is no answer",
            );
            assert.deepStrictEqual(yield* copy.closed, refused);
          }

          // The device's own answer to one socket's nonce does not open another socket.
          const first = yield* open(yield* url());
          const second = yield* open(yield* url());
          const answer = yield* knockFor(server, device, first);
          yield* second.text("prove");
          yield* second.send(answer);
          assert.deepStrictEqual(yield* second.closed, refused);

          // Copies that only wait are dropped, oldest first, once there are too many.
          const silent: Array<Socket> = [];
          for (let index = 0; index < SCREEN_SHARE_MAX_WAITING + 1; index += 1) {
            const copy = yield* open(yield* url());
            yield* copy.text("prove");
            silent.push(copy);
          }
          assert.deepStrictEqual(yield* silent[0]!.closed, refused);

          // Through all of it the app heard of no session, and the device is still let in.
          const { opened } = yield* openedViewer(server, device);
          const told = yield* host.text("open");
          assert.strictEqual(told.sid, opened.sid);
          assert.deepStrictEqual(
            host.heard.filter(
              (message) => typeof message === "string" && message.includes('"open"'),
            ),
            [JSON.stringify(told)],
          );
        }),
      ),
  );

  it.live("ends the session on any text from a viewer, and tells the app", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const host = yield* attachedHost(server);
        const { viewer, opened } = yield* openedViewer(server, device);
        yield* host.text("open");
        yield* viewer.send(JSON.stringify({ t: "status", status: ON.status }));
        assert.deepStrictEqual(yield* viewer.closed, {
          code: SCREEN_SHARE_CLOSE_ENDED,
          reason: "protocol_error",
        });
        const hostClosed = yield* host.text("closed");
        assert.strictEqual(hostClosed.sid, opened.sid);
        assert.strictEqual(hostClosed.reason, "protocol_error");
      }),
    ),
  );

  it.live("ends an open view with device_removed on both ends when the device is removed", () =>
    live(
      Effect.gen(function* () {
        // Removed through the devices route: off the list, then its sign-ins end.
        const device = yield* makeDevice;
        const server = yield* startServer(device.thumbprint);
        const host = yield* attachedHost(server);
        const { viewer, opened } = yield* openedViewer(server, device);
        yield* host.text("open");
        yield* server.removeDevice(true);
        assert.deepStrictEqual(yield* viewer.closed, {
          code: SCREEN_SHARE_CLOSE_ENDED,
          reason: "device_removed",
        });
        assert.deepStrictEqual(yield* host.text("closed"), {
          t: "closed",
          sid: opened.sid,
          reason: "device_removed",
        });

        // Off the list alone (another process wrote it): the sign-in watch sees it within 5 seconds.
        const device2 = yield* makeDevice;
        const server2 = yield* startServer(device2.thumbprint);
        const host2 = yield* attachedHost(server2);
        const { viewer: viewer2, opened: opened2 } = yield* openedViewer(server2, device2);
        yield* host2.text("open");
        yield* server2.removeDevice(false);
        assert.deepStrictEqual(yield* viewer2.closed, {
          code: SCREEN_SHARE_CLOSE_ENDED,
          reason: "device_removed",
        });
        assert.deepStrictEqual(yield* host2.text("closed"), {
          t: "closed",
          sid: opened2.sid,
          reason: "device_removed",
        });

        // A sign-in that ends while the device is still approved stays 4401 (signed out).
        const device3 = yield* makeDevice;
        const server3 = yield* startServer(device3.thumbprint);
        const host3 = yield* attachedHost(server3);
        const { viewer: viewer3, opened: opened3 } = yield* openedViewer(server3, device3);
        yield* host3.text("open");
        yield* server3.endDeviceSignIns;
        assert.deepStrictEqual(yield* viewer3.closed, {
          code: 4401,
          reason: "Session ended",
        });
        assert.deepStrictEqual(yield* host3.text("closed"), {
          t: "closed",
          sid: opened3.sid,
        });
      }),
    ),
  );
});

/** Posts to one of the server's routes and reads the answer. */
const postTo = (server: Server) => (path: string, headers: Record<string, string>, body?: string) =>
  Effect.promise(async () => {
    const init = { method: "POST", headers, ...(body === undefined ? {} : { body }) };
    const response = await fetch(`${server.http}${path}`, init);
    return { status: response.status, body: await response.text() };
  });

/** The headers of a post to `path` by a device signed in through Connect with its own key. */
const signedBy = (server: Server, by: Device, path: string) =>
  Effect.gen(function* () {
    const { token } = yield* server.issue({
      subject: ConnectDeviceTrust.CONNECT_SUBJECT,
      method: "dpop-access-token",
      proofKeyThumbprint: by.thumbprint,
      scopes: [AuthOrchestrationReadScope],
      client: { deviceType: "desktop", os: "macOS", label: "Work laptop" },
    });
    const proof = yield* Effect.promise(() =>
      by.jws(
        { typ: "dpop+jwt" },
        {
          htm: "POST",
          htu: `${server.http}${path}`,
          jti: crypto.randomUUID(),
          iat: Math.floor(Date.now() / 1000),
          ath: computeDpopAccessTokenHash(token),
        },
      ),
    );
    return { authorization: `DPoP ${token}`, dpop: proof };
  });

/** What each kind of machine adds to "no app is attached": only Linux names itself and its service (2018). */
const NO_HOST_ANSWERS = [
  { machine: "a Mac", platform: "darwin", service: false, adds: {} },
  {
    machine: "a Linux machine whose service is off",
    platform: "linux",
    service: false,
    adds: { platform: "linux", reason: "service_off" },
  },
  {
    machine: "a Linux machine whose service is on",
    platform: "linux",
    service: true,
    adds: { platform: "linux" },
  },
] as const;

describe.each(NO_HOST_ANSWERS)("the readiness and setup-ask routes (1519) on $machine", (on) => {
  it.live("answer a person's approved device, and refuse every other kind of caller", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const keyPath = on.service ? (yield* serviceKey).path : "/nonexistent/screen-host.pub";
        const server = yield* startServer(device.thumbprint, {
          path: keyPath,
          platform: on.platform,
        });
        const post = postTo(server);
        const bearer = (input: Parameters<typeof server.issue>[0]) =>
          server
            .issue(input)
            .pipe(Effect.map(({ token }) => ({ authorization: `Bearer ${token}` })));
        const asDevice = (path: string, by = device) => signedBy(server, by, path);
        const refused = [
          // No sign-in at all.
          {},
          // A paired browser and this machine's own app are no person's approved device.
          yield* bearer({ method: "bearer-access-token", scopes: [AuthOrchestrationReadScope] }),
          yield* bearer({
            subject: DESKTOP_OWNER_SUBJECT,
            method: "bearer-access-token",
            scopes: [AuthAccessWriteScope, AuthOrchestrationReadScope],
          }),
          // An agent's worker grant, whatever device it names.
          yield* bearer({
            principal: { kind: "coordinator", environmentId: EnvironmentId.make(OFFICE) },
            subject: EnvironmentAuth.MCP_CLIENT_SUBJECT,
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope],
            client: { label: "worker", deviceType: "bot" },
          }),
          // The management key a fleet invitation hands another machine's coordinator.
          yield* bearer({
            principal: { kind: "coordinator", environmentId: EnvironmentId.make(OFFICE) },
            subject: EnvironmentAuth.FLEET_INVITATION_SUBJECT,
            method: "bearer-access-token",
            scopes: [AuthAccessWriteScope, AuthOrchestrationReadScope],
          }),
        ];
        // A real device key, signed in through Connect, that no person approved here.
        const stranger = yield* makeDevice;
        // Each asks for what would work for the right caller: the approved device's access.
        const wanted = JSON.stringify({ thumbprint: device.thumbprint });
        for (const path of PERSON_ROUTES) {
          const answer = yield* post(path, yield* asDevice(path, stranger), wanted);
          // Sign-in itself refuses a Connect key that is not approved here.
          assert.include([401, 403], answer.status, `${path} let an unapproved device in`);
          assert.notInclude(answer.body, "readiness");
          assert.notInclude(answer.body, device.thumbprint);
        }
        for (const path of PERSON_ROUTES)
          for (const headers of refused) {
            const answer = yield* post(path, headers, wanted);
            assert.include([401, 403], answer.status, `${path} let a caller in`);
            assert.notInclude(answer.body, "readiness");
            assert.notInclude(answer.body, device.thumbprint);
          }
        // 2101: none of them took the device's access back.
        const kept = yield* post(
          SCREEN_SHARE_ACCESS_PATH,
          yield* asDevice(SCREEN_SHARE_ACCESS_PATH),
        );
        assert.strictEqual(kept.status, 200);
        assert.include(kept.body, device.thumbprint);
        assert.notInclude(kept.body, "waiting");
        // Every refusal leaves a line naming its route, and nothing the request carried.
        refusalLines.length = 0;
        for (const path of PERSON_ROUTES) {
          const before = refusalLines.length;
          const answer = yield* post(`${path}?token=MARKER-SECRET`, {});
          assert.strictEqual(answer.status, 401);
          assert.strictEqual(refusalLines.length, before + 1, `${path} left no refusal line`);
          assert.include(refusalLines.at(-1), path);
          assert.notInclude(refusalLines.at(-1), "MARKER-SECRET");
          // A signed-in caller that is no person's device: its line names the route and why.
          const signedIn = yield* post(`${path}?token=MARKER-SECRET`, refused[1]!);
          assert.strictEqual(signedIn.status, 403);
          assert.strictEqual(refusalLines.length, before + 2, `${path} left no line for a device`);
          assert.include(refusalLines.at(-1), `"route":"${path}"`);
          assert.include(refusalLines.at(-1), '"reason":');
          assert.notInclude(refusalLines.at(-1), "MARKER-SECRET");
        }

        // A person's device, with no app attached: the machine says so.
        const none = yield* post(
          SCREEN_SHARE_READINESS_PATH,
          yield* asDevice(SCREEN_SHARE_READINESS_PATH),
        );
        assert.strictEqual(none.status, 200);
        assert.deepStrictEqual(JSON.parse(none.body), {
          app: "not_running",
          supported: false,
          enabled: false,
          ...on.adds,
        });

        // The app reports what is missing; the device reads it and asks once.
        const host = yield* attachedHost(server);
        const missing = {
          screenRecording: true,
          control: "not_trusted",
          controlList: "device_control",
          controlWasAllowed: false,
        };
        yield* host.send(
          JSON.stringify({
            t: "status",
            status: { ...ON.status, readiness: missing, answersAsks: true },
          }),
        );
        let read: unknown = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const answer = yield* post(
            SCREEN_SHARE_READINESS_PATH,
            yield* asDevice(SCREEN_SHARE_READINESS_PATH),
          );
          read = JSON.parse(answer.body);
          if ((read as { readiness?: unknown }).readiness !== undefined) break;
          yield* Effect.sleep("25 millis");
        }
        assert.deepStrictEqual(read, {
          app: "attached",
          supported: true,
          enabled: true,
          readiness: missing,
        });
        // 2081: the answer waits for the app's own, and says what the app did with the ask.
        const asking = yield* post(
          SCREEN_SHARE_ASK_SETUP_PATH,
          yield* asDevice(SCREEN_SHARE_ASK_SETUP_PATH),
        ).pipe(Effect.forkChild);
        const request = yield* host.text("setup_request");
        assert.strictEqual((request.device as { label: string }).label, "Work laptop");
        yield* host.send(JSON.stringify({ t: "setup_ack", id: request.id, state: "queued" }));
        const asked = yield* Fiber.join(asking);
        assert.deepStrictEqual(JSON.parse(asked.body), { asked: true, delivery: "queued" });
        // The asking device reads where its ask stands; the machine is as it was.
        const after = JSON.parse(
          (yield* post(SCREEN_SHARE_READINESS_PATH, yield* asDevice(SCREEN_SHARE_READINESS_PATH)))
            .body,
        ) as { enabled: boolean; ask?: { state: string } };
        assert.strictEqual(after.ask?.state, "queued");
        assert.strictEqual(after.enabled, true);
        const again = yield* post(
          SCREEN_SHARE_ASK_SETUP_PATH,
          yield* asDevice(SCREEN_SHARE_ASK_SETUP_PATH),
        );
        const tooSoon = JSON.parse(again.body) as Record<string, unknown> & { retryInMs: number };
        assert.deepStrictEqual(tooSoon, {
          asked: false,
          reason: "too_soon",
          retryInMs: tooSoon.retryInMs,
        });
        assert.isAtMost(tooSoon.retryInMs, 10 * 60_000);
        assert.isAbove(tooSoon.retryInMs, 9 * 60_000);
      }),
    ),
  );
});

describe("the access and take-back routes (2101)", () => {
  /** A server, its approved device, and posts that device signs. */
  const signedIn = Effect.gen(function* () {
    const device = yield* makeDevice;
    const server = yield* startServer(device.thumbprint);
    const post = (path: string, body?: string) =>
      signedBy(server, device, path).pipe(
        Effect.flatMap((headers) => postTo(server)(path, headers, body)),
      );
    /** The approved list's device, as the routes name it. */
    const named = {
      thumbprint: device.thumbprint,
      label: "Work laptop",
      shortId: ConnectDeviceTrust.deviceShortIdOfKey(`jkt:${device.thumbprint}`),
    };
    return { device, server, post, named };
  });

  it.live("list the devices with access and take one's back, once the host saved it", () =>
    live(
      Effect.gen(function* () {
        const { device, server, post, named } = yield* signedIn;
        const by = { label: named.label, shortId: named.shortId };
        // With no host, a device can still be refused, whether or not it is still approved.
        const { thumbprint: gone } = yield* makeDevice;
        const early = yield* post(
          SCREEN_SHARE_TAKE_BACK_PATH,
          JSON.stringify({ thumbprint: gone }),
        );
        assert.strictEqual(early.status, 200);
        assert.deepStrictEqual(JSON.parse(early.body), { state: "waiting", reason: "not_running" });
        const shortId = ConnectDeviceTrust.deviceShortIdOfKey(`jkt:${gone}`);
        assert.deepStrictEqual(JSON.parse((yield* post(SCREEN_SHARE_ACCESS_PATH)).body), {
          state: "not_running",
          devices: [
            named,
            { thumbprint: gone, label: `Device ${shortId}`, shortId, waiting: true },
          ],
        });

        // The host hears of it as soon as it is there.
        const host = yield* attachedHost(server, TAKES_BACK);
        const waited = yield* host.text("take_back");
        assert.deepStrictEqual(waited, { t: "take_back", id: waited.id, thumbprint: gone, by });
        yield* host.send(JSON.stringify({ t: "taken_back", id: waited.id, saved: true }));

        const { viewer } = yield* openedViewer(server, device);
        // The host is told how long the device's sign-in lasts, here one hour.
        const { sessionLeftMs } = yield* host.text("open");
        assert.isAtMost(Number(sessionLeftMs), 60 * 60_000);
        assert.isAbove(Number(sessionLeftMs), 59 * 60_000);

        const listing = yield* post(SCREEN_SHARE_ACCESS_PATH).pipe(Effect.forkChild);
        const question = yield* host.text("access_request");
        const grants = { view: true, control: true, unlock: false, login: false };
        const devices = [{ ...named, grants }];
        yield* host.send(JSON.stringify({ t: "access", id: question.id, devices }));
        assert.deepStrictEqual(JSON.parse((yield* Fiber.join(listing)).body), {
          state: "listed",
          devices,
        });

        const taking = yield* post(
          SCREEN_SHARE_TAKE_BACK_PATH,
          JSON.stringify({ thumbprint: device.thumbprint }),
        ).pipe(Effect.forkChild);
        const told = yield* host.text("take_back");
        assert.deepStrictEqual(told, {
          t: "take_back",
          id: told.id,
          thumbprint: device.thumbprint,
          by,
        });
        // The host has not answered yet: the view is over and the next one is refused.
        assert.deepStrictEqual(yield* viewer.closed, {
          code: SCREEN_SHARE_CLOSE_ENDED,
          reason: "grant_removed",
        });
        assert.deepStrictEqual(yield* (yield* knockedViewer(server, device)).closed, {
          code: SCREEN_SHARE_CLOSE_REFUSED,
          reason: "grant_removed",
        });
        yield* host.send(JSON.stringify({ t: "taken_back", id: told.id, saved: true }));
        assert.deepStrictEqual(JSON.parse((yield* Fiber.join(taking)).body), {
          state: "taken_back",
        });
        // The device may knock again, and the host asks a person about it.
        yield* openedViewer(server, device);
      }),
    ),
  );

  it.live("answer 400 to a take-back that does not name a device, and take nothing back", () =>
    live(
      Effect.gen(function* () {
        const { post, named } = yield* signedIn;
        const bodies = [
          undefined,
          "not json",
          "{}",
          JSON.stringify({ thumbprint: "short" }),
          JSON.stringify([named.thumbprint]),
        ];
        for (const body of bodies)
          assert.strictEqual((yield* post(SCREEN_SHARE_TAKE_BACK_PATH, body)).status, 400);
        assert.deepStrictEqual(JSON.parse((yield* post(SCREEN_SHARE_ACCESS_PATH)).body), {
          state: "not_running",
          devices: [named],
        });
      }),
    ),
  );

  it.live("answer 400 to a take-back that is too large, and take nothing back", () =>
    live(
      Effect.gen(function* () {
        const { post, named } = yield* signedIn;
        const large = JSON.stringify({ thumbprint: named.thumbprint, note: "x".repeat(2_000) });
        const answer = yield* post(SCREEN_SHARE_TAKE_BACK_PATH, large);
        assert.strictEqual(answer.status, 400);
        assert.deepStrictEqual(JSON.parse((yield* post(SCREEN_SHARE_ACCESS_PATH)).body), {
          state: "not_running",
          devices: [named],
        });
      }),
    ),
  );
});

/** The key pair of a screen service: the public half where the server looks, as root would put it. */
const serviceKey = Effect.acquireRelease(
  Effect.sync(() => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-system-host-"));
    const path = NodePath.join(folder, "screen-host.pub");
    const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
    NodeFS.writeFileSync(path, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
    return { folder, path, privateKey };
  }),
  ({ folder }) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
);

const SYSTEM_HELLO = JSON.stringify({ t: "system_hello", v: 1 });
const NOT_THE_SERVICE = {
  code: SCREEN_SHARE_CLOSE_REFUSED,
  reason: "not_this_machines_service",
};

const systemProof = (privateKey: NodeCrypto.KeyObject, nonce: unknown, environmentId: string) =>
  JSON.stringify({
    t: "system_proof",
    sig: signSystemHostProof({ privateKey, nonce: String(nonce), environmentId }),
  });

/** The service's socket, with no ticket, and the nonce it was asked to sign. */
const challengedService = (server: Server) =>
  Effect.gen(function* () {
    const service = yield* open(`${server.ws}${SCREEN_SHARE_HOST_PATH}`);
    assert.isTrue(yield* service.opened);
    yield* service.send(SYSTEM_HELLO);
    return { service, nonce: (yield* service.text("challenge")).nonce };
  });

const attachedService = (server: Server, privateKey: NodeCrypto.KeyObject) =>
  Effect.gen(function* () {
    const { service, nonce } = yield* challengedService(server);
    yield* service.send(systemProof(privateKey, nonce, server.environmentId));
    yield* service.text("attached");
    yield* service.send(JSON.stringify(ON));
    return { service, nonce };
  });

describe.skipIf(process.getuid === undefined)("a Linux machine's screen service (2018)", () => {
  it.live("hosts with a signature and no ticket, and that opens no other route", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const { path, privateKey } = yield* serviceKey;
        const server = yield* startServer(device.thumbprint, { path });
        assert.isTrue(yield* server.linkTo(OFFICE));
        const { service } = yield* attachedService(server, privateKey);
        const { opened } = yield* openedViewer(server, device);
        const told = yield* service.text("open");
        assert.strictEqual(told.sid, opened.sid);
        // What the lock screen rules trust reaches the service as it reaches an app.
        assert.strictEqual((told.device as Record<string, unknown>).linked, true);
        assert.strictEqual((told.device as Record<string, unknown>).kind, "connect");

        // It signs again on the open link, and the session goes on.
        yield* service.send(SYSTEM_HELLO);
        const again = yield* service.text("challenge");
        yield* service.send(systemProof(privateKey, again.nonce, server.environmentId));
        yield* service.send(SYSTEM_HELLO);
        yield* service.text("challenge");
        assert.isFalse(service.heard.some((message) => String(message).includes('"closed"')));

        const none = `${server.http}${SCREEN_SHARE_VIEW_PATH}`;
        assert.strictEqual(yield* upgradeStatus(none), 401);
        for (const route of PERSON_ROUTES) {
          const { status } = yield* Effect.promise(() =>
            fetch(`${server.http}${route}`, { method: "POST" }),
          );
          assert.strictEqual(status, 401);
        }
      }),
    ),
  );

  it.live("refuses another key, a used nonce, another machine's signature and an early word", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const { path, privateKey } = yield* serviceKey;
        const other = NodeCrypto.generateKeyPairSync("ed25519").privateKey;
        const server = yield* startServer(device.thumbprint, { path });
        const { environmentId } = server;
        const first = yield* attachedService(server, privateKey);
        const answers = [
          (nonce: unknown) => systemProof(other, nonce, environmentId),
          (nonce: unknown) => systemProof(privateKey, nonce, "env-another-machine"),
          // The answer to the nonce the attached service signed.
          () => systemProof(privateKey, first.nonce, environmentId),
          () => JSON.stringify(ON),
          () => SYSTEM_HELLO,
        ];
        for (const answer of answers) {
          const { service, nonce } = yield* challengedService(server);
          yield* service.send(answer(nonce));
          assert.deepStrictEqual(yield* service.closed, NOT_THE_SERVICE);
        }
        // None of them took the place of the service that proved itself.
        yield* openedViewer(server, device);
        yield* first.service.text("open");
        // On its own link too, one signature answers one nonce.
        yield* first.service.send(systemProof(privateKey, first.nonce, environmentId));
        assert.strictEqual((yield* first.service.closed).reason, "proof_stale");
      }),
    ),
  );

  it.live(
    "asks no one past a proxy, no web page, and no one where the key or the system is not right",
    () =>
      live(
        Effect.gen(function* () {
          const device = yield* makeDevice;
          const { folder, path } = yield* serviceKey;
          const server = yield* startServer(device.thumbprint, { path });
          const host = `${server.http}${SCREEN_SHARE_HOST_PATH}`;
          assert.strictEqual(yield* upgradeStatus(host), 101);
          for (const header of ["X-Forwarded-For: 203.0.113.9", "Origin: https://example.com"])
            assert.strictEqual(yield* upgradeStatus(host, [header]), 401);
          const link = NodePath.join(folder, "link.pub");
          NodeFS.symlinkSync(path, link);
          const linked = yield* startServer(device.thumbprint, { path: link });
          assert.strictEqual(yield* upgradeStatus(`${linked.http}${SCREEN_SHARE_HOST_PATH}`), 401);
          const mac = yield* startServer(device.thumbprint, { path, platform: "darwin" });
          assert.strictEqual(yield* upgradeStatus(`${mac.http}${SCREEN_SHARE_HOST_PATH}`), 401);
        }),
      ),
  );

  it.live("takes the place of an app, and no app takes its place", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const { path, privateKey } = yield* serviceKey;
        const server = yield* startServer(device.thumbprint, { path });
        const refused = { code: SCREEN_SHARE_CLOSE_REFUSED, reason: "system_host" };
        const app = yield* attachedHost(server);
        const { service } = yield* attachedService(server, privateKey);
        assert.deepStrictEqual(yield* app.closed, refused);
        const back = yield* open(
          `${server.ws}${SCREEN_SHARE_HOST_PATH}?wsTicket=${yield* server.appTicket}`,
        );
        assert.isTrue(yield* back.opened);
        yield* back.send(
          JSON.stringify({ t: "hello", proof: currentScreenShareHostProof(SECRET, Date.now()) }),
        );
        assert.deepStrictEqual(yield* back.closed, refused);
        assert.deepStrictEqual(back.heard, []);
        yield* openedViewer(server, device);
        yield* service.text("open");
      }),
    ),
  );

  it.live("keeps a few unanswered sockets, and cuts one that sends too much", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const { path, privateKey } = yield* serviceKey;
        const server = yield* startServer(device.thumbprint, { path });
        const { service: oldest } = yield* challengedService(server);
        for (let index = 0; index < 8; index += 1) yield* challengedService(server);
        assert.deepStrictEqual(yield* oldest.closed, {
          code: SCREEN_SHARE_CLOSE_REFUSED,
          reason: "handshake_failed",
        });
        const loud = yield* open(`${server.ws}${SCREEN_SHARE_HOST_PATH}`);
        assert.isTrue(yield* loud.opened);
        yield* loud.send("x".repeat(100_000));
        yield* loud.closed;
        // The crowd does not keep the real service out.
        yield* attachedService(server, privateKey);
      }),
    ),
  );

  it.live("gives up a challenge nobody answers, and ends the link when the key file goes", () =>
    live(
      Effect.gen(function* () {
        const device = yield* makeDevice;
        const { path, privateKey } = yield* serviceKey;
        const server = yield* startServer(device.thumbprint, { path });
        const { service: silent } = yield* challengedService(server);
        assert.deepStrictEqual(yield* silent.closed, {
          code: SCREEN_SHARE_CLOSE_REFUSED,
          reason: "no_proof",
        });
        const { service } = yield* attachedService(server, privateKey);
        const { viewer } = yield* openedViewer(server, device);
        NodeFS.rmSync(path);
        assert.strictEqual((yield* service.closed).reason, "proof_stale");
        assert.strictEqual((yield* viewer.closed).reason, "no_host");
        assert.strictEqual(yield* upgradeStatus(`${server.http}${SCREEN_SHARE_HOST_PATH}`), 401);
      }),
    ),
  );
});
