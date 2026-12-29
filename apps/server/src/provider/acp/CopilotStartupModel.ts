// @effect-diagnostics nodeBuiltinImport:off -- Hash the account in an in-memory cache key.
import { createHash } from "node:crypto";
import * as NodePath from "node:path";
import type { AcpRegistrySettings } from "@specweave-studio/contracts";
import { AcpRequestError, AcpSpawnError } from "@specweave-studio/effect-acp/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { collectUint8StreamText } from "../../stream/collectUint8StreamText.ts";
import { environmentTokenOf, readCopilotConfigUser } from "../copilotUsageLimits.ts";
import { copilotHome } from "./CopilotMcpSignInGuard.ts";
import { collectSessionConfigOptionValues } from "./AcpRuntimeModel.ts";
import type { ResolvedAcpRegistryAgent } from "./AcpRegistrySupport.ts";
import type {
  AcpSpawnInput,
  AcpSessionRuntime,
  AcpSessionRuntimeStartResult,
} from "./AcpSessionRuntime.ts";

/** Exact packaged CLI audited: cli-main.js buildBootOptions forwards options.model to ACP. */
export const COPILOT_STARTUP_MODEL_VERSION = "1.0.97";
const isExplicitModel = (model: string | undefined): model is string =>
  model !== undefined && model !== "" && model !== "default" && model !== "auto";
const seededRuntimes = new WeakSet<AcpSessionRuntime["Service"]>();
const negotiatedRuntimes = new WeakSet<AcpSessionRuntime["Service"]>();

/** How long one reading of the CLI's model support is reused. */
export const COPILOT_STARTUP_PROBE_TTL_MS = 15 * 60 * 1_000;
/** Only completed readings are kept: whether the CLI takes the model at launch. */
const startupProbes = new Map<string, { readonly supported: boolean; readonly readAt: number }>();

export interface CopilotStartupProbeReuse {
  readonly fileSystem: FileSystem.FileSystem;
  readonly instanceId: string;
  /** The environment the CLI inherits when its spawn extends the server's. */
  readonly environment: NodeJS.ProcessEnv;
}

/**
 * Names the binary and the account a reading belongs to. Undefined when either
 * cannot be told for certain; the CLI is then asked again.
 */
const copilotStartupProbeKey = Effect.fn("copilotStartupProbeKey")(
  function* (
    reuse: CopilotStartupProbeReuse,
    resolved: ResolvedAcpRegistryAgent,
    args: ReadonlyArray<string>,
  ) {
    const { spawn } = resolved;
    if (!NodePath.isAbsolute(spawn.command)) return undefined;
    // The managed command is a link npm keeps in place, so read what it points to.
    const binary = yield* reuse.fileSystem.realPath(spawn.command);
    const info = yield* reuse.fileSystem.stat(binary);
    const modifiedAt = Option.getOrUndefined(info.mtime)?.getTime();
    if (modifiedAt === undefined) return undefined;
    const environment: NodeJS.ProcessEnv = {
      ...(spawn.extendEnv === false ? {} : reuse.environment),
      ...spawn.env,
    };
    const home = copilotHome(environment, spawn.cwd ?? process.cwd());
    const usageInput = {
      instanceEnvironment: {},
      processEnvironment: { ...environment, COPILOT_HOME: home },
    };
    const configUser = yield* readCopilotConfigUser(usageInput);
    // Hashed, so an account token never sits in the cache.
    const parts: ReadonlyArray<unknown> = [
      spawn.command,
      binary,
      String(info.size),
      modifiedAt,
      // On Windows the command is a script that stays the same across versions.
      resolved.agent?.distribution.npx?.package,
      args.length,
      ...args,
      reuse.instanceId,
      home,
      configUser?.login,
      configUser?.host,
      environmentTokenOf(usageInput),
    ];
    const hash = createHash("sha256");
    // Each part carries its type and length, so two part lists never hash alike.
    for (const part of parts) {
      const text = String(part);
      hash.update(`${typeof part}:${text.length}:${text}`);
    }
    return hash.digest("hex");
  },
  (effect, reuse) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, reuse.fileSystem),
      Effect.provide(Path.layer),
      Effect.orElseSucceed(() => undefined),
    ),
);

