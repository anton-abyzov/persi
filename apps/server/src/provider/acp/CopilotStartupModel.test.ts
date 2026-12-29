import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AcpRegistrySettings } from "@specweave-studio/contracts";
import { AcpRequestError } from "@specweave-studio/effect-acp/errors";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import {
  acknowledgeCopilotStartupModel,
  negotiateCopilotStartupModel,
  confirmCopilotStartupModel,
  COPILOT_STARTUP_PROBE_TTL_MS,
  isCopilotStartupModelCandidate,
  prepareCopilotStartupModel,
  resetCopilotStartupModel,
  supportsCopilotStartupModel,
} from "./CopilotStartupModel.ts";
import type { ResolvedAcpRegistryAgent } from "./AcpRegistrySupport.ts";
import type { AcpSessionRuntime, AcpSessionRuntimeStartResult } from "./AcpSessionRuntime.ts";

const selected = "claude-opus-5.5";
const settings = Schema.decodeSync(AcpRegistrySettings)({ agentId: "github-copilot-cli" });
const resolved: ResolvedAcpRegistryAgent = {
  agent: {
    id: "github-copilot-cli",
    name: "GitHub Copilot",
    version: "1.0.97",
    description: "Fixture",
    distribution: { npx: { package: "@github/copilot@1.0.97", args: ["--acp", "--stdio"] } },
  },
  distribution: "npx",
  spawn: { command: "/fixture/copilot", args: ["--acp", "--stdio"] },
};
const started = (current: string | undefined = selected): AcpSessionRuntimeStartResult => ({
  sessionId: "native-session",
  modelConfigId: undefined,
  initializeResult: { protocolVersion: 1, agentInfo: { name: "Copilot", version: "1.0.97" } },
  sessionSetupResult: {
    sessionId: "native-session",
    ...(current === undefined
      ? {}
      : {
          models: { currentModelId: current, availableModels: [{ modelId: "auto", name: "Auto" }] },
        }),
  },
});

function nativeRuntime(initial = started()) {
  const calls: string[] = [];
  const change = (kind: string, model: string) =>
    Effect.gen(function* () {
      calls.push(`${kind}:${model}`);
      if (model === "denied")
        return yield* new AcpRequestError({ code: -32602, errorMessage: "Native denied model" });
      return {};
    });
  const runtime = {
    start: () => Effect.succeed(initial),
    getConfigOptions: Effect.succeed([]),
    setModel: (model: string) => change("config", model).pipe(Effect.asVoid),
    setSessionModel: (model: string) => change("legacy", model),
    setConfigOption: (id: string, value: string) => change(id, value).pipe(Effect.asVoid),
    loadSession: () =>
      Effect.sync(() => {
        calls.push("load");
        return initial;
      }),
    resumeSession: () =>
      Effect.sync(() => {
        calls.push("resume");
        return initial;
      }),
    forkSession: () =>
      Effect.sync(() => {
        calls.push("fork");
        return initial;
      }),
  } as unknown as AcpSessionRuntime["Service"];
  return { runtime, calls };
}

