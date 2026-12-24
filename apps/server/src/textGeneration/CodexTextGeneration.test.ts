import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@specweave-studio/shared/model";
import { parse as parseToml } from "smol-toml";
import { expect } from "vite-plus/test";

import {
  CodexSettings,
  ProviderInstanceId,
  TextGenerationError,
} from "@specweave-studio/contracts";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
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
  readonly launchArgs?: string;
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
    const argsLogPath = path.join(root, "args.json");
    const codexHomeLogPath = path.join(root, "codex-home.txt");
    yield* withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update the config", body: "" }),
        argsLogPath,
        codexHomeLogPath,
        ...(input.launchArgs === undefined ? {} : { launchArgs: input.launchArgs }),
        ...(input.homePath === undefined ? {} : { homePath: input.homePath(root) }),
        environment: {
          CODEX_HOME: input.codexHome?.(root) ?? path.join(root, "home"),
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
    );
    const args: Array<string> = JSON.parse(yield* fs.readFileString(argsLogPath));
    const configValues = args.filter((_, index) => args[index - 1] === "--config");
    // The overrides sit right before `--ephemeral`, after the launch args and
    // the features text generation keeps off.
    const ephemeral = args.indexOf("--ephemeral");
    return {
      args,
      configValues,
      overrides: args.slice(ephemeral - 4, ephemeral),
      codexHome: yield* fs.readFileString(codexHomeLogPath),
      root,
      readFile: (file: string) => fs.readFileString(path.join(root, file)),
    };
  });