/** Readings kept at once; the oldest one goes first. */
const COPILOT_STARTUP_PROBE_LIMIT = 64;

const readStartupProbe = (key: string, now: number) => {
  const probe = startupProbes.get(key);
  if (probe === undefined) return undefined;
  const age = now - probe.readAt;
  if (age >= 0 && age < COPILOT_STARTUP_PROBE_TTL_MS) return probe;
  startupProbes.delete(key);
  return undefined;
};

const rememberStartupProbe = (key: string, supported: boolean, now: number) => {
  for (const known of [...startupProbes.keys()]) readStartupProbe(known, now);
  startupProbes.delete(key);
  startupProbes.set(key, { supported, readAt: now });
  for (const oldest of startupProbes.keys()) {
    if (startupProbes.size <= COPILOT_STARTUP_PROBE_LIMIT) break;
    startupProbes.delete(oldest);
  }
};

/** The first line is a version and nothing else, so a warning is never kept as an answer. */
const isCopilotVersionLine = (output: string) =>
  /^(?:GitHub Copilot CLI\s+)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.?$/u.test(
    output.trim().split(/\r?\n/u)[0] ?? "",
  );

/** Explicit user default selection, never an error fallback. */
export const resetCopilotStartupModel = Effect.fn("resetCopilotStartupModel")(function* (
  runtime: AcpSessionRuntime["Service"],
) {
  if (!seededRuntimes.has(runtime)) return false;
  if (negotiatedRuntimes.has(runtime)) {
    yield* selectAdvertisedCopilotModel(runtime, "auto");
  } else {
    yield* runtime.setSessionModel("auto");
  }
  return true;
});

export function isCopilotStartupModelCandidate(
  settings: AcpRegistrySettings,
  resolved: ResolvedAcpRegistryAgent,
  model: string | undefined,
): model is string {
  return (
    settings.source !== "local" &&
    settings.commandPath.trim() === "" &&
    settings.agentId === "github-copilot-cli" &&
    resolved.agent?.id === "github-copilot-cli" &&
    resolved.distribution === "npx" &&
    resolved.agent.distribution.npx?.package.startsWith("@github/copilot@") === true &&
    isExplicitModel(model)
  );
}

export function isAuditedCopilotVersion(output: string): boolean {
  return /^(?:GitHub Copilot CLI\s+)?1\.0\.97\.?$/u.test(output.trim().split(/\r?\n/u)[0] ?? "");
}

export function supportsCopilotStartupModel(version: string, help: string): boolean {
  return isAuditedCopilotVersion(version) && /(?:^|\s)--model(?:[=\s]|$)/u.test(help);
}

const modelFailure = (message: string) =>
  new AcpRequestError({ method: "session/new", code: -32602, errorMessage: message });

const selectAdvertisedCopilotModel = Effect.fn("selectAdvertisedCopilotModel")(function* (
  runtime: Pick<AcpSessionRuntime["Service"], "getConfigOptions" | "setConfigOption">,
  requested: string,
) {
  const options = (yield* runtime.getConfigOptions).filter((entry) => entry.category === "model");
  const option = options[0];
  if (
    options.length !== 1 ||
    option === undefined ||
    !collectSessionConfigOptionValues(option).includes(requested)
  ) {
    return yield* modelFailure("Copilot does not advertise the requested native model option.");
  }
  const response = yield* runtime.setConfigOption(option.id, requested);
  const returned = (response.configOptions ?? []).filter((entry) => entry.category === "model");
  const current = (yield* runtime.getConfigOptions).filter((entry) => entry.category === "model");
  if (
    returned.length !== 1 ||
    current.length !== 1 ||
    returned[0]?.currentValue !== requested ||
    current[0]?.currentValue !== requested ||
    returned[0]?.id !== current[0]?.id
  ) {
    return yield* modelFailure(
      `Copilot did not acknowledge the requested model '${requested}' after native selection. No prompt was sent.`,
    );
  }
});

