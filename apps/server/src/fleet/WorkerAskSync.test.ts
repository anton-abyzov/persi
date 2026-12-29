// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- real files and clock on two scratch machines.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as Auth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as WorkerAskSync from "./WorkerAskSync.ts";
import {
  askForWork,
  forgetReceivedAsk,
  readWorkerAsks,
  receiveAsk,
  silenceAsk,
  WORKER_ASK_SILENCE_MS,
  WORKER_ASK_TTL_MS,
  WORKER_ASKS_FILE,
  workerAsksView,
} from "./workerAsks.ts";

const WAITING = "env-waiting";
const ASKED = "env-asked";
const OTHER = "env-other";
const URL_OF_WAITING = "https://waiting.fixture.ts.net";

/** Who each key on the waiting machine belongs to there. */
const KEYS: Record<
  string,
  { readonly from: string | null; readonly scopes: ReadonlyArray<AuthEnvironmentScope> }
> = {
  "Bearer asked": { from: ASKED, scopes: [AuthAccessWriteScope] },
  "Bearer other": { from: OTHER, scopes: [AuthAccessWriteScope] },
  "Bearer read-only": { from: ASKED, scopes: [AuthOrchestrationReadScope] },
  "Bearer device": { from: null, scopes: [AuthAccessWriteScope] },
};

