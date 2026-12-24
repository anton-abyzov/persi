// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  type CodexSettings,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  type ServerProviderModel,
  TextGenerationError,
} from "@specweave-studio/contracts";
import { resolveSpawnCommand } from "@specweave-studio/shared/shell";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../pathExpansion.ts";
import {
  CODEX_TEXT_GENERATION_FEATURES_OFF,
  codexExecLaunchArgs,
  resolveCodexLaunchArgs,
} from "../provider/codexLaunchArgs.ts";
import { withHeadlessBrowserEnvironment } from "../provider/RuntimeInstructions.ts";
import * as TextGenerationOperations from "./TextGenerationOperations.ts";
import { normalizeCliError, toJsonSchemaObject } from "./TextGenerationUtils.ts";
import {
  codexModelFamily,
  getModelSelectionStringOptionValue,
} from "@specweave-studio/shared/model";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";

const CODEX_TIMEOUT_MS = 180_000;
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const IGNORE_USER_CONFIG_FLAG = "--ignore-user-config";

/** The provider check's cached reading of the Codex route (`usageLimits`). */
export interface CodexNativeRouteVerdict {
  readonly nativeRouteVerified?: boolean | undefined;
  readonly nativeRouteObservedAt?: string | undefined;
}

/**
 * Keys in the user's `config.toml` that the flag would drop to looser
 * defaults (a restriction, a profile) or that move the project root the
 * project-config check below relies on. Any of them keeps today's arguments.
 */
const HELD_USER_CONFIG_KEY =
  /(?:^|[\s[.])(?:project_root_markers|shell_environment_policy|web_search|tools|profile)\s*[=.\]]/m;

/**
 * When `<CODEX_HOME>/config.toml` last changed: undefined when it is missing.
 * `mv`, `cp -p` and `ln -s` can install a file whose mtime predates the
 * verdict, so the ctime and the link's own times count too.
 */
