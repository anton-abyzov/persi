import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@specweave-studio/contracts";
import { createModelSelection } from "@specweave-studio/shared/model";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import {
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import { makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const reply = JSON.stringify({ structured_output: { subject: "Add a change", body: "" } });

/** An in-process `claude` that records each command and answers with `reply`. */
const recordingSpawner = () => {
  const spawned: Array<{ readonly args: ReadonlyArray<string>; readonly cwd?: string }> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag === "StandardCommand") {
        spawned.push({
          args: command.args,
          ...(typeof command.options.cwd === "string" ? { cwd: command.options.cwd } : {}),
        });
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999_999_998),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(reply)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, spawned };
};

const commitMessage = (untrustedCheckout: boolean | undefined) =>
  Effect.gen(function* () {
    const recorded = recordingSpawner();
    const textGeneration = yield* makeClaudeTextGeneration(
      decodeClaudeSettings({}),
      {},
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recorded.spawner));
    yield* textGeneration.generateCommitMessage({
      cwd: "/repos/clone",
      branch: "main",
      stagedSummary: "M README.md",
      stagedPatch: "diff --git a/README.md b/README.md",
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        SYNTHETIC_CLAUDE_STANDARD_MODEL,
      ),
      ...(untrustedCheckout === undefined ? {} : { untrustedCheckout }),
    });
    assert.strictEqual(recorded.spawned.length, 1);
    return recorded.spawned[0]!;
  }).pipe(Effect.provide(NodeServices.layer));

/** The argument list `claude -p` got before the switch existed, minus the schema. */
const withoutSchema = (args: ReadonlyArray<string>) => {
  const at = args.indexOf("--json-schema");
  return at === -1 ? [...args] : [...args.slice(0, at), ...args.slice(at + 2)];
};
const TRUSTED_ARGS = [
  "-p",
  "--output-format",
  "json",
  "--model",
  `${SYNTHETIC_CLAUDE_STANDARD_MODEL}[expanded]`,
  "--effort",
  "high",
  "--settings",
  '{"disableAllHooks":true,"fastMode":false}',
  "--tools",
  "",
  "--disable-slash-commands",
  "--strict-mcp-config",
  "--permission-mode",
  "dontAsk",
];

it.effect("runs claude -p in an untrusted checkout with user settings only", () =>
  Effect.gen(function* () {
    const spawned = yield* commitMessage(true);
    const args = spawned.args;
    const at = args.indexOf("--setting-sources");
    assert.isAtLeast(at, 0, `no --setting-sources in ${args.join(" ")}`);
    assert.strictEqual(args[at + 1], "user");
    // No project MCP servers either, and the rest of the flags are unchanged.
    assert.include(args, "--strict-mcp-config");
    assert.deepStrictEqual(
      withoutSchema(args).filter((_, index, all) => {
        const settingSources = all.indexOf("--setting-sources");
        return index !== settingSources && index !== settingSources + 1;
      }),
      TRUSTED_ARGS,
    );
    assert.strictEqual(spawned.cwd, "/repos/clone");
  }),
);

it.effect("builds the same claude -p arguments as before for a trusted or unset checkout", () =>
  Effect.gen(function* () {
    for (const untrustedCheckout of [undefined, false]) {
      const spawned = yield* commitMessage(untrustedCheckout);
      assert.deepStrictEqual(withoutSchema(spawned.args), TRUSTED_ARGS);
      assert.strictEqual(spawned.cwd, "/repos/clone");
    }
  }),
);
