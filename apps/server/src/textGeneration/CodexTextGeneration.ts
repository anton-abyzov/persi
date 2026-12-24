import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse as parseToml, type TomlTable } from "smol-toml";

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

const isTomlTable = (value: unknown): value is TomlTable =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

/** A TOML basic string: quotes, backslashes and control characters escaped. */
const tomlString = (value: string) => {
  let quoted = '"';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    quoted +=
      char === '"' || char === "\\"
        ? `\\${char}`
        : code < 0x20 || code === 0x7f
          ? `\\u${code.toString(16).padStart(4, "0")}`
          : char;
  }
  return `${quoted}"`;
};

const parseTomlLayer = (text: string): TomlTable | undefined => {
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
};

/**
 * `--config` overrides that keep MCP servers and the `notify` command from
 * starting for one `codex exec` run, while every other key of the user's and
 * the project's config still applies (provider, login and workspace locks,
 * privacy and permission settings).
 *
 * Codex has no switch that turns configured MCP servers off, so every server a
 * config layer names gets `enabled = false` next to its own `command` or `url`.
 * An `enabled`-only entry for a server whose layer Codex did not load (an
 * untrusted project) fails with "invalid transport"; the mirrored one is valid
 * either way. The table goes in one value because Codex splits `-c` keys on
 * every dot, which also drops servers the launch args define.
 *
 * Layers read: the system config, `<CODEX_HOME>/config.toml` (a relative
 * CODEX_HOME resolves against the run's cwd, as in Codex) and each
 * `.codex/config.toml` from the project root down to cwd, walked from the
 * given and the real cwd. A file that cannot be read or parsed gives no
 * overrides: today's arguments.
 */
const codexMcpAndNotifyOff = Effect.fn("codexMcpAndNotifyOff")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readLayer = Effect.fn("codexMcpAndNotifyOff.readLayer")(function* (file: string) {
    if (!(yield* fileSystem.exists(file))) return {};
    return parseTomlLayer(yield* fileSystem.readFileString(file));
  });
  const todayArgs: ReadonlyArray<string> = [];
  const codexHome = input.environment.CODEX_HOME
    ? path.resolve(input.cwd, input.environment.CODEX_HOME)
    : path.join(input.environment.HOME || expandHomePath("~"), ".codex");
  const layers: Array<TomlTable | undefined> = [
    yield* readLayer(
      process.platform === "win32"
        ? path.join(
            input.environment.ProgramData || "C:\\ProgramData",
            "OpenAI",
            "Codex",
            "config.toml",
          )
        : "/etc/codex/config.toml",
    ),
    yield* readLayer(path.join(codexHome, "config.toml")),
  ];
  let markers: ReadonlyArray<string> = [".git"];
  for (const layer of layers) {
    if (layer === undefined) return todayArgs;
    const value = layer.project_root_markers;
    if (value === undefined) continue;
    if (!Array.isArray(value) || !value.every((marker) => typeof marker === "string")) {
      return todayArgs;
    }
    markers = value;
  }
  // Project layers run from the nearest folder with a root marker down to
  // cwd, or cwd alone when no folder has one.
  const projectFolders = new Set<string>();
  const givenCwd = path.resolve(input.cwd);
  for (const start of new Set([givenCwd, yield* fileSystem.realPath(givenCwd)])) {
    const folders = [start];
    for (let folder = start; ;) {
      const found = yield* Effect.forEach(markers, (marker) =>
        fileSystem.exists(path.join(folder, marker)),
      );
      const parent = path.dirname(folder);
      if (found.includes(true) || parent === folder) {
        for (const projectFolder of found.includes(true) ? folders : [start]) {
          projectFolders.add(projectFolder);
        }
        break;
      }
      folder = parent;
      folders.push(folder);
    }
  }
  for (const folder of projectFolders) {
    layers.push(yield* readLayer(path.join(folder, ".codex", "config.toml")));
  }
  const transports = new Map<string, string>();
  for (const layer of layers) {
    if (layer === undefined) return todayArgs;
    const servers = layer.mcp_servers;
    if (servers === undefined) continue;
    if (!isTomlTable(servers)) return todayArgs;
    for (const [name, server] of Object.entries(servers)) {
      if (!isTomlTable(server)) return todayArgs;
      for (const key of ["command", "url"] as const) {
        const value = server[key];
        if (value === undefined) continue;
        const known = transports.get(name);
        // Both keys would fail in Codex too, unless one layer is not loaded.
        if (typeof value !== "string" || (known && !known.startsWith(`${key}=`))) {
          return todayArgs;
        }
        transports.set(name, `${key}=${tomlString(value)}`);
      }
    }
  }
  const servers = [...transports]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, transport]) => `${tomlString(name)}={${transport},enabled=false}`);
  return ["--config", `mcp_servers={${servers.join(",")}}`, "--config", "notify=[]"];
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
      const childEnvironment = withHeadlessBrowserEnvironment({
        ...effectiveEnvironment,
        ...(effectiveConfig.homePath
          ? { CODEX_HOME: expandHomePath(effectiveConfig.homePath) }
          : {}),
      });
      const mcpAndNotifyOff = yield* codexMcpAndNotifyOff({
        environment: childEnvironment,
        cwd,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catchCause(() => Effect.succeed([])),
      );
      const spawnCommand = yield* resolveSpawnCommand(
        effectiveConfig.binaryPath || "codex",
        [
          "exec",
          ...codexExecLaunchArgs(launchArgs),
          // After the launch args, so a user's override cannot turn them back on.
          ...CODEX_TEXT_GENERATION_FEATURES_OFF,
          ...mcpAndNotifyOff,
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
        env: childEnvironment,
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

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${exitCode}.`,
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
