import * as CodexInstallation from "../CodexInstallation.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "../ProviderEventLoggers.ts";
import * as ModelManifest from "../ModelManifest.ts";
import {
  createProviderVersionAdvisory,
  ProviderVersionCache,
  resolveLatestProviderVersion,
} from "../providerMaintenance.ts";
import { CodexDriver } from "./CodexDriver.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "../../orchestration-v2/IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../../orchestration-v2/ProviderAdapter.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "studio-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(
    Layer.mock(CodexAdapterV2.CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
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
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
);

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcessPlatform.defaultValue() === "win32";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Codex must not spawn a process"),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.layer(layerTest)("CodexDriver", (it) => {
  it.effect("disconnect refreshes a restored managed account while its auth flow is idle", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("restored-managed-account");
      const credentials = new Map<string, Uint8Array>();
      const secrets = ServerSecretStore.ServerSecretStore.of({
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            credentials.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            credentials.delete(key);
          }),
        create: () => Effect.die("unused"),
        getOrCreateRandom: () => Effect.die("unused"),
      });
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeCredentials({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: "account@example.test",
        });
        yield* store.set(new TextEncoder().encode(json));
        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = NodePath.join(serverConfig.stateDir, "shared-codex-home");
        const launches: Array<
          Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
        > = [];
        // Sign-out interrupts an account check that is still resolving the runtime.
        // Interrupt the two startup checks that way (one is the sign-in listener's);
        // the disconnect below must still refresh.
        let interruptedChecks = 0;
        const startupChecksInterrupted = yield* Deferred.make<void>();
        const acquire = () =>
          Effect.suspend(() => {
            if (interruptedChecks === 2) return Effect.succeed(executable);
            interruptedChecks += 1;
            return (
              interruptedChecks === 2
                ? Deferred.succeed(startupChecksInterrupted, undefined)
                : Effect.void
            ).pipe(Effect.andThen(Effect.interrupt));
          });
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [{ name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true }],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provideService(
            CodexAdapterV2.CodexAppServerClientFactory,
            CodexAdapterV2.CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("The fixture stops after recording the launch")),
                ),
            }),
          ),
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "unused-managed-installation",
              resolve: () => Effect.succeed(executable),
              acquire,
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.fail(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture app-server is unavailable",
                }),
              ),
            ),
          ),
        );
        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupChecksInterrupted);
        const restored = yield* instance.snapshot.refresh;
        expect(restored.auth.email).toBe("account@example.test");
        // The app owns this sign-in: it signs out and Change account asks again.
        expect(restored.auth.signOut).toBe("app");
        expect(restored.auth.freshSignIn).toBe(true);
        expect(restored.runtimePaths?.homePath).toBe(sharedHome);
        expect(restored.runtimePaths?.shadowHomePath).toContain(
          NodePath.join("providers", "codex", instanceId, "shadow"),
        );
        yield* Deferred.await(observedAccount);
        // Sessions launch the Studio-installed Codex with the account's token, not ambient credentials.
        const threadId = ThreadId.make("managed-account-thread");
        yield* instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.settings.binaryPath).toBe(executable.executablePath);
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.environment.ACCESS_TOKEN).toBe("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        const before = yield* instance.auth!.subscribe("test-owner").pipe(Stream.runHead);
        expect(Option.getOrThrow(before).phase).toBe("idle");
        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.auth.signOut).toBe("app");
        expect(after.installed).toBe(true);
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models"))
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not the shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "studio-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = NodePath.join(tempDir, "codex-home");
        const shadowHome = NodePath.join(tempDir, "codex-shadow");
        const binaryPath = NodePath.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        });

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        Effect.scoped,
      ),
  );

  it.effect("stays manual-only when the configured executable does not exist", () =>
    Effect.gen(function* () {
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-missing"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: NodePath.join(NodeOS.tmpdir(), "studio-codex-missing", "codex"),
        },
      });
      expect((yield* instance.snapshot.resolveMaintenance()).update).toBeNull();
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn), Effect.scoped),
  );

  // Unconfirmed on Windows, where a missing command may surface through a shell instead.
  it.effect.skipIf(windowsHost)(
    "names the missing command on an enabled CLI instance that cannot find it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-codex-absent-" });
        // A path that does not exist, so a Codex installed on this machine is not found instead.
        const binaryPath = NodePath.join(tempDir, "codex");
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-absent"),
          displayName: "Codex test",
          enabled: true,
          environment: [],
          // A home of its own, so the sign-in watch never reads the real one.
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        });
        const checked = yield* instance.snapshot.refresh;
        expect(checked).toMatchObject({
          installed: false,
          status: "error",
          cli: { state: "missing", command: binaryPath },
        });
      }).pipe(Effect.scoped),
  );

  for (const fixture of [
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "leaves mise tool aliases backed by npm manual-only",
      installSegments: ["mise", "installs", "codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ] as const) {
    it.effect.skipIf(windowsHost)(fixture.name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "studio-codex-installer-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const installPath = NodePath.join(tempDir, ...fixture.installSegments);
        const realBinaryPath = NodePath.join(
          installPath,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-installer"),
          displayName: "Codex installer test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        });

        const update = (yield* instance.snapshot.resolveMaintenance()).update;
        if (fixture.npmOwned) {
          expect(update).toMatchObject({
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              installPath,
              "--allow-scripts=@openai/codex",
              "@openai/codex@latest",
            ],
          });
        } else {
          expect(update).toBeNull();
        }
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        Effect.scoped,
      ),
    );
  }

  for (const layout of ["direct", "wrapper"] as const) {
    it.effect.skipIf(windowsHost)(`leaves a mise ${layout} installation manual-only`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: `studio-codex-mise-${layout}-` })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const binaryPath =
          layout === "direct"
            ? NodePath.join(tempDir, "mise", "installs", "codex", "0.110.0", "codex")
            : NodePath.join(tempDir, "omarchy", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(
          binaryPath,
          layout === "direct"
            ? "#!/bin/sh\n"
            : '#!/bin/sh\nmise use -g --quiet "codex" || exit 1\nexec mise x "codex" -- "codex" "$@"\n',
        );
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`codex-mise-${layout}`),
          displayName: "Codex mise test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        });

        expect((yield* instance.snapshot.resolveMaintenance()).update).toBeNull();
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        Effect.scoped,
      ),
    );
  }

  it.effect.each([
    {
      name: "conventional shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "custom data directory",
      dataRoot: "custom-tool-data",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "renamed configured command",
      dataRoot: "mise",
      commandName: "custom-codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "outdated provider",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.3",
      nodeFirst: false,
    },
    {
      name: "npm before shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: true,
    },
  ])(
    "does not mistake Homebrew mise for Codex's installer: $name",
    (fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "studio-codex-mise-shim-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const brewPrefix = NodePath.join(tempDir, "homebrew");
        const brewPath = NodePath.join(brewPrefix, "bin", "brew");
        const misePath = NodePath.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
        const shimDir = NodePath.join(tempDir, fixture.dataRoot, "shims");
        const npmPrefix = NodePath.join(tempDir, "mise", "installs", "node", "24.13.0");
        const npmBin = NodePath.join(npmPrefix, "bin");
        const npmEntry = NodePath.join(
          npmPrefix,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        for (const file of [brewPath, misePath, npmEntry]) {
          yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "#!/bin/sh\n");
          yield* fs.chmod(file, 0o755);
        }
        yield* fs.makeDirectory(shimDir, { recursive: true });
        yield* fs.makeDirectory(npmBin, { recursive: true });
        yield* fs.symlink(misePath, NodePath.join(shimDir, fixture.commandName));
        yield* fs.symlink(npmEntry, NodePath.join(npmBin, fixture.commandName));
        const lookupPath = [
          ...(fixture.nodeFirst ? [npmBin, shimDir] : [shimDir, npmBin]),
          NodePath.dirname(brewPath),
        ].join(NodePath.delimiter);
        const probes: Array<ReadonlyArray<string>> = [];
        const metadataSpawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command !== brewPath) {
            return Effect.die("Provider resolution must not execute a provider or updater");
          }
          probes.push(command.args);
          const stdout =
            command.args[0] === "--prefix"
              ? brewPrefix
              : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-mise-shim"),
          displayName: "Codex shim test",
          enabled: false,
          environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: fixture.commandName,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provideService(
            ProviderVersionCache,
            new Map([
              ["@openai/codex", { expiresAt: Number.MAX_SAFE_INTEGER, version: "0.153.4" }],
            ]),
          ),
        );
        expect(probes).toEqual([]);
        expect(latestVersion).toBe("0.153.4");
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: fixture.version,
            latestVersion,
            maintenanceCapabilities: capabilities,
          }),
        ).toMatchObject({
          status: fixture.version === "0.153.4" ? "current" : "behind_latest",
          currentVersion: fixture.version,
          latestVersion: "0.153.4",
          canUpdate: fixture.nodeFirst,
        });
        if (fixture.nodeFirst) {
          expect(capabilities.update).toMatchObject({
            executable: "npm",
            args: expect.arrayContaining([
              "--prefix",
              yield* fs.realPath(npmPrefix),
              "@openai/codex@latest",
            ]),
          });
        } else {
          expect(capabilities.update).toBeNull();
        }
      }).pipe(Effect.scoped),
    { skip: windowsHost },
  );
});

