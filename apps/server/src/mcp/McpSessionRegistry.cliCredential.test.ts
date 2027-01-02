import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

// 1716 AC-01: each thread's CLI credential is its own token, never stored.
// Inert fixtures only: a test home, a fake server address, no real credential.

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-cli")),
  getDescriptor: Effect.die("unused"),
});

const makeRegistry = (
  now: () => number,
  store?: ServerSecretStore.ServerSecretStore["Service"],
  livenessWindowMs = 60 * 60 * 1000,
) =>
  McpSessionRegistry.__testing
    .make({ now, livenessWindowMs, ...(store === undefined ? {} : { secretStore: store }) })
    .pipe(
      Effect.provideService(HttpServer.HttpServer, fakeHttpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provide(NodeServices.layer),
    );

const layerSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "studio-mcp-cli-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const bare = (header: string | undefined) => (header ?? "").replace(/^Bearer\s+/, "");

const issue = (
  registry: McpSessionRegistry.McpSessionRegistryShape,
  threadId: string,
  instance = "codex",
) =>
  registry.issue({
    threadId: ThreadId.make(threadId),
    providerInstanceId: ProviderInstanceId.make(instance),
    capabilities: new Set(["preview", "device"]),
  });

it.effect("gives each thread a CLI token of its own class, distinct from the agent's", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const a = yield* issue(registry, "thread-a");
    const b = yield* issue(registry, "thread-b");
    const cliA = bare(a.config.cliAuthorizationHeader);
    const cliB = bare(b.config.cliAuthorizationHeader);
    expect(cliA.length).toBeGreaterThan(20);
    expect(cliA).not.toBe(bare(a.config.authorizationHeader));
    expect(cliA).not.toBe(cliB);

    const native = yield* registry.resolve(bare(a.config.authorizationHeader));
    const cli = yield* registry.resolve(cliA);
    expect(native?.thread.credential).toBeUndefined();
    expect(cli?.thread).toEqual({ ...native!.thread, credential: "cli" });
    // Thread tools only: never preview, devices or pull requests.
    expect([...(cli?.capabilities ?? [])].sort()).toEqual(["orchestration", "worktree"]);
    expect(cli?.requestNamespace).not.toBe(native?.requestNamespace);
    expect((yield* registry.resolve(cliB))?.thread.threadId).toBe("thread-b");

    // Issuing again keeps the same CLI token, so a shell that holds it keeps working.
    const again = yield* issue(registry, "thread-a");
    expect(bare(again.config.cliAuthorizationHeader)).toBe(cliA);
  }),
);

it.effect("revokes the CLI token with the agent's credential and rotates it on invalidation", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const first = yield* issue(registry, "thread-revoke");
    const cli = bare(first.config.cliAuthorizationHeader);
    yield* registry.revokeProviderSession(first.config.providerSessionId);
    expect(yield* registry.resolve(cli)).toBeUndefined();

    yield* issue(registry, "thread-revoke");
    expect(yield* registry.resolve(cli)).toBeDefined();
    yield* registry.invalidateThread(ThreadId.make("thread-revoke"));
    expect(yield* registry.resolve(cli)).toBeUndefined();
    const rotated = yield* issue(registry, "thread-revoke");
    expect(bare(rotated.config.cliAuthorizationHeader)).not.toBe(cli);
  }),
);

it.effect("never stores a CLI token, so a restart cannot bring it back as the agent's", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const before = yield* makeRegistry(() => 1_000, store);
    const issued = yield* issue(before, "thread-restart");
    const cli = bare(issued.config.cliAuthorizationHeader);
    const persisted = new TextDecoder().decode(
      Option.getOrThrow(yield* store.get("mcp-credentials")),
    );
    expect(persisted).not.toContain(cli);
    expect((JSON.parse(persisted) as { records: Array<unknown> }).records).toHaveLength(1);

    const after = yield* makeRegistry(() => 1_050, store);
    // The agent's own credential survives the restart; the CLI token waits for the next issue.
    expect(yield* after.resolve(bare(issued.config.authorizationHeader))).toBeDefined();
    expect(yield* after.resolve(cli)).toBeUndefined();
    yield* issue(after, "thread-restart");
    expect((yield* after.resolve(cli))?.thread.credential).toBe("cli");
  }).pipe(Effect.provide(layerSecretStore())),
);

