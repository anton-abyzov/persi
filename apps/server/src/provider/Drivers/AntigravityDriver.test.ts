import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderInstanceId,
  type AntigravitySettings,
} from "@specweave-studio/contracts";
import {
  HostProcessEnvironment,
  HostProcessExecutablePath,
  HostProcessIsExecutable,
  HostProcessPlatform,
} from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  antigravitySavedSignIn,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
} from "../antigravityAccountEmail.ts";
import { antigravitySavedUsageKey } from "../antigravitySavedUsage.ts";
import {
  ANTIGRAVITY_CLI_SIGN_IN_MESSAGE,
  ANTIGRAVITY_CLI_SIGN_OUT_MESSAGE,
} from "../AntigravityAuth.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "../ProviderEventLoggers.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "../../orchestration-v2/IdAllocator.ts";
import { unwrapAgentSandboxCommand } from "../AgentSandbox.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";

const hostPlatform = HostProcessPlatform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

// The shape of a real `agy usage --json` answer, with the mock agent's models.
const cliUsageJson = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini Test Low, Gemini Test High",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.8726955056190491,
              reset_time: "2031-03-07T10:45:00Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.922714114189148,
              reset_time: "2031-03-03T02:15:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2031-03-03T01:30:00Z",
            },
          ],
        },
      ],
    },
  },
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    readonly usageFixture?: boolean;
    /** Run the Antigravity CLI launcher, named `agy`, instead of the bundle. */
    readonly cli?: {
      readonly signedOut?: boolean;
      /** What `agy usage --json` prints and its exit code. */
      readonly usage?: { readonly output: string; readonly exitCode?: number };
    };
    /** Files a previous server left in the instance's profile, written before it starts. */
    readonly profileFiles?: Readonly<Record<string, string>>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcessExecutablePath;
  const baseEnv = yield* HostProcessEnvironment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "studio-antigravity-driver-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL(
      options.usageFixture ? "./AntigravityUsageFixture.mjs" : "../../../scripts/acp-mock-agent.ts",
      import.meta.url,
    ),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    loginRequired = false,
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy_acp_server.par");
    const harnessPath = path.join(directory, "localharness_external");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.writeFileString(harnessPath, "#!/bin/sh\nexit 99\n");
    yield* fs.chmod(executablePath, 0o755);
    yield* fs.chmod(harnessPath, 0o755);
    return {
      launcher: "bundle",
      executablePath,
      harnessPath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityBundleExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", true);
  // The CLI prints no sign-in link. Signed out, it answers session/new with
  // "Authentication required" until something authenticates.
  const makeCliExecutable = Effect.fn("AntigravityDriverTest.makeCliExecutable")(function* (
    signedOutCli: boolean,
    usage: { readonly output: string; readonly exitCode?: number },
  ) {
    const directory = path.join(root, "cli");
    const executablePath = path.join(directory, "agy");
    const usagePath = path.join(directory, "usage.json");
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(usagePath, usage.output);
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        `if [ "$3" = usage ]; then cat ${shellQuote(usagePath)}; exit ${usage.exitCode ?? 0}; fi`,
        ...(signedOutCli ? ["export STUDIO_ACP_REQUIRE_AUTH=1"] : []),
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    return {
      launcher: "cli",
      executablePath,
      source: "override",
      version: "1.5.29",
      managedVersionDirectory: null,
    } satisfies AntigravityInstallation.AntigravityCliExecutable;
  });
  const cli = options.cli
    ? yield* makeCliExecutable(
        options.cli.signedOut === true,
        options.cli.usage ?? { output: cliUsageJson },
      )
    : undefined;
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = { selected: cli ?? first, failResolution: false, beforeAcquire: Effect.void };
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    stdin: unknown;
    forceKillAfter: unknown;
    profileDirectory: string | undefined;
    harnessPath: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const unwrapped = unwrapAgentSandboxCommand(command.command, command.args);
      launches.push({
        command: unwrapped.command,
        args: unwrapped.args,
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        stdin: command.options.stdin,
        forceKillAfter: command.options.forceKillAfter,
        profileDirectory: environment.GEMINI_HOME,
        harnessPath: environment.ANTIGRAVITY_HARNESS_PATH,
        forceFileStorage: environment.AGY_ACP_FORCE_FILE_STORAGE,
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: environment.GEMINI_API_KEY,
        // Only the agent gets a per-process temp directory. Other launches
        // inherit the host TMPDIR.
        tempDirectory:
          environment.ANTIGRAVITY_HARNESS_PATH === undefined ? undefined : environment.TMPDIR,
        handle,
      });
      return handle;
    }),
  );
  for (const [name, contents] of Object.entries(options.profileFiles ?? {})) {
    const file = path.join(profileDirectory, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, contents);
  }
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? false,
    config: {
      ...AntigravityDriver.defaultConfig(),
      ...(cli ? { binaryPath: cli.executablePath } : {}),
      ...options.config,
    },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "STUDIO_ACP_ANTIGRAVITY", value: "1" },
      { name: "STUDIO_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "ANTIGRAVITY_HARNESS_PATH", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      // Cancelled startup can report a signal instead of a numeric exit code.
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.tempDirectory) expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "studio-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  // No test here reaches a network: an unexpected request fails loudly.
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
    ),
  ),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "explicit refresh reads native usage for a signed-in instance",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ enabled: true, usageFixture: true });
        yield* h.refresh();
        expect((yield* h.instance.snapshot.getSnapshot).auth.status).toBe("authenticated");
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.refresh;
        expect(snapshot.usageLimits).toMatchObject({
          planLabel: "Example Plan",
          windows: [
            { modelScope: "Sample Group", usedPercent: 27, resetsAt: "2031-03-07T10:45:00.000Z" },
          ],
        });
        expect(
          (yield* h.readRequests).filter((request) => request.method === "session/prompt"),
        ).toHaveLength(2);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("names the Google account of the instance's saved sign-in", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const google = HttpClient.make((request) =>
        Effect.sync(() => {
          requested.push(request.url);
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify(
                request.url === GOOGLE_TOKEN_URL
                  ? { access_token: "fixture-access-token" }
                  : { email: "person@example.com", email_verified: true },
              ),
            ),
          );
        }),
      );
      const h = yield* makeHarness({ enabled: true, usageFixture: true }).pipe(
        Effect.provideService(HttpClient.HttpClient, google),
      );
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      // A fixture sign-in in this test's own state folder; no real credential.
      const { profile } = yield* resolveAntigravityInstanceDirectories(
        config.stateDir,
        h.instance.instanceId,
      );
      yield* fs.makeDirectory(path.join(profile, "antigravity-acp"), { recursive: true });
      yield* fs.writeFileString(
        path.join(profile, "antigravity-acp", "acp_token.json"),
        JSON.stringify({
          client_id: "fixture-client",
          client_secret: "fixture-client-secret",
          refresh_token: "fixture-refresh-token",
          token_uri: GOOGLE_TOKEN_URL,
          scopes: ["https://www.googleapis.com/auth/userinfo.email"],
        }),
      );
      const named = yield* h.instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.auth.email !== undefined),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* h.refresh();
      const snapshot = Option.getOrThrow(yield* Fiber.join(named));
      expect(snapshot.auth).toMatchObject({
        status: "authenticated",
        email: "person@example.com",
      });
      // A second session finds the answer stored and asks nobody.
      yield* h.refresh();
      expect(requested).toEqual([GOOGLE_TOKEN_URL, GOOGLE_USERINFO_URL]);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a demand for fresh usage reuses a recent reading and reads a stale one again",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ enabled: true, usageFixture: true });
        const prompts = h.readRequests.pipe(
          Effect.map(
            (requests) => requests.filter((request) => request.method === "session/prompt").length,
          ),
        );
        const refreshUsage = h.instance.refreshUsage!;
        yield* h.refresh();
        yield* h.refresh();
        const read = yield* prompts;
        yield* refreshUsage;
        expect(yield* prompts).toBe(read);
        yield* TestClock.adjust("6 minutes");
        yield* Effect.all([refreshUsage, refreshUsage], { concurrency: "unbounded" });
        expect(yield* prompts).toBe(read + 1);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  // A fixture sign-in for a test's own state folder; no real credential.
  const fixtureToken = (refreshToken = "fixture-refresh-token") =>
    JSON.stringify({
      client_id: "fixture-client",
      client_secret: "fixture-client-secret",
      refresh_token: refreshToken,
      token_uri: GOOGLE_TOKEN_URL,
      scopes: ["https://www.googleapis.com/auth/userinfo.email"],
    });
  const TOKEN_FILE = "antigravity-acp/acp_token.json";
  const promptCount = <E, R>(
    readRequests: Effect.Effect<ReadonlyArray<{ readonly method?: string | undefined }>, E, R>,
  ) =>
    readRequests.pipe(
      Effect.map(
        (requests) => requests.filter((request) => request.method === "session/prompt").length,
      ),
    );

  it.effect.skipIf(windowsHost)(
    "after a restart a view that opens reads quota in the background, at most each half hour",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ enabled: true, usageFixture: true });
        const prompts = promptCount(h.readRequests);
        const readStaleUsage = h.instance.readStaleUsage!;
        // The next reading with quota in it, other than the one read at `after`.
        const nextReading = (after?: string) =>
          h.instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.usageLimits?.windows.length === 1 &&
                snapshot.usageLimits.checkedAt !== after,
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
        // No session has run and no sign-in can be named: nothing is asked.
        yield* readStaleUsage;
        yield* h.instance.refreshUsage!;
        expect(h.launches).toEqual([]);
        yield* h.fs.makeDirectory(h.path.join(h.profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* h.fs.writeFileString(h.path.join(h.profileDirectory, TOKEN_FILE), fixtureToken());
        const first = yield* nextReading();
        yield* readStaleUsage;
        yield* Fiber.join(first);
        expect(yield* prompts).toBe(1);
        const shown = (yield* h.instance.snapshot.getSnapshot).usageLimits;
        expect(shown?.windows.map((window) => window.usedPercent)).toEqual([27]);
        // A reading that is not old yet asks for nothing, however often a view
        // opens. The model refresh takes its turn after any read they started.
        yield* TestClock.adjust("20 minutes");
        yield* readStaleUsage;
        yield* readStaleUsage;
        yield* h.refresh();
        expect(yield* prompts).toBe(2);
        // The reading is kept for a restart under the sign-in's hash, never the sign-in.
        const stored = yield* h.fs.readFileString(
          h.path.join(h.profileDirectory, "persi-usage.json"),
        );
        expect(stored).toContain('"usedPercent":27');
        expect(stored).not.toContain("fixture-refresh-token");
        expect(stored).not.toContain("fixture-client-secret");
        // An old one is read again once, not once per view.
        yield* TestClock.adjust("31 minutes");
        const aged = (yield* h.instance.snapshot.getSnapshot).usageLimits?.checkedAt;
        const again = yield* nextReading(aged);
        yield* Effect.all([readStaleUsage, readStaleUsage], { concurrency: "unbounded" });
        yield* Fiber.join(again);
        yield* TestClock.adjust("6 minutes");
        yield* readStaleUsage;
        yield* h.refresh();
        expect(yield* prompts).toBe(4);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a quota read nobody asked for that fails is not tried again for half an hour",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          enabled: true,
          usageFixture: true,
          profileFiles: { [TOKEN_FILE]: fixtureToken() },
        });
        const readStaleUsage = h.instance.readStaleUsage!;
        h.controls.failResolution = true;
        // The model refresh fails too; it takes its turn after a read that began.
        const settle = h.refresh().pipe(Effect.ignore);
        const began = Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          h.controls.beforeAcquire = Deferred.succeed(entered, undefined).pipe(Effect.asVoid);
          return Deferred.await(entered).pipe(
            Effect.tap(() => Effect.sync(() => (h.controls.beforeAcquire = Effect.void))),
          );
        });
        const first = yield* began;
        yield* readStaleUsage;
        yield* first;
        yield* settle;
        expect(h.acquisitions.length).toBe(2);
        yield* TestClock.adjust("10 minutes");
        yield* readStaleUsage;
        yield* readStaleUsage;
        yield* settle;
        // Only the model refresh itself tried again.
        expect(h.acquisitions.length).toBe(3);
        yield* TestClock.adjust("31 minutes");
        const second = yield* began;
        yield* readStaleUsage;
        yield* second;
        yield* settle;
        expect(h.acquisitions.length).toBe(5);
        expect((yield* h.instance.snapshot.getSnapshot).usageLimits?.windows ?? []).toEqual([]);
      }).pipe(Effect.scoped),
  );

  const savedReading = (refreshToken: string, checkedAt: string) => {
    const signIn = antigravitySavedSignIn(fixtureToken(refreshToken));
    const config = AntigravityDriver.defaultConfig();
    return JSON.stringify({
      key: antigravitySavedUsageKey(signIn!.key, [
        config.authMethod,
        config.gcpProject ?? "",
        config.gcpLocation ?? "",
      ]),
      usageLimits: {
        checkedAt,
        planLabel: "Example Plan",
        windows: [
          {
            id: "Sample%20Group/Weekly%20Limit%20Remaining",
            kind: "weekly",
            label: "Sample Group: Weekly",
            modelScope: "Sample Group",
            usedPercent: 55,
            windowDurationMins: 10080,
          },
        ],
      },
    });
  };
  const SAVED_AT = "1970-01-01T00:00:00.000Z";

  it.effect.skipIf(windowsHost)(
    "a restarted server shows the quota saved for the same sign-in, with the time it was read",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 hours");
        const h = yield* makeHarness({
          enabled: true,
          usageFixture: true,
          profileFiles: {
            [TOKEN_FILE]: fixtureToken(),
            "persi-usage.json": savedReading("fixture-refresh-token", SAVED_AT),
          },
        });
        const restored = yield* h.instance.snapshot.getSnapshot;
        expect(restored.auth.status).toBe("unknown");
        expect(restored.usageLimits?.checkedAt).toBe(SAVED_AT);
        expect(restored.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([55]);
        // Nothing was launched or asked to show it.
        expect(h.launches).toEqual([]);
        expect(yield* promptCount(h.readRequests)).toBe(0);
        // The saved sign-in is replaced before any session: the next view
        // drops the old account's quota and reads the new one's.
        yield* h.fs.writeFileString(
          h.path.join(h.profileDirectory, TOKEN_FILE),
          fixtureToken("another-refresh-token"),
        );
        const fresh = yield* h.instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === 27),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* h.instance.readStaleUsage!;
        expect(Option.isSome(yield* Fiber.join(fresh))).toBe(true);
        expect(yield* promptCount(h.readRequests)).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a restarted server shows no saved quota for another sign-in, an unnamed one or another method",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("3 hours");
        for (const [profileFiles, config] of [
          // The account was switched while the server was down.
          [
            {
              [TOKEN_FILE]: fixtureToken("another-refresh-token"),
              "persi-usage.json": savedReading("fixture-refresh-token", SAVED_AT),
            },
            {},
          ],
          // No sign-in to name.
          [{ "persi-usage.json": savedReading("fixture-refresh-token", SAVED_AT) }, {}],
          // The same sign-in pointed at a project: a different plan's quota.
          [
            {
              [TOKEN_FILE]: fixtureToken(),
              "persi-usage.json": savedReading("fixture-refresh-token", SAVED_AT),
            },
            { gcpProject: "fixture-project" },
          ],
        ] as const) {
          const h = yield* makeHarness({ enabled: true, usageFixture: true, profileFiles, config });
          expect((yield* h.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
          expect(h.launches).toEqual([]);
        }
        // Switched account: the first view reads the new account fresh.
        const switched = yield* makeHarness({
          enabled: true,
          usageFixture: true,
          profileFiles: {
            [TOKEN_FILE]: fixtureToken("another-refresh-token"),
            "persi-usage.json": savedReading("fixture-refresh-token", SAVED_AT),
          },
        });
        const fresh = yield* switched.instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.usageLimits?.windows.length === 1),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* switched.instance.readStaleUsage!;
        const read = Option.getOrThrow(yield* Fiber.join(fresh));
        expect(read.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([27]);
        expect(yield* promptCount(switched.readRequests)).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "preserves the Node install message when starting a standalone provider",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Install Node.js");
        expect(h.launches).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcessIsExecutable, true),
        Effect.provideService(HostProcessEnvironment, { PATH: "" }),
      ),
  );

  it.effect.skipIf(windowsHost)("does not launch a process for a disabled instance", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const snapshot = yield* h.instance.snapshot.refresh;
      expect(snapshot.status).toBe("disabled");
      expect(h.acquisitions).toEqual([]);
      expect(h.launches).toEqual([]);
      expect(yield* h.fs.exists(h.profileDirectory)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("refreshes models after slow process startup", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      h.controls.beforeAcquire = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(ready)),
      );
      const refresh = yield* h.refresh().pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* TestClock.adjust("70 seconds");
      yield* Deferred.succeed(ready, undefined);
      yield* Fiber.join(refresh);
      const snapshot = yield* h.instance.snapshot.getSnapshot;
      expect(snapshot.auth.status).toBe("authenticated");
      expect(snapshot.models.length).toBeGreaterThan(0);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes a disabled instance through the selected executable and personal Google ACP",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("disabled");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        // The mock catalog is not in the manifest's current list, so it folds
        // under the legacy section like an old Codex model would.
        expect(snapshot.models.every((model) => model.isLegacy === true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const nativeLaunches = h.launches.filter((launch) => launch.harnessPath !== undefined);
        expect(nativeLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        expect(nativeLaunches.map((launch) => launch.harnessPath)).toEqual([
          h.first.harnessPath,
          h.second.harnessPath,
        ]);
        for (const launch of nativeLaunches) {
          expect(launch.args).toEqual(hostPlatform === "linux" ? ["--uid="] : []);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "initialize",
          "auth/login",
          "session/new",
        ]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "authenticates with the configured API key method and labels the account by method",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "fixture-gemini-key" },
        });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth).toMatchObject({
          status: "authenticated",
          type: "gemini-api-key",
          label: "Gemini API key",
        });
        expect(snapshot.models.length).toBeGreaterThan(0);
        const nativeLaunches = h.launches.filter((launch) => launch.harnessPath !== undefined);
        expect(nativeLaunches.map((launch) => launch.geminiApiKey)).toEqual(["fixture-gemini-key"]);
        const requests = yield* h.readRequests;
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["gemini-api-key"]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("reports the missing credential before launching a process", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ config: { authMethod: "gemini-api-key" } });
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toContain("API key");
      expect(h.launches.filter((launch) => launch.harnessPath !== undefined)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "clears account metadata when a text helper needs Google sign-in",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Repair Google login",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.flip);
        expect(error._tag).toBe("TextGenerationError");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toContain("previous model list is unchanged");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "gives each process its own temp directory and removes it when the process closes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const tempRoot = h.directories.runtimeTemp;
        yield* h.refresh();
        yield* h.refresh();
        const directories = h.launches.flatMap((launch) =>
          launch.tempDirectory === undefined ? [] : [launch.tempDirectory],
        );
        expect(directories).toHaveLength(2);
        for (const directory of directories) {
          expect(h.path.dirname(directory)).toBe(tempRoot);
        }
        expect(new Set(directories).size).toBe(2);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        // Older builds unpacked inside the profile.
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a signed-in CLI is ready without any sign-in request and offers no in-app sign-out",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ cli: {} });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth).toMatchObject({
          status: "authenticated",
          type: "oauth-personal",
          label: "Google account (Antigravity CLI)",
          signOut: "external",
        });
        expect(snapshot.auth.freshSignIn).toBeUndefined();
        expect(snapshot.setup).toEqual({ canAuthenticate: false, canInstall: false });
        expect(snapshot.models.length).toBeGreaterThan(0);
        const requests = (yield* h.readRequests).map((request) => request.method);
        expect(requests).toEqual(["initialize", "session/new"]);
        const launch = h.launches.find((entry) => entry.command.endsWith("agy"));
        expect(launch?.args).toEqual(["acp", "--gemini-dir", h.profileDirectory]);
        expect(launch?.harnessPath).toBeUndefined();
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a CLI refresh reads quota from `agy usage --json` without a prompt",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ enabled: true, cli: {} });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.usageLimits?.unavailable).toBeUndefined();
        const windows = snapshot.usageLimits?.windows ?? [];
        expect(windows).toHaveLength(4);
        // Each group binds only to its own members; the Gemini names gain the
        // session's slugs.
        expect(
          windows.find((window) => window.id === "Gemini%20Models/Five%20Hour%20Limit%20Remaining"),
        ).toMatchObject({
          kind: "session",
          usedPercent: 8,
          resetsAt: "2031-03-03T02:15:00.000Z",
          modelIds: expect.arrayContaining([
            "Gemini Test Low",
            "gemini-test-low",
            "gemini-test-high",
          ]),
        });
        expect(
          windows.find(
            (window) => window.id === "Claude%20and%20GPT%20models/Five%20Hour%20Limit%20Remaining",
          ),
        ).toMatchObject({
          usedPercent: 100,
          modelIds: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
        });
        const requests = (yield* h.readRequests).map((request) => request.method);
        expect(requests).not.toContain("session/prompt");
        const usage = h.launches.filter((entry) => entry.args.includes("usage"));
        expect(usage.map((entry) => entry.args.slice(2))).toEqual([["usage", "--json"]]);
        expect(usage[0]?.args[0]).toBe("--log-file");
        expect(usage[0]?.args[1]).toMatch(/antigravity-cli[\\/]log[\\/]usage\.log$/);
        // agy must not have to create the log folder itself.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        expect(yield* fs.exists(path.dirname(usage[0]?.args[1] ?? ""))).toBe(true);
        expect(usage[0]?.extendEnv).toBe(false);
        expect(usage[0]?.credentialKeys).toEqual([]);
        // The read's timeout waits for the kill, so a child that ignores SIGTERM is killed hard.
        expect(usage[0]).toMatchObject({ stdin: "ignore", forceKillAfter: "1 second" });
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a failed or unreadable CLI usage read leaves quota unknown and the provider ready",
    () =>
      Effect.gen(function* () {
        for (const usage of [{ output: cliUsageJson, exitCode: 1 }, { output: "not json" }]) {
          const h = yield* makeHarness({ enabled: true, cli: { usage } });
          yield* h.refresh();
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.status).toBe("ready");
          expect(snapshot.auth.status).toBe("authenticated");
          expect(snapshot.usageLimits?.windows).toEqual([]);
          // A read that failed is "check failed", never "not reported for this sign-in".
          expect(snapshot.usageLimits?.unavailable?.reason).toBe("probeFailed");
          expect(
            (yield* h.readRequests).filter((request) => request.method === "session/prompt"),
          ).toEqual([]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a CLI instance ignores API-key and Google Cloud settings left from a bundle setup",
    () =>
      Effect.gen(function* () {
        for (const config of [
          { authMethod: "gemini-api-key", apiKey: "lingering-api-key" },
          { authMethod: "agent-platform", apiKey: "lingering-api-key" },
          { authMethod: "oauth-business" },
        ] as const) {
          const h = yield* makeHarness({ enabled: true, cli: {}, config });
          // No configuration issue: GCP fields are not required for the CLI.
          expect((yield* h.instance.snapshot.refresh).message).toBe(
            "The Antigravity CLI is installed. Its sign-in is checked when a session opens.",
          );
          yield* h.refresh();
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.auth).toMatchObject({
            status: "authenticated",
            type: "oauth-personal",
            label: "Google account (Antigravity CLI)",
          });
          expect(snapshot.usageLimits?.windows).toHaveLength(4);
          const agy = h.launches.filter((entry) => entry.command.endsWith("agy"));
          expect(agy.map((entry) => entry.args.includes("usage"))).toEqual([false, true]);
          for (const launch of agy) {
            expect(launch.credentialKeys).toEqual([]);
            expect(launch.geminiApiKey).toBeUndefined();
          }
          yield* h.assertClosed;
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "a signed-out CLI shows the terminal instruction and never authenticates",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ cli: { signedOut: true } });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(ANTIGRAVITY_CLI_SIGN_IN_MESSAGE);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.auth.signOut).toBe("external");
        expect(snapshot.message).toBe(ANTIGRAVITY_CLI_SIGN_IN_MESSAGE);
        const requests = (yield* h.readRequests).map((request) => request.method);
        expect(requests).toEqual(["initialize", "session/new"]);
        // Persi never signs the CLI in or out.
        const signIn = yield* h.instance.auth!.start("owner").pipe(Effect.flip);
        expect(signIn.detail).toBe(ANTIGRAVITY_CLI_SIGN_IN_MESSAGE);
        const signOut = yield* h.instance.auth!.logout(Effect.void).pipe(Effect.flip);
        expect(signOut.detail).toBe(ANTIGRAVITY_CLI_SIGN_OUT_MESSAGE);
        expect((yield* h.readRequests).map((request) => request.method)).toEqual(requests);
        yield* h.assertClosed;
      }).pipe(Effect.scoped),
  );

  it.effect("probes the CLI as the Antigravity ACP Server without launching it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ enabled: true, cli: {} });
      const snapshot = yield* h.instance.snapshot.refresh;
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe("1.5.29");
      expect(snapshot.message).toBe(
        "The Antigravity CLI is installed. Its sign-in is checked when a session opens.",
      );
      expect(h.launches).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("probes through installation resolution without launching a process", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ enabled: true });
      const snapshot = yield* h.instance.snapshot.refresh;
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe(h.first.version);
      expect(h.launches).toEqual([]);
      expect(h.acquisitions).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