let waitingDir: string;
let askedDir: string;
let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;
beforeEach(async () => {
  waitingDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "studio-asks-waiting-"));
  askedDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "studio-asks-asked-"));
  const routes = WorkerAskSync.routeLayer.pipe(
    Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, { baseDir: waitingDir } as never)),
    Layer.provideMerge(
      Layer.mock(Auth.EnvironmentAuth)({
        authenticateHttpRequest: (request) => {
          const key = KEYS[request.headers.authorization ?? ""];
          return key
            ? Effect.succeed({
                sessionId: AuthSessionId.make("key"),
                subject: "fleet-invitation",
                method: "bearer-access-token" as const,
                scopes: key.scopes,
                principal:
                  key.from === null
                    ? { kind: "device" as const, id: "key" }
                    : { kind: "coordinator" as const, environmentId: EnvironmentId.make(key.from) },
              })
            : Effect.fail(new Auth.ServerAuthMissingCredentialError({}));
        },
      }),
    ),
  );
  const web = HttpRouter.toWebHandler(routes as never, { disableLogger: true });
  handler = web.handler as never;
  dispose = web.dispose;
});
afterEach(async () => {
  vi.useRealTimers();
  await dispose();
  await Promise.all(
    [waitingDir, askedDir].map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

const read = (key: string, body: unknown = { declined: null }) =>
  handler(
    new Request(`${URL_OF_WAITING}${WorkerAskSync.WORKER_ASKS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    }),
  );
const ask = (now?: number) =>
  askForWork(waitingDir, { environmentId: ASKED, heldUntil: null }, now);

/** One round on the asked machine, against the waiting machine's real route. */
const round = (key = "asked", online = true, inFlight?: () => Promise<void>) =>
  WorkerAskSync.syncWorkerAsks({
    baseDir: askedDir,
    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      if (!online) throw new TypeError("fetch failed");
      const href = String(input);
      if (new URL(href).pathname === "/.well-known/studio/environment")
        return Response.json({
          environmentId: WAITING,
          label: WAITING,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.0-test",
          orchestrationProtocolVersion: 2,
          capabilities: { repositoryIdentity: true },
        });
      const answer = await handler(new Request(href, init));
      await inFlight?.();
      return answer;
    }) as typeof fetch,
    peers: [
      {
        id: "waiting",
        url: URL_OF_WAITING,
        environmentId: EnvironmentId.make(WAITING),
        managementToken: key,
      },
    ],
  });
const shownOn = async (dir: string, now?: number) =>
  workerAsksView(
    await readWorkerAsks(dir, now),
    { canAsk: [ASKED], fleet: new Set([WAITING, ASKED]), workersOf: () => undefined },
    now,
  );

describe("an ask to start work on another machine", () => {
  it("reaches the asked machine under its pinned id, and the waiting one learns so", async () => {
    await ask();
    expect((await shownOn(waitingDir)).sent).toMatchObject([
      { environmentId: ASKED, state: "waiting" },
    ]);
    await round();
    expect((await shownOn(askedDir)).received).toMatchObject([{ environmentId: WAITING }]);
    expect((await shownOn(waitingDir)).sent).toMatchObject([{ state: "received" }]);
  });

  it("stays answered when it was allowed while its read was still under way", async () => {
    const start = Date.now();
    const allowedAt = start + 1_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await ask();
    await round("asked", true, async () => {
      vi.setSystemTime(allowedAt + 1_000);
    });
    const file = await readWorkerAsks(askedDir);
    expect(file.received).toHaveLength(1);
    const view = workerAsksView(file, {
      canAsk: [],
      fleet: new Set([WAITING]),
      workersOf: () => undefined,
      allowedAt: () => allowedAt,
    });
    expect(view.received).toEqual([]);
  });

  it("keeps what was saved on this machine while a read was under way", async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await receiveAsk(askedDir, { environmentId: OTHER, id: "ask-from-other" });
    await ask();
    await round("asked", true, async () => {
      vi.setSystemTime(start + 1_000);
      await askForWork(askedDir, { environmentId: OTHER, heldUntil: null });
      await silenceAsk(askedDir, { environmentId: OTHER, id: "ask-from-other" });
      await receiveAsk(askedDir, { environmentId: "env-third", id: "ask-from-third" });
    });
    const file = await readWorkerAsks(askedDir);
    expect(file.sent.map((entry) => entry.environmentId)).toEqual([OTHER]);
    expect(file.silenced.map((entry) => entry.environmentId)).toEqual([OTHER]);
    expect(file.received.map((entry) => entry.environmentId).toSorted()).toEqual(
      [OTHER, "env-third", WAITING].toSorted(),
    );
  });

  it("forgets only the ask that was answered, not a newer one from that machine", async () => {
    await receiveAsk(askedDir, { environmentId: WAITING, id: "newer-ask" });
    await forgetReceivedAsk(askedDir, { environmentId: WAITING, id: "older-ask" });
    expect((await readWorkerAsks(askedDir)).received).toMatchObject([{ id: "newer-ask" }]);
    await forgetReceivedAsk(askedDir, { environmentId: WAITING, id: "newer-ask" });
    expect((await readWorkerAsks(askedDir)).received).toEqual([]);
  });

  it("goes only to the machine it names, by that machine's own key", async () => {
    await ask();
    expect(await (await read("other")).json()).toEqual({ ask: null });
    // Naming another machine in the body changes nothing.
    expect(await (await read("other", { declined: null, environmentId: ASKED })).json()).toEqual({
      ask: null,
    });
    for (const [key, status] of [
      ["read-only", 403],
      ["device", 403],
      ["unknown", 401],
    ] as const)
      expect((await read(key)).status).toBe(status);
    expect((await shownOn(waitingDir)).sent).toMatchObject([{ state: "waiting" }]);
  });

  it("is one ask however often it is pressed, and ends after a day", async () => {
    const now = Date.now();
    const [first] = (await ask(now)).sent;
    const again = await ask(now + 1_000);
    expect(again.sent).toEqual([first]);
    expect((await readWorkerAsks(waitingDir, now + WORKER_ASK_TTL_MS)).sent).toEqual([]);
  });

  it("stays away for an hour after Not now, also after a restart and a new ask", async () => {
    await ask();
    await round();
    const [received] = (await shownOn(askedDir)).received;
    await silenceAsk(askedDir, { environmentId: WAITING, id: received!.id });
    expect((await shownOn(askedDir)).received).toEqual([]);
    await round();
    const [sent] = (await shownOn(waitingDir)).sent;
    expect(sent).toMatchObject({ state: "declined", askAgainAt: expect.any(String) });
    // Pressing Ask in that hour makes no new one.
    const before = await readWorkerAsks(waitingDir);
    expect(await ask()).toEqual(before);
    // A machine that asks anew anyway is not shown, and is told no.
    await NodeFSP.rm(NodePath.join(waitingDir, WORKER_ASKS_FILE));
    await ask();
    await round();
    expect((await shownOn(askedDir)).received).toEqual([]);
    await round();
    expect((await shownOn(waitingDir)).sent).toMatchObject([{ state: "declined" }]);
    // Once the hour is over it may ask again.
    const later = Date.now() + WORKER_ASK_SILENCE_MS + 60_000;
    expect((await shownOn(waitingDir, later)).sent).toMatchObject([{ askAgainAt: null }]);
    expect((await ask(later)).sent).toMatchObject([{ declinedAt: null }]);
  });

  it("answers only the ask on screen", async () => {
    await ask();
    await round();
    await silenceAsk(askedDir, { environmentId: WAITING, id: "another-ask" });
    expect((await shownOn(askedDir)).received).toHaveLength(1);
  });

  it("keeps what it read while the other machine is offline or refuses, and drops it once taken back", async () => {
    await ask();
    await round();
    await round("asked", false);
    await round("unknown");
    expect((await shownOn(askedDir)).received).toHaveLength(1);
    await NodeFSP.rm(NodePath.join(waitingDir, WORKER_ASKS_FILE));
    await round();
    expect((await shownOn(askedDir)).received).toEqual([]);
  });

  it("is gone from the waiting machine once access came, and not while the old one lasts", async () => {
    const heldUntil = "2027-01-03T00:00:00.000Z";
    const file = await askForWork(waitingDir, { environmentId: ASKED, heldUntil });
    const shown = (expiresAt: string, status: "allowed" | "expiring") =>
      workerAsksView(file, {
        canAsk: [],
        fleet: new Set(),
        workersOf: () => ({ status, expiresAt, access: "auto", renewable: false, problem: null }),
      }).sent.length;
    expect(shown(heldUntil, "expiring")).toBe(1);
    expect(shown("2027-01-30T00:00:00.000Z", "allowed")).toBe(0);
  });

  it("reads a damaged file as no asks", async () => {
    await NodeFSP.writeFile(NodePath.join(waitingDir, WORKER_ASKS_FILE), '{"sent":[{"id":7}]}');
    expect(await readWorkerAsks(waitingDir)).toEqual({ sent: [], received: [], silenced: [] });
  });
});
