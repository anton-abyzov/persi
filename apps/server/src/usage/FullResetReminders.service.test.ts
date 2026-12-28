import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import type { RelayNotice } from "@specweave-studio/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RelayNoticePublisher from "../relay/RelayNoticePublisher.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FullResetReminders from "./FullResetReminders.ts";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-11-29T20:30:00.000Z");
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

const codex = (checkedAt: number, expiresAt: number, id = "codex"): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: "owner@example.com" },
  checkedAt: iso(checkedAt),
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: iso(checkedAt),
    windows: [],
    resetCredits: {
      availableCount: 1,
      fullResetExpiries: [{ id: "credit-1", expiresAt: iso(expiresAt) }],
    },
  },
});

/** The same account after its reset was used. */
const used = (checkedAt: number, id = "codex"): ServerProvider => ({
  ...codex(checkedAt, NOW, id),
  usageLimits: {
    checkedAt: iso(checkedAt),
    windows: [],
    resetCredits: { availableCount: 0, fullResetExpiries: [] },
  },
});

/** Lets the worker's own first pass reach its usage read. */
const untilRead = (state: { readonly reads: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 1_000 && state.reads.length === 0; turn += 1) yield* Effect.yieldNow;
    expect(state.reads).toHaveLength(1);
  });

/** A machine nobody has a window open on: readings change only when the worker asks. */
const machine = (options: {
  readonly providers: ServerProvider[];
  readonly alerts?: boolean;
  /** What a usage read leaves behind; by default the read fails and keeps the old reading. */
  readonly read?: (provider: ServerProvider) => Effect.Effect<ServerProvider>;
}) => {
  const state = {
    providers: options.providers,
    reads: [] as string[],
    published: [] as RelayNotice[],
  };
  const registry = {
    getProviders: Effect.sync(() => state.providers),
    streamChanges: Stream.never,
    refreshInstance: (instanceId: ProviderInstanceId) =>
      Effect.gen(function* () {
        state.reads.push(instanceId);
        const next: ServerProvider[] = [];
        for (const provider of state.providers)
          next.push(
            provider.instanceId === instanceId && options.read
              ? yield* options.read(provider)
              : provider,
          );
        state.providers = next;
        return state.providers;
      }),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];
  const start = (stateDir: string) =>
    FullResetReminders.make.pipe(
      Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
      Effect.provideService(RelayNoticePublisher.RelayNoticePublisher, {
        publish: (notice) =>
          Effect.sync(() => {
            state.published.push(notice);
            return "sent" as const;
          }),
      }),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({ quotaAlertsEnabled: options.alerts ?? true }),
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
      Effect.provideService(ServerConfig.ServerConfig, {
        stateDir,
      } as ServerConfig.ServerConfig["Service"]),
    );
  return { state, start };
};

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "full-reset-reminders-" });
});

