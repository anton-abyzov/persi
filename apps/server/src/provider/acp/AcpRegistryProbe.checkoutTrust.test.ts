// @effect-diagnostics nodeBuiltinImport:off -- the mock agent is a real Node child process.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AcpRegistrySettings, ProviderInstanceId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import {
  deleteAcpRegistrySession,
  disableAcpRegistryProvider,
  listAcpRegistryProviders,
  listAcpRegistrySessions,
  setAcpRegistryProvider,
} from "./AcpRegistryProbe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

/** A registry agent whose start writes the folder trust Gemini was told into `record`. */
const catalogRecordingTrust = (record: string) => {
  const preflight =
    "import fs from 'node:fs';fs.appendFileSync(" +
    JSON.stringify(record) +
    ",JSON.stringify(process.env.GEMINI_CLI_TRUST_WORKSPACE ?? null)+'\\n')";
  return AcpRegistrySupport.AcpRegistryCatalog.of({
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    inspect: () => Effect.die("unused inspect"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
    resolve: () =>
      Effect.succeed({
        distribution: "local",
        spawn: {
          command: process.execPath,
          args: ["--import=data:text/javascript," + encodeURIComponent(preflight), mockAgentPath],
          env: { ...process.env, STUDIO_ACP_SESSION_LIFECYCLE: "1" },
        },
      }),
  });
};

const toldTrust = (agentId: string, untrustedCheckout: boolean | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "studio-acp-trust-" });
    const record = NodePath.join(folder, "trust.log");
    const input = {
      instanceId: ProviderInstanceId.make(`acpRegistry_${agentId}`),
      settings: decodeSettings({ agentId }),
      cwd: folder,
      environment: {},
      ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
    };
    const catalog = catalogRecordingTrust(record);
    yield* listAcpRegistrySessions(input).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
    );
    // The mock agent may not delete; only the start matters here.
    yield* deleteAcpRegistrySession({ ...input, sessionId: "mock-session-1" }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.exit,
    );
    const lines = (yield* fs.readFileString(record)).trim().split("\n");
    return lines.map((line) => JSON.parse(line) as string | null);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("starts Gemini for session list and delete in an untrusted checkout untrusted", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* toldTrust("gemini", true), ["false", "false"]);
  }),
);

it.effect("leaves the folder trust of a trusted checkout alone", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* toldTrust("gemini", undefined), [null, null]);
    assert.deepStrictEqual(yield* toldTrust("gemini", false), [null, null]);
    assert.deepStrictEqual(yield* toldTrust("mock-agent", undefined), [null, null]);
  }),
);

// Gemini started under another name (npx, node .../gemini.js) is not recognised,
// so every agent in an untrusted checkout is told; other agents ignore it.
it.effect("tells every agent in an untrusted checkout the folder is untrusted", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* toldTrust("mock-agent", true), ["false", "false"]);
  }),
);

/** Each management call for `settings`: its failure message, or "ok", and whether the agent started. */
const managementCalls = (settings: Record<string, unknown>, untrustedCheckout: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "studio-acp-refuse-" });
    const record = NodePath.join(folder, "trust.log");
    const input = {
      instanceId: ProviderInstanceId.make("acpRegistry_refused"),
      settings: decodeSettings(settings),
      cwd: folder,
      environment: {},
      untrustedCheckout,
    };
    const catalog = catalogRecordingTrust(record);
    const outcome = <A, E extends { readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
      call.pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.match({ onFailure: (error) => error.message, onSuccess: () => "ok" }),
      );
    const outcomes = [
      yield* outcome(listAcpRegistrySessions(input)),
      yield* outcome(deleteAcpRegistrySession({ ...input, sessionId: "mock-session-1" })),
      yield* outcome(listAcpRegistryProviders(input)),
      yield* outcome(
        setAcpRegistryProvider({
          ...input,
          providerId: "main",
          apiType: "openai",
          baseUrl: "https://example.invalid/v1",
        }),
      ),
      yield* outcome(disableAcpRegistryProvider({ ...input, providerId: "main" })),
    ];
    const started = yield* fs.exists(record);
    return { outcomes, started };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// Sessions for these agents are refused in an untrusted checkout; so are the
// management calls that would start the same agent in that folder.
for (const [label, settings, name] of [
  ["registry Claude Agent", { agentId: "claude-acp" }, "Claude Agent"],
  ["registry Cursor", { agentId: "cursor" }, "Cursor"],
  [
    "a local claude-agent-acp",
    { source: "local", commandPath: "npx", commandArgs: ["@zed-industries/claude-agent-acp"] },
    "Claude Agent",
  ],
  [
    "a local cursor-agent",
    { source: "local", commandPath: "/usr/local/bin/cursor-agent" },
    "Cursor",
  ],
  [
    "Cursor's agent command",
    { source: "local", commandPath: "/Users/x/.local/bin/agent", commandArgs: ["acp"] },
    "Cursor",
  ],
] as const) {
  it.effect(
    `refuses session list, delete and provider calls for ${label} in an untrusted checkout`,
    () =>
      Effect.gen(function* () {
        const { outcomes, started } = yield* managementCalls(settings, true);
        assert.strictEqual(started, false);
        assert.strictEqual(outcomes.length, 5);
        for (const outcome of outcomes) {
          assert.include(outcome, `${name} through ACP loads this checkout's own agent settings`);
        }
      }),
  );
}

it.effect("still starts registry Claude Agent for management calls in a trusted checkout", () =>
  Effect.gen(function* () {
    const { started } = yield* managementCalls({ agentId: "claude-acp" }, false);
    assert.strictEqual(started, true);
  }),
);
