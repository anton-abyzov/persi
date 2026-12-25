import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@specweave-studio/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import type { ProviderInstance } from "./ProviderDriver.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "./providerMaintenance.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "unused" }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  ServerSettingsModule.layerTest(),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
    ),
  ).pipe(Layer.provideMerge(ModelManifest.layerTest)),
);

it.layer(layerTest)("ProviderRegistry workspace snapshots and checkout trust", (it) => {
  it.effect("keys a folder's snapshot by checkout trust and never serves the other one", () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claude");
      const machine = {
        instanceId,
        driver,
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-24T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const calls = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
      const untrustedStarted = yield* Deferred.make<void>();
      const releaseUntrusted = yield* Deferred.make<void>();
      const holdUntrusted = yield* Ref.make(true);
      const instance: ProviderInstance = {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: "claude:instance:claude" },
        displayName: undefined,
        enabled: true,
        snapshot: {
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driver,
                packageName: null,
              }),
            ),
          getSnapshot: Effect.succeed(machine),
          refresh: Effect.succeed(machine),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        snapshotForCwd: (_cwd, options) =>
          Effect.gen(function* () {
            yield* Ref.update(calls, (all) => [...all, options?.untrustedCheckout]);
            const untrusted = options?.untrustedCheckout === true;
            if (untrusted && (yield* Ref.get(holdUntrusted))) {
              yield* Deferred.succeed(untrustedStarted, undefined);
              yield* Deferred.await(releaseUntrusted);
            }
            return {
              ...machine,
              skills: [
                {
                  name: untrusted ? "user-only" : "project",
                  path: untrusted ? "/home/SKILL.md" : "/w/SKILL.md",
                  enabled: true,
                },
              ],
            };
          }),
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: {} as ProviderInstance["textGeneration"],
      };
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const services = yield* Layer.build(
        ProviderRegistry.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: () => Effect.succeed(instance),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            }),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "studio-registry-trust-" }),
          ),
        ),
      ).pipe(Scope.provide(scope));

      yield* Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const skillsAtW = Effect.map(registry.getProviders, (providers) =>
          providers[0]?.workspaceSnapshots
            ?.find((entry) => entry.cwd === "/w")
            ?.skills.map((skill) => skill.name),
        );
        // Trusted and unset: scanned once and then served from the cache, as today.
        yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/w" });
        yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/w" });
        assert.deepStrictEqual(yield* Ref.get(calls), [undefined]);
        assert.deepStrictEqual(yield* skillsAtW, ["project"]);

        // Turned untrusted: the trusted snapshot is gone before the new scan lands.
        const untrustedScan = yield* registry
          .refreshWorkspaceSnapshot({ instanceId, cwd: "/w", untrustedCheckout: true })
          .pipe(Effect.forkChild);
        for (let step = 0; step < 500 && !(yield* Deferred.isDone(untrustedStarted)); step++) {
          yield* Effect.yieldNow;
        }
        assert.isTrue(yield* Deferred.isDone(untrustedStarted), "no untrusted scan started");
        assert.strictEqual(yield* skillsAtW, undefined);
        yield* Deferred.succeed(releaseUntrusted, undefined);
        yield* Fiber.join(untrustedScan);
        assert.deepStrictEqual(yield* skillsAtW, ["user-only"]);
        yield* Ref.set(holdUntrusted, false);
        yield* registry.refreshWorkspaceSnapshot({
          instanceId,
          cwd: "/w",
          untrustedCheckout: true,
        });
        assert.deepStrictEqual(yield* Ref.get(calls), [undefined, true]);

        // Trusted again: scanned again with the checkout's settings.
        yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/w" });
        assert.deepStrictEqual(yield* Ref.get(calls), [undefined, true, undefined]);
        assert.deepStrictEqual(yield* skillsAtW, ["project"]);
      }).pipe(Effect.provide(services));
    }),
  );
});