it.effect("a CLI call never writes the store or keeps the agent's credential alive", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    let writes = 0;
    const counting = ServerSecretStore.ServerSecretStore.of({
      ...store,
      set: (name, value) =>
        Effect.sync(() => {
          writes += 1;
        }).pipe(Effect.andThen(store.set(name, value))),
    });
    let now = 1_000;
    const registry = yield* makeRegistry(() => now, counting, 1_000);
    const issued = yield* issue(registry, "thread-live");
    const afterIssue = writes;
    for (let step = 0; step < 5; step += 1) {
      now += 50;
      expect(yield* registry.resolve(bare(issued.config.cliAuthorizationHeader))).toBeDefined();
    }
    expect(writes).toBe(afterIssue);
    // CLI calls never keep the agent's credential alive, and the CLI
    // credential ends with it: a shell outlives neither the agent's session.
    now = 1_000 + 1_100;
    expect(yield* registry.resolve(bare(issued.config.cliAuthorizationHeader))).toBeUndefined();
    expect(yield* registry.resolve(bare(issued.config.authorizationHeader))).toBeUndefined();
  }).pipe(Effect.provide(layerSecretStore())),
);

it.effect("keeps the CLI credential while the agent's own credential stays alive", () =>
  Effect.gen(function* () {
    let now = 1_000;
    const registry = yield* makeRegistry(() => now, undefined, 100);
    const issued = yield* issue(registry, "thread-long");
    // The agent keeps calling its tools long past one liveness window; its
    // shell's CLI credential, unused meanwhile, still works.
    for (let step = 0; step < 6; step += 1) {
      now += 80;
      expect(yield* registry.resolve(bare(issued.config.authorizationHeader))).toBeDefined();
    }
    expect((yield* registry.resolve(bare(issued.config.cliAuthorizationHeader)))?.thread.credential).toBe(
      "cli",
    );
  }),
);

it.effect("hands a ticket only to a live agent credential, for minutes, as a CLI credential", () =>
  Effect.gen(function* () {
    let now = 1_000;
    const registry = yield* makeRegistry(() => now);
    const issued = yield* issue(registry, "thread-cursor", "cursor");
    const native = (yield* registry.resolve(bare(issued.config.authorizationHeader)))!;
    const cli = (yield* registry.resolve(bare(issued.config.cliAuthorizationHeader)))!;

    const ticket = yield* registry.issueCliTicket(native);
    expect(ticket?.expiresAtMs).toBe(1_000 + McpSessionRegistry.CLI_TICKET_TTL_MS);
    const ticketScope = yield* registry.resolve(bare(ticket?.authorizationHeader));
    expect(ticketScope?.thread).toEqual({ ...native.thread, credential: "cli" });
    // Two tickets are two tokens; neither names another thread.
    const second = yield* registry.issueCliTicket(native);
    expect(second?.authorizationHeader).not.toBe(ticket?.authorizationHeader);

    // Not from a CLI credential, a client, or a session that is gone.
    expect(yield* registry.issueCliTicket(cli)).toBeUndefined();
    expect(yield* registry.issueCliTicket({ ...native, thread: undefined })).toBeUndefined();

    now += McpSessionRegistry.CLI_TICKET_TTL_MS;
    expect(yield* registry.resolve(bare(ticket?.authorizationHeader))).toBeUndefined();
    yield* registry.revokeProviderSession(issued.config.providerSessionId);
    expect(yield* registry.issueCliTicket(native)).toBeUndefined();
    expect(yield* registry.resolve(bare(second?.authorizationHeader))).toBeUndefined();
  }),
);
