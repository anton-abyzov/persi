import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { createModelSelection } from "@specweave-studio/shared/model";
import { parse as parseToml } from "smol-toml";
import { expect } from "vite-plus/test";

import {
  CodexSettings,
  ProviderInstanceId,
  TextGenerationError,
} from "@specweave-studio/contracts";

import * as ServerConfig from "../config.ts";
import { CODEX_TEXT_GENERATION_FEATURES_OFF } from "../provider/codexLaunchArgs.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { CODEX_MCP_LIST_TIMEOUT } from "./codexMcpOff.ts";
import { writeFakeCli } from "../testUtils/fakeCli.ts";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "studio-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  exitCode?: number;
  stderr?: string;
  requireImage?: boolean;
  requireServiceTier?: string;
  requireReasoningEffort?: string;
  forbidReasoningEffort?: boolean;
  requireArg?: string;
  forbidArg?: string;
  stdinMustContain?: string;
  stdinMustNotContain?: string;
  /** Where the stub writes its argv as JSON. */
  argsLogPath?: string;
  /** Where the stub writes the CODEX_HOME it was given. */
  codexHomeLogPath?: string;
  /** Where the stub appends one JSON line per call: argv, cwd and environment. */
  callLogPath?: string;
  /** What `codex mcp list --json` reports, before the run's `mcp_servers` overrides. */
  mcpServers?: ReadonlyArray<{ readonly name: string; readonly enabled?: boolean }>;
  /** How `codex mcp list` misbehaves; by default it applies the overrides and answers. */
  mcpList?: "fails" | "hangs" | "not-json" | "wrong-shape" | "ignores-overrides";
}