/** Return confirmation only from native setup; never synthesize a model or catalog. */
export function confirmCopilotStartupModel(
  started: AcpSessionRuntimeStartResult,
  requested: string,
): Effect.Effect<boolean, AcpRequestError> {
  return Effect.gen(function* () {
    const agent = started.initializeResult.agentInfo;
    if (agent?.name !== "Copilot" || agent.version !== COPILOT_STARTUP_MODEL_VERSION) {
      return yield* modelFailure(
        "Copilot changed after model capability verification. Refresh the provider before retrying.",
      );
    }
    const setup = started.sessionSetupResult;
    const observed = [
      ...(setup.models == null ? [] : [setup.models.currentModelId]),
      ...(setup.configOptions ?? [])
        .filter((option) => option.category === "model")
        .map((option) => option.currentValue),
    ];
    if (observed.some((current) => current !== requested)) {
      return yield* modelFailure(
        `Copilot did not start with the requested model '${requested}'. Native model selection was '${observed.join(", ")}'. No fallback was used.`,
      );
    }
    return observed.length > 0;
  });
}

/** Initial Auto is not proof of a selected model. Negotiate only an advertised
 * native option, and require the native setter response plus current state to
 * acknowledge the exact model before the caller can send a prompt. */
export const negotiateCopilotStartupModel = Effect.fn("negotiateCopilotStartupModel")(function* (
  runtime: Pick<AcpSessionRuntime["Service"], "getConfigOptions" | "setConfigOption">,
  started: AcpSessionRuntimeStartResult,
  requested: string,
) {
  const agent = started.initializeResult.agentInfo;
  const setup = started.sessionSetupResult;
  const observed = [
    ...(setup.models == null ? [] : [setup.models.currentModelId]),
    ...(setup.configOptions ?? [])
      .filter((option) => option.category === "model")
      .map((option) => option.currentValue),
  ];
  if (
    agent?.name !== "Copilot" ||
    agent.version !== COPILOT_STARTUP_MODEL_VERSION ||
    observed.length === 0 ||
    observed.some((value) => value !== "auto")
  )
    return yield* confirmCopilotStartupModel(started, requested);

  const modelOptions = (yield* runtime.getConfigOptions).filter(
    (option) => option.category === "model",
  );
  const option = modelOptions[0];
  if (
    modelOptions.length !== 1 ||
    option === undefined ||
    option.currentValue !== "auto" ||
    !collectSessionConfigOptionValues(option).includes(requested)
  )
    return yield* confirmCopilotStartupModel(started, requested);

  yield* selectAdvertisedCopilotModel(runtime, requested);
  return true;
});

/**
 * Consume a confirmed startup selection once. Later setters and activations
 * remain native operations, including rejection and switching back to this model.
 */
export function acknowledgeCopilotStartupModel(
  runtime: AcpSessionRuntime["Service"],
  model: string,
  onStartFailure: () => void = () => {},
): AcpSessionRuntime["Service"] {
  let inspected = false;
  let pending = false;
  const invalidate = Effect.sync(() => {
    pending = false;
  });
  const clearNegotiated = Effect.sync(() => {
    negotiatedRuntimes.delete(wrapped);
  });
  const consume = (requested: string) =>
    Effect.sync(() => {
      const confirmed = pending && requested === model;
      pending = false;
      return confirmed;
    });
  const wrapped: AcpSessionRuntime["Service"] = {
    ...runtime,
    start: () =>
      runtime.start().pipe(
        Effect.tap((started) =>
          Effect.gen(function* () {
            if (inspected) return;
            pending = yield* negotiateCopilotStartupModel(runtime, started, model);
            if (
              pending &&
              (started.sessionSetupResult.models?.currentModelId === "auto" ||
                started.sessionSetupResult.configOptions?.some(
                  (option) => option.category === "model" && option.currentValue === "auto",
                ))
            )
              negotiatedRuntimes.add(wrapped);
            inspected = true;
          }),
        ),
        Effect.tapError(() => Effect.sync(onStartFailure)),
      ),
    setModel: (requested) =>
      consume(requested).pipe(
        Effect.flatMap((confirmed) => (confirmed ? Effect.void : runtime.setModel(requested))),
      ),
    setSessionModel: (requested) =>
      consume(requested).pipe(
        Effect.flatMap((confirmed) =>
          confirmed ? Effect.succeed({}) : runtime.setSessionModel(requested),
        ),
      ),
    setConfigOption: (...args) => invalidate.pipe(Effect.andThen(runtime.setConfigOption(...args))),
    loadSession: (...args) =>
      invalidate.pipe(
        Effect.andThen(runtime.loadSession(...args).pipe(Effect.tap(() => clearNegotiated))),
      ),
    resumeSession: (...args) =>
      invalidate.pipe(
        Effect.andThen(runtime.resumeSession(...args).pipe(Effect.tap(() => clearNegotiated))),
      ),
    forkSession: (...args) =>
      invalidate.pipe(
        Effect.andThen(runtime.forkSession(...args).pipe(Effect.tap(() => clearNegotiated))),
      ),
  };
  seededRuntimes.add(wrapped);
  return wrapped;
}