describe("Copilot startup model", () => {
  it("requires the official registry identity and an explicit model", () => {
    expect(isCopilotStartupModelCandidate(settings, resolved, selected)).toBe(true);
    for (const model of [undefined, "", "default", "auto"])
      expect(isCopilotStartupModelCandidate(settings, resolved, model)).toBe(false);
    expect(
      isCopilotStartupModelCandidate({ ...settings, source: "local" }, resolved, selected),
    ).toBe(false);
    expect(
      isCopilotStartupModelCandidate(
        { ...settings, commandPath: "/custom/copilot" },
        resolved,
        selected,
      ),
    ).toBe(false);
    expect(
      isCopilotStartupModelCandidate({ ...settings, agentId: "lookalike" }, resolved, selected),
    ).toBe(false);
    expect(
      isCopilotStartupModelCandidate(
        settings,
        { distribution: resolved.distribution, spawn: resolved.spawn },
        selected,
      ),
    ).toBe(false);
    expect(
      isCopilotStartupModelCandidate(settings, { ...resolved, distribution: "local" }, selected),
    ).toBe(false);
    expect(
      isCopilotStartupModelCandidate(
        settings,
        {
          ...resolved,
          agent: { ...resolved.agent!, distribution: { npx: { package: "other-copilot@1.0.97" } } },
        },
        selected,
      ),
    ).toBe(false);
  });

  it("accepts only actual audited version and exact help flag", () => {
    expect(
      supportsCopilotStartupModel(
        "GitHub Copilot CLI 1.0.97.\nCommit: fixture",
        "  --model <model> Select model",
      ),
    ).toBe(true);
    expect(supportsCopilotStartupModel("1.0.97", "--model=MODEL")).toBe(true);
    for (const version of ["1.0.95", "1.0.98", "2.0.0", "1.0.970", "1.0.97-beta", "unknown"]) {
      expect(supportsCopilotStartupModel(version, "--model <model>")).toBe(false);
    }
    expect(supportsCopilotStartupModel("1.0.97", "--model-list")).toBe(false);
  });

  for (const current of ["auto", "other-model", ""]) {
    it.effect(`rejects native current model ${JSON.stringify(current)}`, () =>
      Effect.gen(function* () {
        const result = yield* confirmCopilotStartupModel(started(current), selected).pipe(
          Effect.result,
        );
        expect(result._tag).toBe("Failure");
      }),
    );
  }

  it.effect("accepts only exact returned and live native model acknowledgement", () =>
    Effect.gen(function* () {
      const option = (value: string, id = "model") => ({
        id,
        category: "model" as const,
        name: "Model",
        type: "select" as const,
        currentValue: value,
        options: [
          { value: "auto", name: "Auto" },
          { value: selected, name: "Opus" },
        ],
      });
      for (const shape of [
        "exact",
        "empty",
        "auto",
        "other",
        "ambiguous",
        "stale-live",
        "different-id",
      ] as const) {
        let live = [option("auto")];
        let calls = 0;
        const runtime = {
          getConfigOptions: Effect.sync(() => live),
          setConfigOption: () =>
            Effect.sync(() => {
              calls++;
              live = [option(shape === "stale-live" ? "auto" : selected)];
              return {
                configOptions:
                  shape === "empty"
                    ? []
                    : shape === "ambiguous"
                      ? [option(selected), option("auto", "other")]
                      : [
                          option(
                            shape === "auto" ? "auto" : shape === "other" ? "other" : selected,
                            shape === "different-id" ? "rotated" : "model",
                          ),
                        ],
              };
            }),
        };
        const result = yield* negotiateCopilotStartupModel(runtime, started("auto"), selected).pipe(
          Effect.result,
        );
        expect(result._tag).toBe(shape === "exact" ? "Success" : "Failure");
        expect(calls).toBe(1);
      }
    }),
  );

  it.effect("does not negotiate absent, ambiguous, unadvertised or changed native identity", () =>
    Effect.gen(function* () {
      const option = {
        id: "model",
        category: "model" as const,
        name: "Model",
        type: "select" as const,
        currentValue: "auto",
        options: [{ value: "auto", name: "Auto" }],
      };
      for (const options of [[], [option], [option, option]]) {
        let calls = 0;
        const runtime = {
          getConfigOptions: Effect.succeed(options),
          setConfigOption: () =>
            Effect.sync(() => {
              calls++;
              return { configOptions: [] };
            }),
        };
        const result = yield* negotiateCopilotStartupModel(runtime, started("auto"), selected).pipe(
          Effect.result,
        );
        expect(result._tag).toBe("Failure");
        expect(calls).toBe(0);
      }
      for (const agentInfo of [
        { name: "Copilot", version: "1.0.98" },
        { name: "Lookalike", version: "1.0.97" },
      ]) {
        let calls = 0;
        const initial = { ...started("auto"), initializeResult: { protocolVersion: 1, agentInfo } };
        const runtime = {
          getConfigOptions: Effect.succeed([
            { ...option, options: [{ value: selected, name: "Opus" }] },
          ]),
          setConfigOption: () =>
            Effect.sync(() => {
              calls++;
              return { configOptions: [] };
            }),
        };
        expect(
          (yield* negotiateCopilotStartupModel(runtime, initial, selected).pipe(Effect.result))
            ._tag,
        ).toBe("Failure");
        expect(calls).toBe(0);
      }
    }),
  );

  for (const activation of ["loadSession", "resumeSession", "forkSession"] as const) {
    it.effect(`keeps legacy reset after negotiated session ${activation}`, () =>
      Effect.gen(function* () {
        const option = (value: string) => ({
          id: "model",
          category: "model" as const,
          name: "Model",
          type: "select" as const,
          currentValue: value,
          options: [
            { value: "auto", name: "Auto" },
            { value: selected, name: "Opus" },
          ],
        });
        let live = [option("auto")];
        const { runtime, calls } = nativeRuntime(started("auto"));
        const activate = () =>
          Effect.sync(() => {
            live = [];
            return started("auto");
          });
        const configured = {
          ...runtime,
          getConfigOptions: Effect.sync(() => live),
          setConfigOption: (_id: string, value: string | boolean) =>
            Effect.sync(() => {
              live = [option(String(value))];
              return { configOptions: live };
            }),
          loadSession: activate,
          resumeSession: activate,
          forkSession: activate,
        };
        const wrapped = acknowledgeCopilotStartupModel(configured, selected);
        yield* wrapped.start();
        yield* wrapped.setModel(selected);
        yield* wrapped[activation]("other-session");
        expect(yield* resetCopilotStartupModel(wrapped)).toBe(true);
        expect(calls).toEqual(["legacy:auto"]);
      }),
    );
  }

  for (const activation of ["loadSession", "resumeSession", "forkSession"] as const) {
    it.effect(`preserves negotiated reset when ${activation} is rejected`, () =>
      Effect.gen(function* () {
        const option = (value: string) => ({
          id: "model",
          category: "model" as const,
          name: "Model",
          type: "select" as const,
          currentValue: value,
          options: [
            { value: "auto", name: "Auto" },
            { value: selected, name: "Opus" },
          ],
        });
        let live = [option("auto")];
        const configCalls: string[] = [];
        const { runtime, calls } = nativeRuntime(started("auto"));
        const reject = () =>
          Effect.fail(new AcpRequestError({ code: -32602, errorMessage: "Rejected activation" }));
        const configured = {
          ...runtime,
          getConfigOptions: Effect.sync(() => live),
          setConfigOption: (_id: string, value: string | boolean) =>
            Effect.sync(() => {
              configCalls.push(String(value));
              live = [option(String(value))];
              return { configOptions: live };
            }),
          loadSession: reject,
          resumeSession: reject,
          forkSession: reject,
        };
        const wrapped = acknowledgeCopilotStartupModel(configured, selected);
        yield* wrapped.start();
        yield* wrapped.setModel(selected);
        expect((yield* wrapped[activation]("other-session").pipe(Effect.result))._tag).toBe(
          "Failure",
        );
        expect(yield* resetCopilotStartupModel(wrapped)).toBe(true);
        expect(configCalls).toEqual([selected, "auto"]);
        expect(calls).toEqual([]);
      }),
    );
  }

  it.effect("does not invent confirmation when native model metadata is absent", () =>
    Effect.gen(function* () {
      const initial = { ...started(), sessionSetupResult: { sessionId: "native-session" } };
      expect(yield* confirmCopilotStartupModel(initial, selected)).toBe(false);
      const { runtime, calls } = nativeRuntime(initial);
      const wrapped = acknowledgeCopilotStartupModel(runtime, selected);
      yield* wrapped.start();
      yield* wrapped.setSessionModel(selected);
      expect(calls).toEqual([`legacy:${selected}`]);
    }),
  );

  it.effect("rejects a conflicting model config even when legacy metadata matches", () =>
    Effect.gen(function* () {
      const base = started();
      const initial: AcpSessionRuntimeStartResult = {
        ...base,
        sessionSetupResult: {
          ...base.sessionSetupResult,
          configOptions: [
            {
              id: "model",
              category: "model",
              name: "Model",
              type: "select",
              currentValue: "auto",
              options: [{ value: "auto", name: "Auto" }],
            },
          ],
        },
      };
      expect((yield* confirmCopilotStartupModel(initial, selected).pipe(Effect.result))._tag).toBe(
        "Failure",
      );
    }),
  );

  it.effect("consumes confirmation once and preserves A to B to A and default reset", () =>
    Effect.gen(function* () {
      const { runtime, calls } = nativeRuntime();
      const wrapped = acknowledgeCopilotStartupModel(runtime, selected);
      const initial = yield* wrapped.start();
      yield* wrapped.setSessionModel(selected);
      expect(calls).toEqual([]);
      yield* wrapped.setSessionModel("other-model");
      yield* wrapped.start();
      yield* wrapped.setSessionModel(selected);
      expect(yield* resetCopilotStartupModel(wrapped)).toBe(true);
      expect(calls).toEqual(["legacy:other-model", `legacy:${selected}`, "legacy:auto"]);
      expect(initial.sessionSetupResult.models?.availableModels).toEqual([
        { modelId: "auto", name: "Auto" },
      ]);
      expect(yield* resetCopilotStartupModel(runtime)).toBe(false);
    }),
  );

  for (const activation of ["loadSession", "resumeSession", "forkSession"] as const) {
    it.effect(`invalidates startup acknowledgement after ${activation}`, () =>
      Effect.gen(function* () {
        const { runtime, calls } = nativeRuntime();
        const wrapped = acknowledgeCopilotStartupModel(runtime, selected);
        yield* wrapped.start();
        yield* wrapped[activation]("another-session");
        yield* wrapped.setSessionModel(selected);
        expect(calls.at(-1)).toBe(`legacy:${selected}`);
      }),
    );
  }

  it.effect("keeps native setter rejection and never retries auto", () =>
    Effect.gen(function* () {
      const { runtime, calls } = nativeRuntime();
      const wrapped = acknowledgeCopilotStartupModel(runtime, selected);
      yield* wrapped.start();
      yield* wrapped.setModel(selected);
      const result = yield* wrapped.setSessionModel("denied").pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { errorMessage: "Native denied model" },
      });
      expect(calls).toEqual(["legacy:denied"]);
    }),
  );
});