it.live.skipIf(windowsHost)(
  "notices Codex account switches, logout, re-login, and token rotation via auth.json stat mark without opening auth.json",
  () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const tempDir = yield* realFs
        .makeTempDirectoryScoped({ prefix: "studio-codex-login-watch-" })
        .pipe(Effect.flatMap((directory) => realFs.realPath(directory)));
      const codexHome = NodePath.join(tempDir, "codex-home");
      const authPath = NodePath.join(codexHome, "auth.json");
      const statePath = NodePath.join(tempDir, "fake-state.json");
      const probesPath = NodePath.join(tempDir, "probes.log");
      const fakeCodex = NodePath.join(tempDir, "codex");

      yield* realFs.makeDirectory(codexHome, { recursive: true });
      yield* realFs.writeFileString(
        fakeCodex,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          'const readline = require("node:readline");',
          "const statePath = process.env.FAKE_CODEX_STATE;",
          "const probesPath = process.env.FAKE_CODEX_PROBES;",
          "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
          'rl.on("line", (line) => {',
          "  if (!line.trim()) return;",
          "  let msg;",
          "  try { msg = JSON.parse(line); } catch { return; }",
          "  if (msg.id === undefined) return;",
          '  const send = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");',
          '  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
          '  if (msg.method === "initialize") {',
          '    send({ codexHome: process.env.CODEX_HOME || "/tmp", platformFamily: "unix", platformOs: "macos", userAgent: "codex/0.160.1" });',
          '  } else if (msg.method === "account/read") {',
          '    fs.appendFileSync(probesPath, "1\\n");',
          "    send({",
          '      account: state.email ? { type: "chatgpt", email: state.email, planType: "pro" } : null,',
          "      requiresOpenaiAuth: true,",
          "    });",
          '  } else if (msg.method === "model/list") {',
          "    send({ data: [], nextCursor: null });",
          '  } else if (msg.method === "skills/list") {',
          "    send({ data: [] });",
          '  } else if (msg.method === "config/read") {',
          "    send({ config: {}, origins: {} });",
          '  } else if (msg.method === "account/rateLimits/read") {',
          "    send({",
          "      rateLimits: {",
          '        limitId: "codex",',
          "        primary: { usedPercent: state.usedPercent, windowDurationMins: 300, resetsAt: 2000000000 },",
          "      },",
          "      rateLimitsByLimitId: null,",
          "      rateLimitResetCredits: null,",
          "      ordinaryUsageAllowed: true,",
          "    });",
          "  } else {",
          "    send({});",
          "  }",
          "});",
          "",
        ].join("\n"),
      );
      yield* realFs.chmod(fakeCodex, 0o755);

      const writeState = (email: string | null, usedPercent: number) =>
        realFs.writeFileString(statePath, JSON.stringify({ email, usedPercent }));
      let tempCounter = 0;
      const replaceAuth = (payload: string) =>
        Effect.gen(function* () {
          tempCounter += 1;
          const staged = NodePath.join(codexHome, `auth.${tempCounter}.tmp`);
          yield* realFs.writeFileString(staged, payload);
          yield* realFs.chmod(staged, 0o000);
          yield* realFs.rename(staged, authPath);
        });
      const probeCount = () =>
        realFs.readFileString(probesPath).pipe(
          Effect.map((content) => content.split("\n").filter(Boolean).length),
          Effect.orElseSucceed(() => 0),
        );

      yield* writeState("alice@example.test", 12);
      yield* replaceAuth('{"token":"alice-1"}');

      const noReadAuthFs: FileSystem.FileSystem = {
        ...realFs,
        readFile: (target) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not read ${target}`)
            : realFs.readFile(target),
        readFileString: (target, encoding) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not read ${target}`)
            : realFs.readFileString(target, encoding),
        open: (target, options) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not open ${target}`)
            : realFs.open(target, options),
      };

      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-stat-watch"),
        displayName: "Codex stat watch",
        enabled: true,
        environment: [
          { name: "FAKE_CODEX_STATE", value: statePath, sensitive: false },
          { name: "FAKE_CODEX_PROBES", value: probesPath, sensitive: false },
        ],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: fakeCodex,
          homePath: codexHome,
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, noReadAuthFs),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
            ),
          ),
        ),
      );

      const initial = yield* instance.snapshot.refresh;
      expect(initial.auth.status).toBe("authenticated");
      expect(initial.auth.email).toBe("alice@example.test");
      expect(initial.usageLimits?.windows?.[0]?.usedPercent).toBe(12);

      const updates = yield* Queue.unbounded<typeof initial>();
      yield* instance.snapshot.streamChanges.pipe(
        Stream.runForEach((next) => Queue.offer(updates, next).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );
      const waitForSnapshot = (
        predicate: (snapshot: typeof initial) => boolean,
      ): Effect.Effect<typeof initial> =>
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(updates);
            if (predicate(next)) return next;
          }
        }).pipe(Effect.timeout("15 seconds"), Effect.orDie);

      // 1. Account switch via atomic rename of auth.json updates email and usage.
      yield* writeState("bob@example.test", 47);
      yield* replaceAuth('{"token":"bob-1"}');
      const switched = yield* waitForSnapshot((snap) => snap.auth.email === "bob@example.test");
      expect(switched.auth.status).toBe("authenticated");
      expect(switched.usageLimits?.windows?.[0]?.usedPercent).toBe(47);

      // 2. Same-account token rotation triggers one refresh and does not loop.
      const probesBeforeRotation = yield* probeCount();
      yield* replaceAuth('{"token":"bob-2"}');
      const rotated = yield* waitForSnapshot(
        (snap) => snap.auth.email === "bob@example.test" && snap.checkedAt !== switched.checkedAt,
      );
      expect(rotated.auth.status).toBe("authenticated");
      expect(yield* probeCount()).toBe(probesBeforeRotation + 1);

      // 3. Deletion (logout) transitions snapshot to unauthenticated.
      yield* writeState(null, 0);
      yield* realFs.remove(authPath);
      const signedOut = yield* waitForSnapshot((snap) => snap.auth.status === "unauthenticated");
      expect(signedOut.auth.email).toBeUndefined();
      expect(yield* probeCount()).toBe(probesBeforeRotation + 2);

      // 4. Recreation (re-login) transitions snapshot back to authenticated.
      yield* writeState("carol@example.test", 5);
      yield* replaceAuth('{"token":"carol-1"}');
      const signedInAgain = yield* waitForSnapshot(
        (snap) => snap.auth.status === "authenticated" && snap.auth.email === "carol@example.test",
      );
      expect(signedInAgain.usageLimits?.windows?.[0]?.usedPercent).toBe(5);
      expect(yield* probeCount()).toBe(probesBeforeRotation + 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(windowsHost)(
  "stops looping when Codex rewrites auth.json during account/read without losing later logins",
  () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const tempDir = yield* realFs
        .makeTempDirectoryScoped({ prefix: "studio-codex-self-write-watch-" })
        .pipe(Effect.flatMap((directory) => realFs.realPath(directory)));
      const codexHome = NodePath.join(tempDir, "codex-home");
      const authPath = NodePath.join(codexHome, "auth.json");
      const statePath = NodePath.join(tempDir, "fake-state.json");
      const probesPath = NodePath.join(tempDir, "probes.log");
      const rewritesPath = NodePath.join(tempDir, "rewrites.log");
      const fakeCodex = NodePath.join(tempDir, "codex");

      // Exact byte sizes written by the fake CLI during its 1st and 2nd self-rewrites.
      const SECOND_REWRITE_BYTES = 164;

      yield* realFs.makeDirectory(codexHome, { recursive: true });
      yield* realFs.writeFileString(
        fakeCodex,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'const readline = require("node:readline");',
          "const statePath = process.env.FAKE_CODEX_STATE;",
          "const probesPath = process.env.FAKE_CODEX_PROBES;",
          "const rewritesPath = process.env.FAKE_CODEX_REWRITES;",
          "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
          'rl.on("line", (line) => {',
          "  if (!line.trim()) return;",
          "  let msg;",
          "  try { msg = JSON.parse(line); } catch { return; }",
          "  if (msg.id === undefined) return;",
          '  const send = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");',
          '  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
          '  if (msg.method === "initialize") {',
          '    send({ codexHome: process.env.CODEX_HOME || "/tmp", platformFamily: "unix", platformOs: "macos", userAgent: "codex/0.179.0" });',
          '  } else if (msg.method === "account/read") {',
          '    fs.appendFileSync(probesPath, "1\\n");',
          "    if (state.rewriteAuthOnRead) {",
          '      fs.appendFileSync(rewritesPath, "1\\n");',
          '      const count = fs.readFileSync(rewritesPath, "utf8").split("\\n").filter(Boolean).length;',
          "      const targetBytes = 100 + count * 32;",
          '      const prefix = JSON.stringify({ refreshed: count }) + "\\n";',
          '      const payload = prefix + " ".repeat(Math.max(0, targetBytes - prefix.length));',
          "      const staged = path.join(process.env.CODEX_HOME, `auth.self.${count}.tmp`);",
          "      fs.writeFileSync(staged, payload);",
          '      fs.renameSync(staged, path.join(process.env.CODEX_HOME, "auth.json"));',
          "    }",
          "    send({",
          '      account: state.email ? { type: "chatgpt", email: state.email, planType: "pro" } : null,',
          "      requiresOpenaiAuth: true,",
          "    });",
          '  } else if (msg.method === "model/list") {',
          "    send({ data: [], nextCursor: null });",
          '  } else if (msg.method === "skills/list") {',
          "    send({ data: [] });",
          '  } else if (msg.method === "config/read") {',
          "    send({ config: {}, origins: {} });",
          '  } else if (msg.method === "account/rateLimits/read") {',
          "    send({",
          "      rateLimits: {",
          '        limitId: "codex",',
          "        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 2000000000 },",
          "      },",
          "      rateLimitsByLimitId: null,",
          "      rateLimitResetCredits: null,",
          "      ordinaryUsageAllowed: true,",
          "    });",
          "  } else {",
          "    send({});",
          "  }",
          "});",
          "",
        ].join("\n"),
      );
      yield* realFs.chmod(fakeCodex, 0o755);

      const writeState = (email: string, rewriteAuthOnRead: boolean) =>
        realFs.writeFileString(statePath, JSON.stringify({ email, rewriteAuthOnRead }));
      let tempCounter = 0;
      const replaceAuth = (payload: string) =>
        Effect.gen(function* () {
          tempCounter += 1;
          const staged = NodePath.join(codexHome, `auth.${tempCounter}.tmp`);
          yield* realFs.writeFileString(staged, payload);
          yield* realFs.chmod(staged, 0o000);
          yield* realFs.rename(staged, authPath);
        });
      const probeCount = () =>
        realFs.readFileString(probesPath).pipe(
          Effect.map((content) => content.split("\n").filter(Boolean).length),
          Effect.orElseSucceed(() => 0),
        );

      yield* writeState("alice@example.test", false);
      yield* replaceAuth('{"token":"alice-initial"}');

      let secondRewriteStats = 0;
      const loopAbsorbed = Deferred.makeUnsafe<void>();
      const noReadAuthFs: FileSystem.FileSystem = {
        ...realFs,
        stat: (target) =>
          realFs.stat(target).pipe(
            Effect.tap((info) =>
              Effect.sync(() => {
                if (
                  NodePath.resolve(target) === authPath &&
                  Number(info.size) === SECOND_REWRITE_BYTES
                ) {
                  secondRewriteStats += 1;
                  // 1st stat is Check #2's post-onChange `after` read (absorbs self-write).
                  // 2nd stat is Check #3's `next` read triggered by Check #2's rewrite.
                  if (secondRewriteStats >= 2) {
                    Deferred.doneUnsafe(loopAbsorbed, Effect.void);
                  }
                }
              }),
            ),
          ),
        readFile: (target) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not read ${target}`)
            : realFs.readFile(target),
        readFileString: (target, encoding) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not read ${target}`)
            : realFs.readFileString(target, encoding),
        open: (target, options) =>
          NodePath.resolve(target) === authPath
            ? Effect.die(`CodexDriver must not open ${target}`)
            : realFs.open(target, options),
      };

      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-self-write-watch"),
        displayName: "Codex self-write watch",
        enabled: true,
        environment: [
          { name: "FAKE_CODEX_STATE", value: statePath, sensitive: false },
          { name: "FAKE_CODEX_PROBES", value: probesPath, sensitive: false },
          { name: "FAKE_CODEX_REWRITES", value: rewritesPath, sensitive: false },
        ],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: fakeCodex,
          homePath: codexHome,
        },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, noReadAuthFs),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
            ),
          ),
        ),
      );

      const initial = yield* instance.snapshot.refresh;
      expect(initial.auth.email).toBe("alice@example.test");

      const updates = yield* Queue.unbounded<typeof initial>();
      yield* instance.snapshot.streamChanges.pipe(
        Stream.runForEach((next) => Queue.offer(updates, next).pipe(Effect.asVoid)),
        Effect.forkScoped,
      );
      const waitForSnapshot = (
        predicate: (snapshot: typeof initial) => boolean,
      ): Effect.Effect<typeof initial> =>
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(updates);
            if (predicate(next)) return next;
          }
        }).pipe(Effect.timeout("15 seconds"), Effect.orDie);

      // Enable Codex rewriting auth.json during every `account/read` (401 recovery).
      const probesBefore = yield* probeCount();
      yield* writeState("alice@example.test", true);
      yield* replaceAuth('{"token":"external-trigger"}');

      // Check #1 and its single bounded retry (#2) run, then Check #3 observes the absorbed mark and stops.
      yield* Deferred.await(loopAbsorbed).pipe(Effect.timeout("15 seconds"), Effect.orDie);
      expect(yield* probeCount()).toBe(probesBefore + 2);

      // A real subsequent login still refreshes immediately.
      yield* writeState("dave@example.test", false);
      yield* replaceAuth('{"token":"dave-login"}');
      const nextLogin = yield* waitForSnapshot((snap) => snap.auth.email === "dave@example.test");
      expect(nextLogin.auth.status).toBe("authenticated");
      expect(yield* probeCount()).toBe(probesBefore + 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
