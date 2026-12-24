// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off -- the config freshness tests set and read real file times (lstat, lutimes) on a scratch Codex home.
import * as NodeFS from "node:fs";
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
import { expect } from "vite-plus/test";

import {
  CodexSettings,
  ProviderInstanceId,
  TextGenerationError,
} from "@specweave-studio/contracts";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { type CodexNativeRouteVerdict, makeCodexTextGeneration } from "./CodexTextGeneration.ts";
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
  /** Where the stub appends one JSON line of argv per run. */
  runsLogPath?: string;
  /** The stub exits 11 when this arg is present. */
  failWhenArg?: string;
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
    runsLogPath: input.runsLogPath ?? null,
    failWhenArg: input.failWhenArg ?? null,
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
        'const originalArgs = ` ${args.join(" ")} `;',
        'if (check.runsLogPath !== null) NodeFS.appendFileSync(check.runsLogPath, JSON.stringify(args) + "\\n");',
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
        "if (check.failWhenArg !== null && originalArgs.includes(` ${check.failWhenArg} `)) {",
        '  fail("rejected arg: " + check.failWhenArg, 11);',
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
    nativeRoute?: Effect.Effect<CodexNativeRouteVerdict | undefined>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({
      binaryPath: codexPath,
      launchArgs: input.launchArgs,
      ...(input.homePath === undefined ? {} : { homePath: input.homePath }),
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment === undefined ? undefined : { ...process.env, ...input.environment },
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
            environment: input.environment ?? process.env,
            revision: "test",
          })
        : undefined,
      input.nativeRoute,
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

const IGNORE_USER_CONFIG = "--ignore-user-config";
const CONFIG_WRITTEN_AT = new Date("2026-12-01T10:00:00.000Z");
// A reading taken after the test writes its files, so mtime and ctime both
// predate it.
const verdict = (
  nativeRouteVerified: boolean | undefined,
  observedAt: Date | null = new Date(Date.now() + 60_000),
): Effect.Effect<CodexNativeRouteVerdict | undefined> =>
  Effect.succeed({
    ...(nativeRouteVerified === undefined ? {} : { nativeRouteVerified }),
    ...(observedAt === null ? {} : { nativeRouteObservedAt: observedAt.toISOString() }),
  });

/**
 * Runs one title draft in a Codex home and a git working folder of its own,
 * and returns the argv of every `codex exec` run it started.
 */
function runNativeRouteDraft(input: {
  nativeRoute?: Effect.Effect<CodexNativeRouteVerdict | undefined>;
  userConfig?: boolean;
  /** Text of the user's config.toml (default: a notify command). */
  userConfigText?: string;
  projectConfig?: "cwd" | "parent";
  /** Makes the `.git` probe in cwd fail (a symlink loop) instead of answering. */
  gitProbeFails?: boolean;
  managedRuntime?: boolean;
  launchArgs?: string;
  failWhenArg?: string;
  /** Runs after the folders exist and before the draft. */
  prepare?: (paths: { readonly root: string; readonly codexHome: string }) => Effect.Effect<void>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-text-route-" });
    const codexHome = path.join(root, "codex-home");
    const repo = path.join(root, "repo");
    const cwd = input.projectConfig === "parent" ? path.join(repo, "packages", "app") : repo;
    yield* fs.makeDirectory(codexHome, { recursive: true });
    yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
    yield* fs.makeDirectory(cwd, { recursive: true });
    if (input.userConfig !== false) {
      const configPath = path.join(codexHome, "config.toml");
      yield* fs.writeFileString(configPath, input.userConfigText ?? 'notify = ["say", "done"]\n');
      yield* fs.utimes(configPath, CONFIG_WRITTEN_AT, CONFIG_WRITTEN_AT);
    }
    if (input.projectConfig !== undefined) {
      yield* fs.makeDirectory(path.join(repo, ".codex"), { recursive: true });
      yield* fs.writeFileString(
        path.join(repo, ".codex", "config.toml"),
        '[model_providers.openai]\nbase_url = "https://proxy.example.invalid/v1"\n',
      );
    }
    if (input.gitProbeFails === true) yield* fs.symlink(".git", path.join(cwd, ".git"));
    if (input.prepare !== undefined) yield* input.prepare({ root, codexHome });
    const runsLogPath = path.join(root, "runs.jsonl");
    const result = yield* withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Route title" }),
        homePath: codexHome,
        runsLogPath,
        ...(input.nativeRoute === undefined ? {} : { nativeRoute: input.nativeRoute }),
        ...(input.managedRuntime === undefined ? {} : { managedRuntime: input.managedRuntime }),
        ...(input.launchArgs === undefined ? {} : { launchArgs: input.launchArgs }),
        ...(input.failWhenArg === undefined ? {} : { failWhenArg: input.failWhenArg }),
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd,
          message: "Describe this change",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ).pipe(Effect.result);
    const runs: Array<Array<string>> = (yield* fs.readFileString(runsLogPath))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    return {
      title: Result.isSuccess(result) ? result.success.title : undefined,
      failed: Result.isFailure(result),
      runs,
    };
  });
}