const probeFixture = Effect.fn("copilotStartupProbeFixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-startup-probe-" });
  const binary = path.join(folder, "copilot");
  yield* fileSystem.writeFileString(binary, "one");
  const cli = { version: "1.0.97", exitCode: 0, spawns: 0 };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      cli.spawns += 1;
      const help = command._tag === "StandardCommand" && command.args.includes("--help");
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(cli.exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(help ? "  --model <model>" : cli.version)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const prepare = (
    environment: NodeJS.ProcessEnv = {},
    model = selected,
    instanceId = "copilot-one",
  ) =>
    prepareCopilotStartupModel({
      settings,
      resolved: { ...resolved, spawn: { ...resolved.spawn, command: binary, cwd: folder } },
      model,
      spawner,
      probeReuse: { fileSystem, instanceId, environment: { HOME: folder, ...environment } },
    });
  return { binary, cli, fileSystem, folder, path, prepare };
});

const withFiles = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("Copilot startup probe reuse", () => {
  it.effect("starts no extra process for the same binary and account within the window", () =>
    withFiles(
      Effect.gen(function* () {
        const { cli, prepare } = yield* probeFixture();
        expect((yield* prepare())?.spawn.args).toContain(`--model=${selected}`);
        expect(cli.spawns).toBe(2);
        yield* TestClock.adjust(COPILOT_STARTUP_PROBE_TTL_MS - 1);
        expect((yield* prepare({}, "other-model"))?.spawn.args).toContain("--model=other-model");
        expect(cli.spawns).toBe(2);
        yield* TestClock.adjust(1);
        yield* prepare();
        expect(cli.spawns).toBe(4);
      }),
    ),
  );

  it.effect("remembers a version that keeps its own model selection", () =>
    withFiles(
      Effect.gen(function* () {
        const { cli, prepare } = yield* probeFixture();
        cli.version = "1.0.98";
        expect(yield* prepare()).toBeUndefined();
        expect(yield* prepare()).toBeUndefined();
        expect(cli.spawns).toBe(1);
      }),
    ),
  );

  it.effect("reads again for another binary, home, account or instance", () =>
    withFiles(
      Effect.gen(function* () {
        const { binary, cli, fileSystem, folder, path, prepare } = yield* probeFixture();
        yield* prepare();
        yield* fileSystem.writeFileString(binary, "changed size");
        yield* prepare();
        expect(cli.spawns).toBe(4);
        yield* prepare({ COPILOT_HOME: path.join(folder, "other-home") });
        expect(cli.spawns).toBe(6);
        yield* prepare({ GH_TOKEN: "fixture-token" });
        expect(cli.spawns).toBe(8);
        yield* prepare({}, selected, "copilot-two");
        expect(cli.spawns).toBe(10);
        yield* fileSystem.makeDirectory(path.join(folder, ".copilot"));
        yield* fileSystem.writeFileString(
          path.join(folder, ".copilot", "config.json"),
          JSON.stringify({ lastLoggedInUser: { host: "https://github.com", login: "octocat" } }),
        );
        yield* prepare();
        expect(cli.spawns).toBe(12);
      }),
    ),
  );

  it.effect("never remembers a failed read", () =>
    withFiles(
      Effect.gen(function* () {
        const { cli, prepare } = yield* probeFixture();
        cli.exitCode = 1;
        expect((yield* prepare().pipe(Effect.result))._tag).toBe("Failure");
        expect(cli.spawns).toBe(1);
        cli.exitCode = 0;
        cli.version = "";
        expect(yield* prepare()).toBeUndefined();
        expect(cli.spawns).toBe(2);
        cli.version = "1.0.97";
        expect(yield* prepare()).toBeDefined();
        expect(cli.spawns).toBe(4);
      }),
    ),
  );

  it.effect("reads again after a session did not start with the model", () =>
    withFiles(
      Effect.gen(function* () {
        const { cli, prepare } = yield* probeFixture();
        const prepared = yield* prepare();
        const { runtime } = nativeRuntime(started("other-model"));
        const result = yield* prepared!.acknowledge(runtime).start().pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        yield* prepare();
        expect(cli.spawns).toBe(4);
      }),
    ),
  );
});
