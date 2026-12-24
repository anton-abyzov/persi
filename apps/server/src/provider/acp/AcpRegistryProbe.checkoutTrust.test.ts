// @effect-diagnostics nodeBuiltinImport:off -- the mock agent is a real Node child process.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AcpRegistrySettings, ProviderInstanceId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { deleteAcpRegistrySession, listAcpRegistrySessions } from "./AcpRegistryProbe.ts";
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