const userConfigChangedAt = async (configPath: string): Promise<number | undefined> => {
  const changedAt = (info: NodeFS.Stats) => Math.max(info.mtimeMs, info.ctimeMs);
  let link: NodeFS.Stats;
  try {
    link = await NodeFSP.lstat(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
  if (!link.isSymbolicLink()) return changedAt(link);
  return Math.max(changedAt(link), changedAt(await NodeFSP.stat(configPath)));
};

/**
 * Whether `codex exec` may skip the user's `config.toml`, so its MCP servers
 * and `notify` command do not start for a draft. Any doubt keeps today's
 * arguments: the cached verdict must say the route is native OpenAI and be
 * newer than `<CODEX_HOME>/config.toml`, that file may set none of
 * {@link HELD_USER_CONFIG_KEY}, and no project `.codex/config.toml` may apply
 * to `cwd`, because the verdict was read without one and the flag would drop
 * a project's provider settings.
 */
const mayIgnoreUserConfig = Effect.fn("mayIgnoreUserConfig")(function* (input: {
  readonly verdict: CodexNativeRouteVerdict | undefined;
  readonly codexHome: string;
  readonly cwd: string;
}) {
  if (input.verdict?.nativeRouteVerified !== true) return false;
  const observedAt = Date.parse(input.verdict.nativeRouteObservedAt ?? "");
  if (!Number.isFinite(observedAt)) return false;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
  const configPath = path.join(input.codexHome, "config.toml");
  const userConfig = yield* Effect.tryPromise({
    try: () => userConfigChangedAt(configPath),
    catch: () => Number.NaN,
  }).pipe(Effect.orElseSucceed(() => Number.NaN));
  if (userConfig !== undefined) {
    if (!(observedAt >= userConfig)) return false;
    const text = yield* fileSystem.readFileString(configPath).pipe(Effect.option);
    if (Option.isNone(text) || HELD_USER_CONFIG_KEY.test(text.value)) return false;
  }
  // Codex reads project layers from the git root down to cwd, or cwd alone
  // outside a repository. A `.git` probe that cannot answer could hide the
  // real root, so it keeps today's arguments.
  const start = path.resolve(input.cwd);
  let folders = [start];
  for (let folder = start; ;) {
    const gitRoot = yield* fileSystem.exists(path.join(folder, ".git")).pipe(Effect.option);
    if (Option.isNone(gitRoot)) return false;
    if (gitRoot.value) break;
    const parent = path.dirname(folder);
    if (parent === folder) {
      folders = [start];
      break;
    }
    folder = parent;
    folders.push(folder);
  }
  const codexHome = path.resolve(input.codexHome);
  for (const folder of folders) {
    const projectLayer = path.join(folder, ".codex");
    if (projectLayer === codexHome) continue;
    if (yield* exists(path.join(projectLayer, "config.toml"))) return false;
  }
  return true;
});

/**
 * Build a Codex text-generation closure bound to a specific `CodexSettings`
 * payload. See `makeCodexAdapter` for the overall per-instance rationale.
 */
export const makeCodexTextGeneration = Effect.fn("makeCodexTextGeneration")(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getModels: Effect.Effect<ReadonlyArray<ServerProviderModel>> = Effect.succeed([]),
  resolveRuntime?: Effect.Effect<
    import("../provider/CodexManagedRuntime.ts").CodexEffectiveRuntime,
    import("@specweave-studio/contracts").ProviderSetupError,
    Scope.Scope
  >,
  nativeRoute?: Effect.Effect<CodexNativeRouteVerdict | undefined>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig.ServerConfig);
  const resolvedEnvironment = environment ?? process.env;

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("codex", operation, cause, "Failed to collect process output"),
      ),
    );

  const removeTempFileDir = (filePath: string): Effect.Effect<void, never> =>
    fileSystem
      .remove(path.dirname(filePath), { recursive: true })
      .pipe(Effect.catch(() => Effect.void));

  // Deliberately unscoped: text generation runs from background fibers whose
  // ambient scope may already be closed (a closed scope reaps the temp
  // directory the moment it is created). Each allocation removes its own
  // directory on failure; success-path cleanup is explicit in runCodexJson.
  const writeTempFile = (
    operation: string,
    prefix: string,
    content: string,
  ): Effect.Effect<string, TextGenerationError> =>
    fileSystem
      .makeTempFile({
        prefix: `studio-${prefix}-${process.pid}-`,
      })
      .pipe(
        Effect.tap((filePath) =>
          fileSystem
            .writeFileString(filePath, content)
            .pipe(Effect.onError(() => removeTempFileDir(filePath))),
        ),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Failed to write temp file`,
              cause,
            }),
        ),
      );

  const encodeJsonForOperation = (
    operation: TextGenerationOperations.Operation,
    value: unknown,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );

  const materializeImageAttachments = Effect.fn("materializeImageAttachments")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    const imagePaths: string[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "image") {
        continue;
      }

      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
        continue;
      }
      const fileInfo = yield* fileSystem.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!fileInfo || fileInfo.type !== "File") {
        continue;
      }
      imagePaths.push(resolvedPath);
    }
    return imagePaths;
  });

  const runCodexJson = Effect.fn("runCodexJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    attachments,
  }: TextGenerationOperations.Request<S>): Effect.fn.Return<
    S["Type"],
    TextGenerationError,
    S["DecodingServices"]
  > {
    const imagePaths = yield* materializeImageAttachments(attachments);
    const schemaJson = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
    );
    const schemaPath = yield* writeTempFile(operation, "codex-schema", schemaJson);
    const outputPath = yield* writeTempFile(operation, "codex-output", "").pipe(
      Effect.onError(() => removeTempFileDir(schemaPath)),
    );

    const runCodexCommand = Effect.fn("runCodexJson.runCodexCommand")(function* () {
      const resolved = resolveRuntime
        ? yield* resolveRuntime.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail }),
            ),
          )
        : undefined;
      const effectiveConfig = resolved?.config ?? codexConfig;
      const effectiveEnvironment = resolved?.environment ?? resolvedEnvironment;
      const models = yield* getModels;
      const requestedModel = modelSelection.model;
      const model =
        models.find((candidate) => candidate.slug === requestedModel)?.slug ??
        models.find(
          (candidate) => !candidate.isCustom && codexModelFamily(candidate.slug) === requestedModel,
        )?.slug ??
        requestedModel;
      const launchArgs = resolveCodexLaunchArgs(effectiveConfig.launchArgs, effectiveEnvironment);
      const reasoningEffort =
        getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
        DEFAULT_TEXT_GENERATION_REASONING_EFFORT;
      const serviceTier = resolved ? undefined : getCodexServiceTierOptionValue(modelSelection);
      const codexHome = effectiveConfig.homePath
        ? expandHomePath(effectiveConfig.homePath)
        : undefined;
      // The managed runtime sets its own provider and home; it runs as before.
      const ignoreUserConfig =
        resolved === undefined && nativeRoute !== undefined
          ? yield* nativeRoute.pipe(
              Effect.flatMap((verdict) =>
                mayIgnoreUserConfig({
                  verdict,
                  codexHome:
                    codexHome ||
                    expandHomePath(effectiveEnvironment.CODEX_HOME || "") ||
                    path.join(NodeOS.homedir(), ".codex"),
                  cwd,
                }),
              ),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.catchCause(() => Effect.succeed(false)),
            )
          : false;
      const runOnce = Effect.fn("runCodexJson.runOnce")(function* (withoutUserConfig: boolean) {
        const spawnCommand = yield* resolveSpawnCommand(
          effectiveConfig.binaryPath || "codex",
          [
            "exec",
            ...codexExecLaunchArgs(launchArgs),
            // After the launch args, so a user's override cannot turn them back on.
            ...CODEX_TEXT_GENERATION_FEATURES_OFF,
            ...(withoutUserConfig ? [IGNORE_USER_CONFIG_FLAG] : []),
            "--ephemeral",
            "--skip-git-repo-check",
            "-s",
            "read-only",
            "--model",
            model,
            "--config",
            `model_reasoning_effort="${reasoningEffort}"`,
            ...(serviceTier ? ["--config", `service_tier="${serviceTier}"`] : []),
            "--output-schema",
            schemaPath,
            "--output-last-message",
            outputPath,
            ...imagePaths.flatMap((imagePath) => ["--image", imagePath]),
            "-",
          ],
          { env: effectiveEnvironment },
        );
        const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: withHeadlessBrowserEnvironment({
            ...effectiveEnvironment,
            ...(codexHome ? { CODEX_HOME: codexHome } : {}),
          }),
          cwd,
          shell: spawnCommand.shell,
          stdin: {
            stream: Stream.encodeText(Stream.make(prompt)),
          },
        });

        const child = yield* commandSpawner
          .spawn(command)
          .pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to spawn Codex CLI process"),
            ),
          );

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            readStreamAsString(operation, child.stdout),
            readStreamAsString(operation, child.stderr),
            child.exitCode.pipe(
              Effect.mapError((cause) =>
                normalizeCliError("codex", operation, cause, "Failed to read Codex CLI exit code"),
              ),
            ),
          ],
          { concurrency: "unbounded" },
        );

        return { exitCode, stdout, stderr };
      });

      let run = yield* runOnce(ignoreUserConfig);
      // A keyring sign-in, a stale verdict or an older Codex can reject the
      // flagged run; run once more with today's arguments.
      if (ignoreUserConfig && run.exitCode !== 0) run = yield* runOnce(false);
      if (run.exitCode !== 0) {
        const stderrDetail = run.stderr.trim();
        const stdoutDetail = run.stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${run.exitCode}.`,
        });
      }
    });

    const cleanup = Effect.all([removeTempFileDir(schemaPath), removeTempFileDir(outputPath)], {
      concurrency: "unbounded",
    }).pipe(Effect.asVoid);

    return yield* Effect.gen(function* () {
      yield* runCodexCommand().pipe(
        Effect.scoped,
        Effect.timeoutOption(CODEX_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Codex CLI request timed out." }),
              ),
            onSome: () => Effect.void,
          }),
        ),
      );

      const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));

      return yield* fileSystem.readFileString(outputPath).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to read Codex output file.",
              cause,
            }),
        ),
        Effect.flatMap(decodeOutput),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Codex returned invalid structured output.",
                cause,
              }),
            ),
        }),
      );
    }).pipe(Effect.ensuring(cleanup));
  });

  return TextGenerationOperations.fromRunner("CodexTextGeneration", runCodexJson);
});