it.layer(layerCodexTextGenerationTest)(
  "CodexTextGeneration user config on the native route",
  (it) => {
    it.effect(
      "skips the user's config.toml when the native route was verified after it changed",
      () =>
        Effect.gen(function* () {
          const { title, runs } = yield* runNativeRouteDraft({
            nativeRoute: verdict(true),
            launchArgs: "-c mcp_servers.app.command=app-mcp",
          });
          expect(title).toBe("Route title");
          expect(runs).toHaveLength(1);
          expect(runs[0]).toContain(IGNORE_USER_CONFIG);
          // Launch-arg -c values still reach Codex next to the flag.
          expect(runs[0]).toContain("mcp_servers.app.command=app-mcp");
        }),
    );

    it.effect("skips the user's config when there is no config.toml and the route is native", () =>
      Effect.gen(function* () {
        const { runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true),
          userConfig: false,
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect("retries once without the flag when the flagged run exits non-zero", () =>
      Effect.gen(function* () {
        const { title, runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true),
          failWhenArg: IGNORE_USER_CONFIG,
        });
        expect(title).toBe("Route title");
        expect(runs).toHaveLength(2);
        expect(runs[0]).toContain(IGNORE_USER_CONFIG);
        expect(runs[1]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect.each([
      ["no verdict reader", undefined],
      ["a custom provider", verdict(false)],
      ["an unknown verdict", verdict(undefined)],
      ["managed auth (no usage limits)", Effect.succeed(undefined)],
      ["a verdict without a time", verdict(true, null)],
      [
        "a verdict older than config.toml",
        verdict(true, new Date(CONFIG_WRITTEN_AT.getTime() - 1)),
      ],
      ["a verdict read that fails", Effect.die(new Error("snapshot unavailable"))],
    ] as const)("keeps today's arguments with %s", ([_label, nativeRoute]) =>
      Effect.gen(function* () {
        const { title, runs } = yield* runNativeRouteDraft(
          nativeRoute === undefined ? {} : { nativeRoute },
        );
        expect(title).toBe("Route title");
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect.each(["cwd", "parent"] as const)(
      "keeps today's arguments when the project has .codex/config.toml (%s)",
      (projectConfig) =>
        Effect.gen(function* () {
          const { runs } = yield* runNativeRouteDraft({
            nativeRoute: verdict(true),
            projectConfig,
          });
          expect(runs).toHaveLength(1);
          expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
        }),
    );

    it.effect("keeps the managed runtime's arguments on a native verdict", () =>
      Effect.gen(function* () {
        const { runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true),
          managedRuntime: true,
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect("does not retry a run without the flag", () =>
      Effect.gen(function* () {
        const { failed, runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(false),
          failWhenArg: "--ephemeral",
        });
        expect(failed).toBe(true);
        expect(runs).toHaveLength(1);
      }),
    );

    it.effect("keeps today's arguments when config.toml was moved in with an older mtime", () =>
      Effect.gen(function* () {
        // `mv` and `cp -p` keep the old mtime; the ctime still moves.
        const { runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true, new Date(CONFIG_WRITTEN_AT.getTime() + 60_000)),
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect("keeps today's arguments when config.toml became a link after the reading", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let observedAt = "";
        const { runs } = yield* runNativeRouteDraft({
          userConfig: false,
          nativeRoute: Effect.sync(() => ({
            nativeRouteVerified: true,
            nativeRouteObservedAt: observedAt,
          })),
          prepare: ({ root, codexHome }) =>
            Effect.gen(function* () {
              const target = path.join(root, "azure.toml");
              yield* fs.writeFileString(target, 'model_provider = "azure"\n');
              yield* fs.utimes(target, CONFIG_WRITTEN_AT, CONFIG_WRITTEN_AT);
              // The reading comes after every time the target carries; the link is newer than the reading.
              const written = yield* Effect.promise(() => NodeFS.promises.lstat(target));
              const readAt = Math.ceil(Math.max(written.mtimeMs, written.ctimeMs)) + 1;
              observedAt = new Date(readAt).toISOString();
              const link = path.join(codexHome, "config.toml");
              yield* fs.symlink(target, link);
              const later = new Date(readAt + 60_000);
              yield* Effect.promise(() => NodeFS.promises.lutimes(link, later, later));
            }).pipe(Effect.orDie),
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect("keeps today's arguments when the .git probe fails below a project config", () =>
      Effect.gen(function* () {
        const { runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true),
          projectConfig: "parent",
          gitProbeFails: true,
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect.each([
      'project_root_markers = [".hg"]\n',
      'shell_environment_policy.inherit = "none"\n',
      '[shell_environment_policy]\ninherit = "none"\n',
      'web_search = "disabled"\n',
      "[tools]\nview_image = false\n",
      'profile = "work"\n',
    ])("keeps today's arguments when config.toml sets %j", (userConfigText) =>
      Effect.gen(function* () {
        const { runs } = yield* runNativeRouteDraft({ nativeRoute: verdict(true), userConfigText });
        expect(runs).toHaveLength(1);
        expect(runs[0]).not.toContain(IGNORE_USER_CONFIG);
      }),
    );

    it.effect("skips a config.toml whose only mention of a held key is a value", () =>
      Effect.gen(function* () {
        const { runs } = yield* runNativeRouteDraft({
          nativeRoute: verdict(true),
          userConfigText: 'notify = ["say", "tools", "web_search"]\n',
        });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toContain(IGNORE_USER_CONFIG);
      }),
    );
  },
);
