import { TeamRules, teamRulesOf } from "../teamRules/TeamRules.ts";
import { expect, it } from "@effect/vitest";
import {
  type ComputerUseActionResult,
  type ComputerUseHostEvent,
  computerUseRpcs,
  WS_METHODS,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { RpcGroup, RpcTest } from "effect/rpc";

import * as ComputerUseBroker from "./ComputerUseBroker.ts";
import { lockFacts, makeComputerUseReadiness } from "./computerUseReadiness.ts";

const answer = (frontmostApplication: string | undefined): ComputerUseActionResult => ({
  platform: "macos",
  permissions: { screenRecording: false, accessibility: true },
  ...(frontmostApplication === undefined ? {} : { frontmostApplication }),
});

/** A desktop host that answers every request with `reply`, or never when it is null. */
const fakeHost = (
  broker: ComputerUseBroker.ComputerUseBroker["Service"],
  reply: ComputerUseActionResult | null,
  platform = "macos",
) =>
  Effect.gen(function* () {
    const seen: string[] = [];
    let hostId = "";
    const fiber = yield* broker.host({ label: "test desktop", platform }).pipe(
      Stream.runForEach((event: ComputerUseHostEvent) => {
        if (event.type === "connected") {
          hostId = event.hostId;
          return Effect.void;
        }
        seen.push(event.request.action.kind);
        return reply === null
          ? Effect.void
          : broker
              .respond({ hostId, requestId: event.request.requestId, result: reply })
              .pipe(Effect.ignore);
      }),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    return { seen, fiber };
  });

it("reads lock and screen saver from the frontmost app without returning its name", () => {
  expect(lockFacts({ frontmostApplication: "loginwindow" })).toEqual({ locked: true });
  expect(lockFacts({ frontmostApplication: "ScreenSaverEngine" })).toEqual({
    locked: false,
    screenSaver: true,
  });
  expect(lockFacts({ frontmostApplication: "Notes" })).toEqual({ locked: false });
  expect(lockFacts({})).toEqual({});
  // The desktop's own console read wins over the frontmost app.
  expect(lockFacts({ frontmostApplication: "Notes", screenLocked: true })).toEqual({
    locked: true,
  });
  expect(lockFacts({ screenLocked: false })).toEqual({ locked: false });
});

it.effect("says the rules turn it off before probing anything", () =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.make;
    const host = yield* fakeHost(broker, answer("Notes"));
    const read = yield* makeComputerUseReadiness(broker, { nodePlatform: "darwin" });
    const result = yield* read.pipe(
      Effect.provideService(
        TeamRules,
        teamRulesOf({
          status: "active",
          rules: { version: 1, owner: "Acme", tools: { computerUse: false } },
          fingerprint: "3a9f",
          warnings: [],
        }),
      ),
    );
    expect(result.state).toBe("team-rules");
    expect(host.seen).toEqual([]);
    yield* Fiber.interrupt(host.fiber);
  }),
);

it.effect("reports an unsupported OS and a missing desktop app without a probe", () =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.make;
    const windows = yield* makeComputerUseReadiness(broker, { nodePlatform: "win32" });
    expect(yield* windows).toMatchObject({ state: "unsupported", platform: "windows" });
    const mac = yield* makeComputerUseReadiness(broker, { nodePlatform: "darwin" });
    expect(yield* mac).toMatchObject({ state: "no-host", platform: "macos" });
    const linuxHost = yield* fakeHost(broker, answer("Notes"), "linux");
    expect((yield* mac).state).toBe("no-host");
    expect(linuxHost.seen).toEqual([]);
    yield* Fiber.interrupt(linuxHost.fiber);
  }),
);

it.effect("probes with status only and returns permissions and lock state", () =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.make;
    const host = yield* fakeHost(broker, answer("loginwindow"));
    const read = yield* makeComputerUseReadiness(broker, { nodePlatform: "darwin" });
    const result = yield* read;
    expect(result).toMatchObject({
      state: "ready",
      platform: "macos",
      permissions: { screenRecording: false, accessibility: true },
      locked: true,
    });
    expect(JSON.stringify(result)).not.toContain("loginwindow");
    expect(host.seen).toEqual(["status"]);
    yield* Fiber.interrupt(host.fiber);
  }),
);

it.live("shares one probe between readers for a few seconds", () =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.make;
    const host = yield* fakeHost(broker, answer("Notes"));
    const read = yield* makeComputerUseReadiness(broker, { nodePlatform: "darwin" });
    yield* Effect.all([read, read, read], { concurrency: "unbounded" });
    yield* read;
    expect(host.seen).toEqual(["status"]);
    yield* Fiber.interrupt(host.fiber);
  }),
);

it.live("answers busy with the last reading when the desktop does not answer in time", () =>
  Effect.gen(function* () {
    const broker = yield* ComputerUseBroker.make;
    const host = yield* fakeHost(broker, null);
    const read = yield* makeComputerUseReadiness(broker, {
      nodePlatform: "darwin",
      timeoutMs: 30,
      cacheMs: 1,
    });
    expect((yield* read).state).toBe("busy");
    yield* Fiber.interrupt(host.fiber);
  }),
);

it.effect("serves computerUse.readiness from the broker's RPC handlers", () =>
  Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(RpcGroup.make(...computerUseRpcs));
    const broker = yield* ComputerUseBroker.ComputerUseBroker;
    const host = yield* fakeHost(broker, answer("Notes"));
    const result = yield* client[WS_METHODS.computerUseReadiness]({});
    // The handler reads this server's own OS.
    if (process.platform === "darwin") {
      expect(result).toMatchObject({ state: "ready", locked: false });
      expect(host.seen).toEqual(["status"]);
    } else {
      expect(result.state).toBe("unsupported");
      expect(host.seen).toEqual([]);
    }
    yield* Fiber.interrupt(host.fiber);
  }).pipe(
    Effect.provide(
      ComputerUseBroker.layerRpcHandlers.pipe(Layer.provideMerge(ComputerUseBroker.layer)),
    ),
  ),
);

it("requires read scope from clients for the readiness RPC", async () => {
  const { CLIENT_GUARDED_RPC_SCOPES } = await import("@specweave-studio/contracts");
  expect(CLIENT_GUARDED_RPC_SCOPES[WS_METHODS.computerUseReadiness]).toBe("filesystem:read");
  const { RPC_REQUIRED_SCOPES } = await import("../auth/RpcAuthorization.ts");
  expect(RPC_REQUIRED_SCOPES[WS_METHODS.computerUseReadiness]).toBe("filesystem:read");
});
