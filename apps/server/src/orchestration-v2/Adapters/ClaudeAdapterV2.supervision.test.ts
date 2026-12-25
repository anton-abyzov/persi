// @effect-diagnostics nodeBuiltinImport:off - writes a stand-in Claude Code script to a private folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProviderSessionId, ThreadId } from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { ProviderProcessSupervisor, make } from "../../process/ProviderProcessSupervisor.ts";
import * as ProviderEventLoggers from "../../provider/ProviderEventLoggers.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

// Stands in for the Claude Code CLI: reads its input and never answers, so it runs until
// the tree is ended.
const STAND_IN_CLI = "process.stdin.resume();\nsetInterval(() => {}, 1 << 30);\n";

describe("Claude Code process supervision", () => {
  it.live.skipIf(HostProcessPlatform.defaultValue() === "win32")(
    "lowers the CLI's priority and sweeps its tree after the tree is ended",
    () =>
      Effect.gen(function* () {
        const folder = NodeFS.mkdtempSync(NodePath.join(process.env.TMPDIR ?? "/tmp", "claude-"));
        const cli = NodePath.join(folder, "cli.mjs");
        NodeFS.writeFileSync(cli, STAND_IN_CLI);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
        );

        const lowered = yield* Deferred.make<number>();
        const swept = yield* Deferred.make<void>();
        // The real supervisor over a fake host: it records the pid it lowers, and the
        // sample its sweep reads holds nothing for it to signal.
        const supervisor = yield* make(
          {
            platform: "darwin",
            serverPid: process.pid,
            readTable: Deferred.succeed(swept, undefined).pipe(Effect.as([])),
            signal: () => undefined,
            setNice: (pid) => {
              Deferred.doneUnsafe(lowered, Effect.succeed(pid));
            },
          },
          { sampleInterval: "1 hour" },
        );
        const runner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.pipe(
          Effect.provide(ClaudeAdapterV2.layerQueryRunner),
          Effect.provideService(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        );
        const session = yield* runner
          .open({
            threadId: ThreadId.make("thread-claude-supervision"),
            providerSessionId: ProviderSessionId.make("provider-session-claude-supervision"),
            options: {
              model: "claude-test",
              tools: [],
              permissionMode: "default",
              sessionId: "00000000-0000-4000-8000-000000000000",
              cwd: folder,
              pathToClaudeCodeExecutable: cli,
              executable: "node",
            },
          })
          .pipe(Effect.provideService(ProviderProcessSupervisor, supervisor));

        const pid = yield* Deferred.await(lowered);
        expect(pid).toBeGreaterThan(1);
        expect(pid).not.toBe(process.pid);
        expect(Deferred.isDoneUnsafe(swept)).toBe(false);

        yield* session.endProcessTree ?? Effect.void;
        yield* Deferred.await(swept);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