// The stub walks argv the way the shell script it replaced did: `--image`,
// `--config key=value`, and `--output-last-message <path>` are consumed, the
// prompt arrives on stdin, and each check exits with its own code so a
// failing test names the assertion that tripped.
function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireImage: input.requireImage ?? false,
    requireServiceTier: input.requireServiceTier ?? null,
    requireReasoningEffort: input.requireReasoningEffort ?? null,
    forbidReasoningEffort: input.forbidReasoningEffort ?? false,
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    stdinMustContain: input.stdinMustContain ?? null,
    stdinMustNotContain: input.stdinMustNotContain ?? null,
    argsLogPath: input.argsLogPath ?? null,
    codexHomeLogPath: input.codexHomeLogPath ?? null,
    callLogPath: input.callLogPath ?? null,
    mcpServers: input.mcpServers ?? [],
    mcpList: input.mcpList ?? null,
    stderr: input.stderr ?? null,
    output: input.output,
    exitCode: input.exitCode ?? 0,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        "if (check.callLogPath !== null) {",
        "  NodeFS.appendFileSync(",
        "    check.callLogPath,",
        '    JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + "\\n",',
        "  );",
        "}",
        // `codex mcp list --json`: the servers, each named in a `mcp_servers=`
        // override turned off unless the case says Codex ignores it.
        'if (args[0] === "mcp") {',
        '  if (check.mcpList === "hangs") setTimeout(() => process.exit(3), 600_000);',
        '  else if (check.mcpList === "fails") {',
        '    process.stderr.write("Error: failed to load bootstrap configuration\\n");',
        "    process.exitCode = 1;",
        '  } else if (check.mcpList === "not-json") process.stdout.write("No MCP servers configured yet.\\n");',
        '  else if (check.mcpList === "wrong-shape") process.stdout.write(JSON.stringify({ servers: [] }));',
        "  else {",
        "    const off = new Set();",
        "    for (let index = 0; index < args.length; index += 1) {",
        '      const value = args[index - 1] === "--config" ? args[index] : "";',
        '      if (!value.startsWith("mcp_servers=")) continue;',
        '      for (const match of value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)) off.add(match[1]);',
        "    }",
        "    const servers = check.mcpServers.map((server) => ({",
        "      name: server.name,",
        "      enabled:",
        "        server.enabled !== false &&",
        '        (check.mcpList === "ignores-overrides" || !off.has(server.name)),',
        '      transport: { type: "stdio", command: "server", args: [] },',
        "    }));",
        "    process.stdout.write(JSON.stringify(servers, null, 2));",
        "  }",
        "} else {",
        "if (check.argsLogPath !== null) NodeFS.writeFileSync(check.argsLogPath, JSON.stringify(args));",
        "if (check.codexHomeLogPath !== null) NodeFS.writeFileSync(check.codexHomeLogPath, process.env.CODEX_HOME ?? '');",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let seenImage = false;",
        'let seenServiceTier = "";',
        'let seenReasoningEffort = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--image") {',
        "    index += 1;",
        "    if (args[index]) seenImage = true;",
        '  } else if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("service_tier=")) seenServiceTier = value;',
        '    if (value.startsWith("model_reasoning_effort=")) seenReasoningEffort = value;',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        "const chunks = [];",
        "for await (const chunk of process.stdin) chunks.push(chunk);",
        'const stdinContent = Buffer.concat(chunks).toString("utf8");',
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        'if (process.env.PWDEBUG !== "0" || process.env.PLAYWRIGHT_HTML_OPEN !== "never") {',
        '  fail("text generation must run with the headless browser environment", 10);',
        "}",
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        'if (check.requireImage && !seenImage) fail("missing --image input", 2);',
        "if (",
        "  check.requireServiceTier !== null &&",
        '  seenServiceTier !== `service_tier="${check.requireServiceTier}"`',
        ") {",
        '  fail("unexpected service tier config: " + seenServiceTier, 5);',
        "}",
        "if (",
        "  check.requireReasoningEffort !== null &&",
        '  seenReasoningEffort !== `model_reasoning_effort="${check.requireReasoningEffort}"`',
        ") {",
        '  fail("unexpected reasoning effort config: " + seenReasoningEffort, 6);',
        "}",
        "if (check.forbidReasoningEffort && seenReasoningEffort.length > 0) {",
        '  fail("reasoning effort config should be omitted: " + seenReasoningEffort, 7);',
        "}",
        "if (check.stdinMustContain !== null && !stdinContent.includes(check.stdinMustContain)) {",
        '  fail("stdin missing expected content", 3);',
        "}",
        "if (check.stdinMustNotContain !== null && stdinContent.includes(check.stdinMustNotContain)) {",
        '  fail("stdin contained forbidden content", 4);',
        "}",
        'if (check.stderr !== null) process.stderr.write(check.stderr + "\\n");',
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "process.exitCode = check.exitCode;",
        "}",
        "",
      ].join("\n"),
    });
  });
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    environment?: NodeJS.ProcessEnv;
    models?: ReadonlyArray<string>;
    managedRuntime?: boolean;
    homePath?: string;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
      ...(input.homePath === undefined ? {} : { homePath: input.homePath }),
    });
    // A scratch CODEX_HOME, so no test reads the developer's own Codex config.
    const environment = {
      ...process.env,
      CODEX_HOME: path.join(tempDir, "codex-home"),
      ...input.environment,
    };
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      environment,
      Effect.succeed(
        (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
      ),
      input.managedRuntime
        ? Effect.succeed({
            config,
            environment,
            revision: "test",
          })
        : undefined,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect.each(["gpt-5.6-luna", "openai.gpt-5.6-luna"])(
    "dispatches the qualified live model for %s",
    (selectedModel) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Bedrock title" }),
          models: ["openai.gpt-5.6-luna"],
          requireArg: "--model openai.gpt-5.6-luna",
          forbidArg: "--model gpt-5.6-luna",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Bedrock title");
          }),
      ),
  );
  it.effect("runs codex exec with the headless browser environment", () =>
    // The fake CLI exits with code 10 unless it sees the headless values.
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Headless title" }),
        environment: { PWDEBUG: "1", PLAYWRIGHT_HTML_OPEN: "always" },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Headless title");
        }),
    ),
  );

  it.effect("generates and sanitizes commit messages without branch by default", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject:
            "  Add important change to the system with too much detail and a trailing period.\nsecondary line",
          body: "\n- added migration\n- updated tests\n",
        }),
        stdinMustNotContain: "branch must be a short semantic git branch fragment",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.subject.length).toBeLessThanOrEqual(72);
          expect(generated.subject.endsWith(".")).toBe(false);
          expect(generated.body).toBe("- added migration\n- updated tests");
          expect(generated.branch).toBeUndefined();
        }),
    ),
  );

  it.effect(
    "forwards codex service tier and non-default reasoning effort into codex exec config",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            subject: "Add important change",
            body: "",
          }),
          requireServiceTier: "priority",
          requireReasoningEffort: "xhigh",
          stdinMustNotContain: "branch must be a short semantic git branch fragment",
        },
        (textGeneration) =>
          textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
              { id: "reasoningEffort", value: "xhigh" },
              { id: "serviceTier", value: "priority" },
            ]),
          }),
      ),
  );

  it.effect("omits a persisted service tier for managed ChatGPT text generation", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update project", body: "" }),
        managedRuntime: true,
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/chatgpt",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --listen off",
        requireArg: "--strict-config",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("keeps plugins, apps, connectors and hooks off even when launch args enable them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-text-args-" });
      const argsLogPath = path.join(logDir, "args.json");
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ subject: "Add important change", body: "" }),
          launchArgs:
            "--enable plugins --enable=apps --enable connectors --enable hooks --enable=codex_hooks --enable web_search -c features.plugins=true",
          argsLogPath,
        },
        (textGeneration) =>
          textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          }),
      );
      const args: Array<string> = JSON.parse(yield* fs.readFileString(argsLogPath));
      const enabled = args.flatMap((arg, index) =>
        arg === "--enable"
          ? [args[index + 1]]
          : arg.startsWith("--enable=")
            ? [arg.slice("--enable=".length)]
            : [],
      );
      expect(enabled).toEqual(["web_search"]);
      const lastConfig = (key: string) =>
        args.findLastIndex((arg, index) => args[index - 1] === "--config" && arg.startsWith(key));
      const userOverride = args.indexOf("features.plugins=true");
      for (const feature of ["plugins", "apps", "connectors", "hooks", "codex_hooks"]) {
        const index = lastConfig(`features.${feature}=`);
        expect(args[index]).toBe(`features.${feature}=false`);
        expect(index).toBeGreaterThan(userOverride);
      }
    }),
  );

  it.effect("uses STUDIO_CODEX_LAUNCH_ARGS for codex exec over settings", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--enable settings-feature",
        environment: { ...process.env, STUDIO_CODEX_LAUNCH_ARGS: " --strict-config --listen off " },
        requireArg: "--strict-config",
        forbidArg: "settings-feature",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("defaults git text generation codex effort to low", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        requireReasoningEffort: "low",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates commit message with branch when includeBranch is true", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
          branch: "fix/important-system-change",
        }),
        stdinMustContain: "branch must be a short semantic git branch fragment",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateCommitMessage({
            cwd: process.cwd(),
            branch: "feature/codex-effect",
            stagedSummary: "M README.md",
            stagedPatch: "diff --git a/README.md b/README.md",
            includeBranch: true,
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.subject).toBe("Add important change");
          expect(generated.branch).toBe("feature/fix/important-system-change");
        }),
    ),
  );

  it.effect("generates branch names and normalizes branch fragments", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "  Feat/Session  ",
        }),
        stdinMustNotContain: "Image attachments supplied to the model",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "Please update session handling.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });

          expect(generated.branch).toBe("feat/session");
        }),
    ),
  );

  it.effect.each([
    {
      mode: "static",
      output: "Add Search",
      expected: "team/add-search",
      instruction: "without a prefix or namespace",
    },
    {
      mode: "semantic",
      output: "feat/add-search",
      expected: "feat/add-search",
      instruction: "semantic prefix",
    },
    {
      mode: "custom",
      output: "Alice/ABC-123.v2",
      expected: "Alice/ABC-123.v2",
      instruction: "Preserve the issue ID and capitalization.",
    },
  ] as const)("generates a branch using $mode naming", (example) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: example.output }),
        stdinMustContain: example.instruction,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateBranchName({
            cwd: process.cwd(),
            message: "Add search",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            naming: {
              mode: example.mode,
              prefix: "team/",
              instructions: "Preserve the issue ID and capitalization.",
            },
          });
          expect(generated.branch).toBe(example.expected);
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers (e.g. the worktree branch rename fork) can run
          // after their launching request's scope has closed; temp files must
          // not be tied to that ambient scope or they are reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("returns the refinement signal for an unresolved subject", () =>
    withFakeCodexEnv(
      { output: JSON.stringify({ title: "Investigate issue", needsRefinement: true }) },
      (textGeneration) =>
        Effect.gen(function* () {
          expect(
            yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Fix this",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            }),
          ).toEqual({ title: "Investigate issue", needsRefinement: true });
        }),
    ),
  );

  it.effect("passes image attachments through as codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
        stdinMustContain: "Attachment metadata:",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-branch-image-attachment";
          const attachmentPath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(attachmentPath, Buffer.from("hello"));

          const generated = yield* textGeneration.generateBranchName({
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            cwd: process.cwd(),
            message: "Fix layout bug from screenshot.",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "bug.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
          });

          expect(generated.branch).toBe("fix/ui-regression");
        }),
    ),
  );

  it.effect("ignores missing attachment ids for codex image inputs", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "fix/ui-regression",
        }),
        requireImage: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const missingAttachmentId = "thread-missing-attachment";
          const missingPath = path.join(attachmentsDir, `${missingAttachmentId}.png`);
          yield* fs.remove(missingPath).pipe(Effect.ignore);

          const result = yield* textGeneration
            .generateBranchName({
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              cwd: process.cwd(),
              message: "Fix layout bug from screenshot.",
              attachments: [
                {
                  type: "image",
                  id: missingAttachmentId,
                  name: "outside.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
            })
            .pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure).toBeInstanceOf(TextGenerationError);
            expect(result.failure.message).toContain("missing --image input");
          }
        }),
    ),
  );

  it.effect(
    "fails with typed TextGenerationError when codex returns wrong branch payload shape",
    () =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({
            title: "This is not a branch payload",
          }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration
              .generateBranchName({
                cwd: process.cwd(),
                message: "Fix websocket reconnect flake",
                modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              })
              .pipe(Effect.result);

            expect(Result.isFailure(result)).toBe(true);
            if (Result.isFailure(result)) {
              expect(result.failure).toBeInstanceOf(TextGenerationError);
              expect(result.failure.message).toContain("Codex returned invalid structured output");
            }
          }),
      ),
  );

  it.effect("returns typed TextGenerationError when codex exits non-zero", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "ignored", body: "" }),
        exitCode: 1,
        stderr: "codex execution failed",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration
            .generateCommitMessage({
              cwd: process.cwd(),
              branch: "feature/codex-error",
              stagedSummary: "M README.md",
              stagedPatch: "diff --git a/README.md b/README.md",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure).toBeInstanceOf(TextGenerationError);
            expect(result.failure.message).toContain(
              "Codex CLI command failed: codex execution failed",
            );
          }
        }),
    ),
  );
});