export const prepareCopilotStartupModel = Effect.fn("prepareCopilotStartupModel")(
  function* (input: {
    readonly settings: AcpRegistrySettings;
    readonly resolved: ResolvedAcpRegistryAgent;
    readonly model: string | undefined;
    readonly resumeSessionId?: string;
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    /** Without it every call asks the CLI again. */
    readonly probeReuse?: CopilotStartupProbeReuse;
  }) {
    const { settings, resolved, model } = input;
    // Existing sessions keep their native model/switching contract. This option
    // seeds new sessions; it is not a way to rewrite a resumed session's model.
    if (
      input.resumeSessionId !== undefined ||
      !isCopilotStartupModelCandidate(settings, resolved, model)
    ) {
      return undefined;
    }
    const spawn = resolved.spawn;
    const fail = (detail: string) =>
      new AcpSpawnError({ command: spawn.command, cause: new Error(detail) });
    if (spawn.args.some((arg) => arg === "--" || arg === "--model" || arg.startsWith("--model="))) {
      return yield* fail(
        "Copilot launch arguments already override model parsing. Remove the override before selecting a Persi model.",
      );
    }
    const args = spawn.args.filter((arg) => arg !== "--acp" && arg !== "--stdio");
    if (!args.includes("--no-auto-update")) args.unshift("--no-auto-update");
    const probe = (flag: "--version" | "--help") =>
      Effect.gen(function* () {
        const child = yield* input.spawner.spawn(
          ChildProcess.make(spawn.command, [...args, flag], {
            cwd: spawn.cwd,
            env: spawn.env,
            extendEnv: spawn.extendEnv ?? true,
            shell: false,
            stdin: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        yield* Effect.addFinalizer(() =>
          child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
        );
        const [stdout, stderr, exit] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 32_768 }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: 32_768 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (Number(exit) !== 0 || stdout.truncated || stderr.truncated) {
          return yield* fail(
            "Copilot model capability verification failed. No ACP session was started.",
          );
        }
        return stdout.text + stderr.text;
      }).pipe(
        Effect.scoped,
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => new AcpSpawnError({ command: spawn.command, cause })),
      );
    // Read before the probes, so a binary replaced meanwhile is asked again.
    const key =
      input.probeReuse === undefined
        ? undefined
        : yield* copilotStartupProbeKey(input.probeReuse, resolved, args);
    const known =
      key === undefined ? undefined : readStartupProbe(key, yield* Clock.currentTimeMillis);
    let supported = known?.supported;
    if (supported === undefined) {
      const version = yield* probe("--version");
      supported = isAuditedCopilotVersion(version);
      if (supported && !supportsCopilotStartupModel(version, yield* probe("--help"))) {
        return yield* fail(
          "This Copilot executable does not advertise --model. No ACP session was started.",
        );
      }
      // Output without a version is not an answer, so it is not kept.
      if (key !== undefined && isCopilotVersionLine(version))
        rememberStartupProbe(key, supported, yield* Clock.currentTimeMillis);
    }
    // Unverified versions retain their existing native selection path.
    if (!supported) return undefined;
    return {
      spawn: {
        ...spawn,
        shell: false,
        args: [...args, `--model=${model}`, "--acp", "--stdio"],
      } satisfies AcpSpawnInput,
      acknowledge: (runtime: AcpSessionRuntime["Service"]) =>
        acknowledgeCopilotStartupModel(runtime, model, () => {
          // The CLI may have changed behind the same file, so ask it again.
          if (key !== undefined) startupProbes.delete(key);
        }),
    };
  },
);
