import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const HOUR_MS = 60 * 60 * 1_000;
const NOW_MS = 1_767_312_000_000;
const LIVENESS_WINDOW_MS = HOUR_MS;

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
  getDescriptor: Effect.die("unused"),
});

const layerRegistryServices = Layer.mergeAll(
  Layer.succeed(HttpServer.HttpServer, fakeHttpServer),
  Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment),
  NodeServices.layer,
);

const layerSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-mcp-sweep-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const makeRegistry = (store: ServerSecretStore.ServerSecretStore["Service"], now: () => number) =>
  McpSessionRegistry.__testing
    .make({ now, livenessWindowMs: LIVENESS_WINDOW_MS, secretStore: store })
    .pipe(Effect.provide(layerRegistryServices));

const request = (thread: string) => ({
  threadId: ThreadId.make(thread),
  providerInstanceId: ProviderInstanceId.make("codex"),
});

/** Stamps the file as last written `ageMs` before the registry's clock. */
const age = (filePath: string, ageMs: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // Seconds, as utimes takes a number.
    const at = (NOW_MS - ageMs) / 1_000;
    yield* fileSystem.utimes(filePath, at, at);
  });

it.effect("removes the file a released session left once it is older than the window", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const fileSystem = yield* FileSystem.FileSystem;
    const registry = yield* makeRegistry(store, () => NOW_MS);
    const issued = yield* registry.issue(request("thread-released"));
    const credentialFile = issued.config.credentialFile!;
    yield* registry.revokeProviderSession(issued.config.providerSessionId);

    // Recently written: it may belong to a server this one is replacing.
    yield* age(credentialFile, LIVENESS_WINDOW_MS - 1_000);
    expect(yield* registry.sweepOrphanCredentialFiles()).toEqual({
      matched: 1,
      removed: 0,
      failed: 0,
    });
    expect(yield* fileSystem.exists(credentialFile)).toBe(true);

    yield* age(credentialFile, LIVENESS_WINDOW_MS + 1_000);
    expect(yield* registry.sweepOrphanCredentialFiles()).toEqual({
      matched: 1,
      removed: 1,
      failed: 0,
    });
    expect(yield* fileSystem.exists(credentialFile)).toBe(false);

    // The thread's next session gets the token its agents hold, in a new file.
    const reissued = yield* registry.issue(request("thread-released"));
    expect(reissued.config.authorizationHeader).toBe(issued.config.authorizationHeader);
    expect(reissued.config.credentialFile).toBe(credentialFile);
    expect(yield* fileSystem.exists(credentialFile)).toBe(true);
  }).pipe(Effect.provide(layerSecretStore())),
);

it.effect("keeps a live credential's file however old, and every other secret", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const fileSystem = yield* FileSystem.FileSystem;
    const registry = yield* makeRegistry(store, () => NOW_MS);
    // A reused credential is never written again, so its file outlives the window.
    const live = yield* registry.issue(request("thread-live"));
    const gone = yield* registry.issue(request("thread-gone"));
    yield* registry.revokeProviderSession(gone.config.providerSessionId);
    // Not names the registry makes: left alone even when old.
    const others = ["mcp-session-short", `mcp-session-${"g".repeat(32)}`, "provider-auth-codex"];
    for (const name of others) yield* store.set(name, new Uint8Array([1]));
    const old = [
      live.config.credentialFile!,
      gone.config.credentialFile!,
      store.pathOf!("mcp-credentials"),
      store.pathOf!("mcp-credential-key"),
      ...others.map((name) => store.pathOf!(name)),
    ];
    for (const filePath of old) yield* age(filePath, 30 * 24 * HOUR_MS);

    expect(yield* registry.sweepOrphanCredentialFiles({ batchSize: 1 })).toEqual({
      matched: 2,
      removed: 1,
      failed: 0,
    });
    expect(yield* fileSystem.exists(gone.config.credentialFile!)).toBe(false);
    for (const filePath of old.filter((filePath) => filePath !== gone.config.credentialFile)) {
      expect(yield* fileSystem.exists(filePath)).toBe(true);
    }
    const token = live.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect((yield* registry.resolve(token))?.thread.threadId).toBe("thread-live");
  }).pipe(Effect.provide(layerSecretStore())),
);

it.effect(
  "keeps the old file of a credential a restart restored, and counts a failed removal",
  () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const before = yield* makeRegistry(store, () => NOW_MS);
      const restored = yield* before.issue(request("thread-restored"));
      const gone = yield* before.issue(request("thread-gone"));
      yield* before.revokeProviderSession(gone.config.providerSessionId);
      yield* age(restored.config.credentialFile!, 30 * 24 * HOUR_MS);
      yield* age(gone.config.credentialFile!, 30 * 24 * HOUR_MS);

      const refusing = ServerSecretStore.ServerSecretStore.of({
        ...store,
        remove: () =>
          Effect.fail(
            new ServerSecretStore.SecretStoreRemoveError({ resource: "secret", cause: "x" }),
          ),
      });
      const after = yield* makeRegistry(refusing, () => NOW_MS);
      expect(yield* after.sweepOrphanCredentialFiles()).toEqual({
        matched: 2,
        removed: 0,
        failed: 1,
      });
      expect(yield* fileSystem.exists(restored.config.credentialFile!)).toBe(true);
      expect(yield* fileSystem.exists(gone.config.credentialFile!)).toBe(true);
    }).pipe(Effect.provide(layerSecretStore())),
);

it.effect("removes files left by a credential that expired before a restart", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const fileSystem = yield* FileSystem.FileSystem;
    const before = yield* makeRegistry(store, () => NOW_MS - 2 * LIVENESS_WINDOW_MS);
    const issued = yield* before.issue(request("thread-expired"));
    yield* age(issued.config.credentialFile!, 2 * LIVENESS_WINDOW_MS);

    // The restart drops the expired record at load; nothing names the file now.
    const after = yield* makeRegistry(store, () => NOW_MS);
    expect((yield* after.sweepOrphanCredentialFiles()).removed).toBe(1);
    expect(yield* fileSystem.exists(issued.config.credentialFile!)).toBe(false);
    expect(Option.isSome(yield* store.get("mcp-credentials"))).toBe(true);
  }).pipe(Effect.provide(layerSecretStore())),
);