interface CodexConfigCase {
  /** Files under a scratch root, by relative path. */
  readonly files?: Readonly<Record<string, string>>;
  /** Folders under the scratch root, such as `repo/.git`. */
  readonly folders?: ReadonlyArray<string>;
  /** Symbolic links: relative link path to relative target. */
  readonly links?: Readonly<Record<string, string>>;
  /** The run's cwd, relative to the root. */
  readonly cwd?: string;
  /** CODEX_HOME as given to the server; relative values stay relative. Default `<root>/home`. */
  readonly codexHome?: (root: string) => string;
  readonly homePath?: (root: string) => string;
  /** More environment for the server, such as Windows-style keys. */
  readonly environment?: (root: string) => NodeJS.ProcessEnv;
  readonly launchArgs?: string;
  readonly mcpServers?: FakeCodexInput["mcpServers"];
  readonly mcpList?: FakeCodexInput["mcpList"];
}

interface CodexCall {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

const runWithCodexConfig = (input: CodexConfigCase) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-config-" }),
    );
    for (const folder of input.folders ?? []) {
      yield* fs.makeDirectory(path.join(root, folder), { recursive: true });
    }
    for (const [file, content] of Object.entries(input.files ?? {})) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
      yield* fs.writeFileString(path.join(root, file), content);
    }
    for (const [link, target] of Object.entries(input.links ?? {})) {
      yield* fs.symlink(path.join(root, target), path.join(root, link));
    }
    const cwd = path.join(root, input.cwd ?? "work");
    yield* fs.makeDirectory(cwd, { recursive: true });
    const callLogPath = path.join(root, "calls.jsonl");
    const result = yield* withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update the config", body: "" }),
        callLogPath,
        ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
        ...(input.mcpList === undefined ? {} : { mcpList: input.mcpList }),
        ...(input.launchArgs === undefined ? {} : { launchArgs: input.launchArgs }),
        ...(input.homePath === undefined ? {} : { homePath: input.homePath(root) }),
        environment: {
          CODEX_HOME: input.codexHome?.(root) ?? path.join(root, "home"),
          ...input.environment?.(root),
        },
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd,
          branch: "main",
          stagedSummary: "M config.ts",
          stagedPatch: "diff --git a/config.ts b/config.ts",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ).pipe(Effect.result);
    const calls: ReadonlyArray<CodexCall> = (yield* fs.exists(callLogPath))
      ? (yield* fs.readFileString(callLogPath))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    const exec = calls.find((call) => call.args[0] === "exec");
    const execArgs = exec?.args ?? [];
    // exec's own flags: the launch args, then the features text generation
    // keeps off; the MCP and notify overrides follow, up to `--ephemeral`.
    const featuresAt = execArgs.findIndex((_, index) =>
      CODEX_TEXT_GENERATION_FEATURES_OFF.every((arg, offset) => execArgs[index + offset] === arg),
    );
    const flagsEnd = featuresAt + CODEX_TEXT_GENERATION_FEATURES_OFF.length;
    return {
      result,
      lists: calls.filter((call) => call.args[0] === "mcp"),
      exec,
      execArgs,
      flags: execArgs.slice(1, flagsEnd),
      overrides: execArgs.slice(flagsEnd, execArgs.indexOf("--ephemeral")),
      root,
      cwd,
      readFile: (file: string) => fs.readFileString(path.join(root, file)),
    };
  });

