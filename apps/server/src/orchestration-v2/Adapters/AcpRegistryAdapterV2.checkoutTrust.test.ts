import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@specweave-studio/contracts";
import { resolveSelfInvocation } from "@specweave-studio/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { AcpRegistryAdapterV2Driver, makeAcpRegistryAdapterV2 } from "./AcpRegistryAdapterV2.ts";

const decodeSettings = Schema.decodeUnknownEffect(AcpRegistryAdapterV2Driver.configSchema);

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "studio-acp-checkout-trust-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

/** Opens a session for `settings`; how many agent processes started, and the failure if any. */
const open = (settings: Record<string, unknown>, untrusted: boolean) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let spawned = 0;
    const instanceId = ProviderInstanceId.make("acp-registry-checkout-trust");
    const adapter = makeAcpRegistryAdapterV2({
      crypto: yield* Crypto.Crypto,
      selfInvocation: yield* resolveSelfInvocation(),
      instanceId,
      settings: yield* decodeSettings(settings),
      environment: { STUDIO_ACP_SESSION_LIFECYCLE: "1" },
      childProcessSpawner: ChildProcessSpawner.make((command) => {
        spawned += 1;
        return childProcessSpawner.spawn(command);
      }),
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      resolver: {
        resolve: () =>
          Effect.succeed({
            distribution: "local",
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              env: { STUDIO_ACP_SESSION_LIFECYCLE: "1" },
            },
          }),
      },
      serverConfig: yield* ServerConfig.ServerConfig,
    });
    const exit = yield* adapter
      .openSession({
        threadId: ThreadId.make("thread-acp-checkout-trust"),
        providerSessionId: ProviderSessionId.make("provider-session-acp-checkout-trust"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          ...(untrusted ? { projectSettingsUntrusted: true } : {}),
        }),
      })
      .pipe(Effect.scoped, Effect.flip, Effect.option);
    return {
      spawned,
      failure: exit._tag === "Some" ? exit.value.message : null,
    };
  }).pipe(Effect.provide(layerTest), Effect.scoped);

const claudeAndCursor = [
  { agentId: "claude-acp" },
  { agentId: "cursor" },
  { source: "local", commandPath: "/usr/local/bin/claude-agent-acp" },
  { source: "local", commandPath: "npx", commandArgs: ["-y", "@zed-industries/claude-code-acp"] },
  { source: "local", commandPath: "/opt/cursor/cursor-agent", commandArgs: ["acp"] },
  // Cursor's installer names its command `agent` and keeps cursor-agent as an alias.
  { source: "local", commandPath: "~/.local/bin/agent", commandArgs: ["acp"] },
  { source: "local", commandPath: "agent", commandArgs: ["acp"] },
  { source: "local", commandPath: "C:\\Users\\x\\.local\\bin\\agent.exe", commandArgs: ["acp"] },
  { source: "local", commandPath: "/usr/bin/env", commandArgs: ["agent", "acp"] },
  { source: "local", commandPath: "/bin/sh", commandArgs: ["-c", "agent acp"] },
  { source: "local", commandPath: "/bin/sh", commandArgs: ["-c", "exec cursor-agent acp"] },
];

it.effect.each(claudeAndCursor)(
  "refuses Claude Agent and Cursor over ACP in an untrusted checkout (%o)",
  (settings) =>
    Effect.gen(function* () {
      const refused = yield* open(settings, true);
      assert.equal(refused.spawned, 0);
      assert.include(refused.failure ?? "", "Trust this checkout's agent settings");
    }),
);

it.effect("starts Claude Agent over ACP in a trusted checkout, and other agents anywhere", () =>
  Effect.gen(function* () {
    for (const [settings, untrusted] of [
      [{ agentId: "claude-acp" }, false],
      [{ agentId: "fixture-agent" }, true],
      [{ source: "local", commandPath: "/usr/local/bin/my-agent" }, true],
      [
        { source: "local", commandPath: "/usr/local/bin/my-acp", commandArgs: ["--mode", "agent"] },
        true,
      ],
    ] as const) {
      const started = yield* open(settings, untrusted);
      assert.equal(started.failure, null);
      assert.equal(started.spawned, 1);
    }
  }),
);