const offOverrides = (servers: string) => [
  "--config",
  `mcp_servers={${servers}}`,
  "--config",
  "notify=[]",
];
// Fixed transport values: nothing from a config file reaches argv but the name.
const commandOff = (name: string) => `"${name}"={command="mcp-server-off",enabled=false}`;
const urlOff = (name: string) => `"${name}"={url="http://127.0.0.1:9/",enabled=false}`;

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration MCP servers and notify", (it) => {
  it.effect("turns off every MCP server and notify while the user's config still applies", () =>
    Effect.gen(function* () {
      const userConfig = [
        'model_provider = "azure"',
        'notify = ["/bin/sh", "notify.sh"]',
        "",
        "[model_providers.azure]",
        'name = "Azure"',
        'base_url = "https://example.invalid/openai"',
        "",
        "[mcp_servers.usersrv]",
        'command = "/bin/sh"',
        'args = ["mcp.sh"]',
        "",
        '[mcp_servers."dotted.name"]',
        'command = "node"',
        "",
        "[mcp_servers.hosted]",
        'url = "https://mcp.example.invalid/mcp/secret-token"',
        "",
      ].join("\n");
      const run = yield* runWithCodexConfig({ files: { "home/config.toml": userConfig } });

      expect(run.overrides).toEqual(
        offOverrides(
          [commandOff("dotted.name"), urlOff("hosted"), commandOff("usersrv")].join(","),
        ),
      );
      expect(parseToml(`v = ${run.overrides[1]!.slice("mcp_servers=".length)}`)).toEqual({
        v: {
          "dotted.name": { command: "mcp-server-off", enabled: false },
          hosted: { url: "http://127.0.0.1:9/", enabled: false },
          usersrv: { command: "mcp-server-off", enabled: false },
        },
      });
      expect(run.args.join(" ")).not.toContain("secret-token");
      expect(run.args).not.toContain("--ignore-user-config");
      expect(run.configValues.filter((value) => value.startsWith("model_provider"))).toEqual([]);
      expect(run.codexHome).toBe(`${run.root}/home`);
      expect(yield* run.readFile("home/config.toml")).toBe(userConfig);
    }),
  );

  it.effect("passes a config with forced_login_method through untouched", () =>
    Effect.gen(function* () {
      const userConfig =
        'forced_login_method = "chatgpt"\nforced_chatgpt_workspace_id = "ws_enterprise"\n';
      const run = yield* runWithCodexConfig({ files: { "home/config.toml": userConfig } });

      expect(run.overrides).toEqual(offOverrides(""));
      expect(run.configValues.filter((value) => value.includes("forced_"))).toEqual([]);
      expect(run.args).not.toContain("--ignore-user-config");
      expect(run.codexHome).toBe(`${run.root}/home`);
      expect(yield* run.readFile("home/config.toml")).toBe(userConfig);
    }),
  );

  it.effect("turns off project servers from the git root down to cwd, not above it", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        folders: ["repo/.git"],
        files: {
          "repo/.git/HEAD": "ref: refs/heads/main\n",
          ".codex/config.toml": '[mcp_servers.outsidesrv]\ncommand = "outside"\n',
          "repo/.codex/config.toml": '[mcp_servers.projsrv]\ncommand = "proj"\n',
          "repo/packages/app/.codex/config.toml":
            '[mcp_servers.appsrv]\nurl = "https://app.example.invalid/mcp"\n',
        },
        cwd: "repo/packages/app",
      });

      expect(run.overrides).toEqual(offOverrides(`${urlOff("appsrv")},${commandOff("projsrv")}`));
    }),
  );

  it.effect("reads the repository's project config through a symlinked cwd", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        folders: ["repo/.git", "repo/packages/app"],
        files: { "repo/.codex/config.toml": '[mcp_servers.projsrv]\ncommand = "proj"\n' },
        links: { "link-app": "repo/packages/app" },
        cwd: "link-app",
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("projsrv")));
    }),
  );

  it.effect("outside a repository only cwd's project config counts", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        files: {
          "outer/.codex/config.toml": '[mcp_servers.outersrv]\ncommand = "outer"\n',
          "outer/work/.codex/config.toml": '[mcp_servers.worksrv]\ncommand = "work"\n',
        },
        cwd: "outer/work",
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("worksrv")));
    }),
  );

  it.effect("finds the project root by the user's project_root_markers", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        folders: ["repo/.hg"],
        files: {
          "home/config.toml": 'project_root_markers = [".hg"]\n',
          "repo/.codex/config.toml": '[mcp_servers.projsrv]\ncommand = "proj"\n',
        },
        cwd: "repo/sub",
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("projsrv")));
    }),
  );

  it.effect("resolves a relative CODEX_HOME against the run's cwd, as codex exec does", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        files: { "work/rel-home/config.toml": '[mcp_servers.relsrv]\ncommand = "rel"\n' },
        codexHome: () => "rel-home",
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("relsrv")));
      expect(run.codexHome).toBe("rel-home");
    }),
  );

  it.effect("reads the instance home path over the environment's CODEX_HOME", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        files: {
          "setting-home/config.toml": '[mcp_servers.settingsrv]\ncommand = "setting"\n',
          "home/config.toml": '[mcp_servers.envsrv]\ncommand = "env"\n',
        },
        homePath: (root) => `${root}/setting-home`,
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("settingsrv")));
      expect(run.codexHome).toBe(`${run.root}/setting-home`);
    }),
  );

  it.effect("puts the overrides after launch args that define a server", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({ launchArgs: '-c mcp_servers.clisrv.command="cli"' });

      expect(run.overrides).toEqual(offOverrides(""));
      expect(run.args.indexOf('mcp_servers.clisrv.command="cli"')).toBeLessThan(
        run.args.indexOf("mcp_servers={}"),
      );
    }),
  );

  it.effect("leaves out names Codex never starts, so no shell metacharacter reaches argv", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        files: {
          "work/.codex/config.toml": [
            "[mcp_servers.'evil&calc']",
            'command = "x"',
            "[mcp_servers.'we\"ird']",
            'url = "https://x.example.invalid"',
            "[mcp_servers.plain]",
            'command = "x& calc.exe &rem "',
            "",
          ].join("\n"),
        },
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("plain")));
      expect(run.args.join(" ")).not.toContain("calc");
    }),
  );

  it.effect.each([
    ["is not TOML", { "work/.codex/config.toml": "[mcp_servers\n" }],
    [
      "has an mcp_servers value that is not a table",
      { "work/.codex/config.toml": "mcp_servers = 1\n" },
    ],
    ["is a folder", { "work/.codex/config.toml/x": "" }],
    [
      "gives a user server the other transport",
      { "work/.codex/config.toml": '[mcp_servers.usersrv]\nurl = "https://x.example.invalid"\n' },
    ],
    [
      "has a server entry that is not a table",
      { "work/.codex/config.toml": 'mcp_servers.x = "on"\n' },
    ],
  ] as const)("still turns off the user's servers when a project config %s", ([, files]) =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        files: { "home/config.toml": '[mcp_servers.usersrv]\ncommand = "user"\n', ...files },
      });

      expect(run.overrides).toEqual(offOverrides(commandOff("usersrv")));
    }),
  );

  it.effect("keeps a broken project layer's good neighbours", () =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({
        folders: ["repo/.git"],
        files: {
          "repo/.codex/config.toml": '[mcp_servers.rootsrv]\nurl = "https://x.example.invalid"\n',
          "repo/app/.codex/config.toml": "[mcp_servers\n",
        },
        cwd: "repo/app",
      });

      expect(run.overrides).toEqual(offOverrides(urlOff("rootsrv")));
    }),
  );

  it.effect.each([
    ["a user config that is not TOML", { "home/config.toml": "model = = 1\n" }],
    ["a server entry that is not a table", { "home/config.toml": 'mcp_servers.x = "on"\n' }],
    [
      "a user server with both a command and a url",
      { "home/config.toml": '[mcp_servers.x]\ncommand = "x"\nurl = "https://x.example.invalid"\n' },
    ],
  ] as const)("keeps today's arguments with %s", ([, files]) =>
    Effect.gen(function* () {
      const run = yield* runWithCodexConfig({ files });

      expect(run.configValues.filter((value) => value.startsWith("mcp_servers="))).toEqual([]);
      expect(run.configValues).not.toContain("notify=[]");
    }),
  );
});