const offOverrides = (...names: ReadonlyArray<string>) => [
  ...(names.length === 0
    ? []
    : ["--config", `mcp_servers={${names.map((name) => `"${name}"={enabled=false}`).join(",")}}`]),
  "--config",
  "notify=[]",
];
const LIST = ["mcp", "list", "--json"];
// The list calls skip OAuth discovery, so they send no request to an HTTP server.
const OAUTH_STORE_OFF = ["--config", 'mcp_oauth_credentials_store="disabled"'];

const expectFailedClosed = (run: Effect.Success<ReturnType<typeof runWithCodexConfig>>) => {
  expect(run.exec).toBeUndefined();
  expect(Result.isFailure(run.result)).toBe(true);
  if (Result.isFailure(run.result)) {
    expect(run.result.failure).toBeInstanceOf(TextGenerationError);
    expect(run.result.failure.message).toContain(
      "Codex MCP servers could not be turned off for text generation",
    );
  }
};

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration MCP servers and notify", (it) => {
  it.effect("asks codex mcp list with exec's cwd, environment and launch flags", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        launchArgs: [
          "--strict-config",
          `-c 'project_root_markers=[".hg"]'`,
          `--config='model_verbosity="low"'`,
          "--enable web_search --disable=shell_tool --enable plugins",
        ].join(" "),
        homePath: (root) => `${root}/setting-home`,
        mcpServers: [{ name: "usersrv" }],
      });

      expect(run.flags.slice(0, 7)).toEqual([
        "--strict-config",
        "-c",
        'project_root_markers=[".hg"]',
        '--config=model_verbosity="low"',
        "--enable",
        "web_search",
        "--disable=shell_tool",
      ]);
      // `codex mcp list` takes every flag exec gets but `--strict-config`.
      const listFlags = run.flags.filter((arg) => arg !== "--strict-config");
      expect(run.lists.map((call) => call.args)).toEqual([
        [...LIST, ...listFlags, ...OAUTH_STORE_OFF],
        [...LIST, ...listFlags, ...OAUTH_STORE_OFF, ...run.overrides],
      ]);
      for (const list of run.lists) {
        expect(list.cwd).toBe(run.exec?.cwd);
        expect(list.env).toEqual(run.exec?.env);
      }
      expect(run.exec?.env.CODEX_HOME).toBe(`${run.root}/setting-home`);
    }),
  );

  it.effect("turns off each server Codex lists and notify, then checks they are off", () =>
    Effect.gen(function* () {
      const userConfig = [
        'model_provider = "azure"',
        'notify = ["/bin/sh", "notify.sh"]',
        "",
        "[model_providers.azure]",
        'name = "Azure"',
        'base_url = "https://example.invalid/openai"',
        "",
        "[mcp_servers.hosted]",
        'url = "https://mcp.example.invalid/mcp/secret-token"',
        "",
      ].join("\n");
      const run = yield* runWithCodexConfig({
        files: { "home/config.toml": userConfig },
        mcpServers: [
          { name: "usersrv" },
          { name: "hosted" },
          { name: "dotted.name" },
          { name: "a:b@c/d.e-f_0" },
          { name: "already-off", enabled: false },
        ],
      });

      expect(run.overrides).toEqual(
        offOverrides("a:b@c/d.e-f_0", "dotted.name", "hosted", "usersrv"),
      );
      expect(parseToml(`v = ${run.overrides[1]!.slice("mcp_servers=".length)}`)).toEqual({
        v: {
          "a:b@c/d.e-f_0": { enabled: false },
          "dotted.name": { enabled: false },
          hosted: { enabled: false },
          usersrv: { enabled: false },
        },
      });
      // No placeholder transport and nothing a config file holds but the name.
      expect(run.execArgs.join(" ")).not.toMatch(/command=|url=|secret-token|mcp-server-off/);
      expect(run.lists).toHaveLength(2);
      expect(run.lists[1]?.args.slice(-run.overrides.length)).toEqual(run.overrides);
      expect(run.execArgs).not.toContain("--ignore-user-config");
      expect(run.execArgs.filter((arg) => arg.startsWith("model_provider"))).toEqual([]);
      expect(yield* run.readFile("home/config.toml")).toBe(userConfig);
    }),
  );

  it.effect("turns off only notify, with one list call, when Codex lists no running server", () =>
    Effect.gen(function* () {
      const userConfig =
        'forced_login_method = "chatgpt"\nforced_chatgpt_workspace_id = "ws_enterprise"\n';
      const run = yield* runWithCodexConfig({
        files: { "home/config.toml": userConfig },
        mcpServers: [{ name: "already-off", enabled: false }],
      });

      expect(run.overrides).toEqual(offOverrides());
      expect(run.lists).toHaveLength(1);
      expect(run.execArgs.filter((arg) => arg.includes("forced_"))).toEqual([]);
      expect(yield* run.readFile("home/config.toml")).toBe(userConfig);
    }),
  );

  it.effect("puts the overrides after launch args that define a server", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        launchArgs: '-c mcp_servers.clisrv.command="cli"',
        mcpServers: [{ name: "clisrv" }],
      });

      expect(run.overrides).toEqual(offOverrides("clisrv"));
      expect(run.execArgs.indexOf('mcp_servers.clisrv.command="cli"')).toBeLessThan(
        run.execArgs.indexOf('mcp_servers={"clisrv"={enabled=false}}'),
      );
    }),
  );

  // Round 5: `codex mcp list` probes each enabled HTTP server for OAuth
  // (8 GETs with its configured headers, up to 5 s) unless OAuth storage is
  // off. The last `-c` for a key wins, so the list's value goes after the
  // launch args; exec keeps the user's own setting.
  it.effect("keeps codex mcp list from probing HTTP servers, whatever the launch args set", () =>
    Effect.gen(function* () {
      const userStore = 'mcp_oauth_credentials_store="keyring"';
      const run = yield* runWithCodexConfig({
        launchArgs: `-c '${userStore}'`,
        mcpServers: [{ name: "hosted" }],
      });

      const storeSettings = (args: ReadonlyArray<string>) =>
        args.filter((arg) => arg.startsWith("mcp_oauth_credentials_store="));
      expect(run.lists).toHaveLength(2);
      for (const list of run.lists) {
        expect(storeSettings(list.args)).toEqual([userStore, OAUTH_STORE_OFF[1]]);
      }
      expect(storeSettings(run.execArgs)).toEqual([userStore]);
    }),
  );

  it.effect.each([
    ["codex mcp list fails", { mcpList: "fails" }],
    ["codex mcp list prints text that is not JSON", { mcpList: "not-json" }],
    ["codex mcp list prints JSON that is not a server list", { mcpList: "wrong-shape" }],
    ["a server is still on after the overrides", { mcpList: "ignores-overrides" }],
    ["a running server's name cannot go on the command line", { name: "evil&calc" }],
  ] as const)("fails closed without running codex exec when %s", ([, testCase]) =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        mcpServers: [{ name: "usersrv" }, ...("name" in testCase ? [{ name: testCase.name }] : [])],
        ...("mcpList" in testCase ? { mcpList: testCase.mcpList } : {}),
      });

      expectFailedClosed(run);
      expect(run.lists.length).toBeGreaterThan(0);
    }),
  );

  it.effect("lets a turned-off server with any name stay as it is", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        mcpServers: [{ name: "usersrv" }, { name: "evil&calc", enabled: false }],
      });

      expect(run.overrides).toEqual(offOverrides("usersrv"));
      expect(run.execArgs.join(" ")).not.toContain("calc");
    }),
  );

  it.effect("fails closed without running codex exec when codex mcp list does not answer", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const listStarted = yield* Deferred.make<void>();
      const watched = ChildProcessSpawner.make((command) =>
        spawner
          .spawn(command)
          .pipe(
            Effect.tap(() =>
              (command as unknown as { readonly args: ReadonlyArray<string> }).args.includes("mcp")
                ? Deferred.succeed(listStarted, undefined)
                : Effect.void,
            ),
          ),
      );
      const fiber = yield* runWithCodexConfig({
        mcpServers: [{ name: "usersrv" }],
        mcpList: "hangs",
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, watched),
        Effect.forkChild,
      );
      yield* Deferred.await(listStarted);
      yield* TestClock.adjust(CODEX_MCP_LIST_TIMEOUT);
      const run = yield* Fiber.join(fiber);

      // `listStarted` shows the list call ran; the timeout may kill it before it logs.
      expectFailedClosed(run);
      expect(Result.isFailure(run.result) && run.result.failure.message).toContain("timed out");
    }),
  );

  // Round 2 of the review found config layouts the server's own walk of the
  // config files missed. Codex now names the servers itself, from the same
  // cwd, environment and flags as exec, so each layout turns its server off.
  it.effect.each([
    [
      "a Windows HOME beside USERPROFILE and lower-case env keys",
      {
        environment: (root: string) => ({
          HOME: "/c/Users/alice",
          USERPROFILE: `${root}/profile`,
          codex_home: `${root}/profile/.codex`,
          PROGRAMDATA: `${root}/programdata`,
        }),
        mcpServers: [{ name: "usersrv" }],
      },
      ["usersrv"],
    ],
    [
      "a relative CODEX_HOME through a symlinked cwd",
      {
        folders: ["real/packages/app"],
        files: { "real/packages/my-codex/config.toml": '[mcp_servers.usersrv]\ncommand = "u"\n' },
        links: { "link-app": "real/packages/app" },
        cwd: "link-app",
        codexHome: () => "../my-codex",
        mcpServers: [{ name: "usersrv" }],
      },
      ["usersrv"],
    ],
    [
      "a .git folder without HEAD under a trusted repository",
      {
        folders: ["repo/.git", "repo/sub/.git"],
        files: {
          "repo/.git/HEAD": "ref: refs/heads/main\n",
          "repo/.codex/config.toml": '[mcp_servers.projsrv]\ncommand = "p"\n',
        },
        cwd: "repo/sub",
        mcpServers: [{ name: "projsrv" }],
      },
      ["projsrv"],
    ],
    [
      "project_root_markers set by the launch args",
      {
        folders: ["repo/.hg"],
        files: { "repo/.codex/config.toml": '[mcp_servers.projsrv]\ncommand = "p"\n' },
        cwd: "repo/sub",
        launchArgs: `-c 'project_root_markers=[".hg"]'`,
        mcpServers: [{ name: "projsrv" }],
      },
      ["projsrv"],
    ],
    [
      "an enterprise server with auth = ema_auth",
      {
        files: {
          "home/config.toml":
            '[mcp_servers.corp]\nurl = "https://mcp.corp.example/mcp"\nauth = "ema_auth"\n',
        },
        mcpServers: [{ name: "corp" }],
      },
      ["corp"],
    ],
    [
      "an untrusted child giving a trusted parent's server the other transport",
      {
        folders: ["repo/.git"],
        files: {
          "repo/.git/HEAD": "ref: refs/heads/main\n",
          "repo/.codex/config.toml": '[mcp_servers.shared]\ncommand = "s"\n',
          "repo/sub/.codex/config.toml":
            '[mcp_servers.shared]\nurl = "https://x.example.invalid"\n',
        },
        cwd: "repo/sub",
        mcpServers: [{ name: "shared" }],
      },
      ["shared"],
    ],
  ] as const)("turns off the server Codex loads with %s", ([, testCase, names]) =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig(testCase);

      expect(run.overrides).toEqual(offOverrides(...names));
      expect(run.lists).toHaveLength(2);
      for (const list of run.lists) {
        expect(list.cwd).toBe(run.exec?.cwd);
        expect(list.env).toEqual(run.exec?.env);
        expect(list.args.slice(LIST.length, LIST.length + run.flags.length)).toEqual(run.flags);
        expect(list.args.slice(LIST.length + run.flags.length).slice(0, 2)).toEqual(
          OAUTH_STORE_OFF,
        );
      }
    }),
  );
});