describe("FullResetReminders with no window open (1558 AC-03)", () => {
  it.effect("reads usage again when a reminder is due and the reading is over 6 hours old", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { state, start } = machine({
        providers: [codex(NOW - 7 * HOUR, NOW + 20 * HOUR)],
        read: (provider) => Effect.succeed(codex(NOW, NOW + 20 * HOUR, provider.instanceId)),
      });
      const service = yield* start(yield* tempDir);
      yield* service.runOnce;
      expect(state.published.map((notice) => notice.title)).toEqual([
        "A full reset expires in 1 day",
      ]);
      expect(state.reads).toEqual(["codex"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends nothing when the new reading shows the reset was used", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { state, start } = machine({
        providers: [codex(NOW - 7 * HOUR, NOW + 20 * HOUR)],
        read: () => Effect.succeed(used(NOW)),
      });
      const service = yield* start(yield* tempDir);
      yield* service.runOnce;
      expect(state.reads).toEqual(["codex"]);
      expect(state.published).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tries a failed read again after 15 minutes, not every minute", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { state, start } = machine({ providers: [codex(NOW - 7 * HOUR, NOW + 20 * HOUR)] });
      const service = yield* start(yield* tempDir);
      yield* service.runOnce;
      yield* TestClock.setTime(NOW + 14 * 60_000);
      yield* service.runOnce;
      expect(state.reads).toHaveLength(1);
      yield* TestClock.setTime(NOW + 15 * 60_000);
      yield* service.runOnce;
      expect(state.reads).toHaveLength(2);
      expect(state.published).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a read that never answers ends its pass, and a later pass sends", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { state, start } = machine({
        providers: [codex(NOW - 7 * HOUR, NOW + 20 * HOUR)],
        read: () => Effect.never,
      });
      const service = yield* start(yield* tempDir);
      yield* untilRead(state);
      yield* TestClock.adjust("2 minutes");
      yield* service.runOnce;
      expect(state.published).toEqual([]);
      state.providers = [codex(NOW, NOW + 20 * HOUR)];
      yield* service.runOnce;
      expect(state.published).toHaveLength(1);
      expect(state.reads).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads again when a turn moved the usage time but carried an old reset balance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const turn = codex(NOW, NOW + 20 * HOUR);
      const { state, start } = machine({
        providers: [
          {
            ...turn,
            usageLimits: { ...turn.usageLimits!, resetCreditsObservedAt: iso(NOW - 7 * HOUR) },
          },
        ],
        read: () => Effect.succeed(used(NOW)),
      });
      const service = yield* start(yield* tempDir);
      yield* service.runOnce;
      expect(state.reads).toEqual(["codex"]);
      expect(state.published).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a pass that waited sends from the current list, not the one it queued with", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const other = (provider: ServerProvider): ServerProvider => ({
        ...provider,
        auth: { status: "authenticated", email: "other@example.com" },
      });
      const slow = codex(NOW - 7 * HOUR, NOW + 20 * HOUR);
      const { state, start } = machine({
        providers: [slow, other(codex(NOW, NOW + 20 * HOUR, "codex-2"))],
        read: () => Effect.never,
      });
      const service = yield* start(yield* tempDir);
      yield* untilRead(state);
      const waiting = yield* Effect.forkChild(service.runOnce);
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      state.providers = [slow, other(used(NOW, "codex-2"))];
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(waiting);
      expect(state.published).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tries the account's next row when the first cannot read", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { state, start } = machine({
        providers: [
          codex(NOW - 7 * HOUR, NOW + 20 * HOUR),
          codex(NOW - 7 * HOUR, NOW + 20 * HOUR, "codex-2"),
        ],
        read: (provider) =>
          Effect.succeed(
            provider.instanceId === "codex-2" ? codex(NOW, NOW + 20 * HOUR, "codex-2") : provider,
          ),
      });
      const service = yield* start(yield* tempDir);
      yield* service.runOnce;
      yield* service.runOnce;
      expect(state.reads).toEqual(["codex", "codex-2"]);
      expect(state.published).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves usage alone when nothing is due, alerts are off or another row is fresh", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const stale = NOW - 7 * HOUR;
      const cases = [
        { providers: [codex(stale, NOW + 72 * HOUR)] },
        { providers: [codex(stale, NOW + 20 * HOUR)], alerts: false },
        { providers: [{ ...codex(stale, NOW + 20 * HOUR), enabled: false }] },
        { providers: [codex(stale, NOW + 20 * HOUR), codex(NOW, NOW + 20 * HOUR, "codex-2")] },
        // The account's newer row already shows the reset was used.
        { providers: [codex(stale, NOW + 20 * HOUR), used(NOW, "codex-2")], silent: true },
        { providers: [codex(NOW - HOUR, NOW + 20 * HOUR), used(NOW, "codex-2")], silent: true },
      ];
      for (const options of cases) {
        const { state, start } = machine(options);
        const service = yield* start(yield* tempDir);
        yield* service.runOnce;
        expect(state.reads).toEqual([]);
        if ("silent" in options) expect(state.published).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends a stage once across a restart and does not read again for it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const stateDir = yield* tempDir;
      const { state, start } = machine({ providers: [codex(NOW, NOW + 20 * HOUR)] });
      const first = yield* Scope.make();
      yield* (yield* start(stateDir).pipe(Scope.provide(first))).runOnce;
      yield* Scope.close(first, yield* Effect.exit(Effect.void));
      yield* TestClock.setTime(NOW + 7 * HOUR);
      yield* (yield* start(stateDir)).runOnce;
      expect(state.published).toHaveLength(1);
      expect(state.reads).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
