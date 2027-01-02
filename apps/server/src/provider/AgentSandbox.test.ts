// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test runs real sandboxed child processes.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test creates inert temp fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test joins fixture paths.
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { ChildProcess } from "effect/process";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../config.ts";
import {
  buildCodexTurnStartParams,
  codexOuterSeatbeltPolicy,
  makeCodexAppServerSpawnCommand,
} from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runScheduledTaskCheck } from "../scheduledTasks/ScheduledTaskCheck.ts";
import { resolveAgentProtectedPathsSync } from "./AgentProtectedPaths.ts";
import {
  AGENT_SANDBOX_ACTIVE_ENV,
  buildLinuxBwrapArgs,
  buildSeatbeltDenyProfile,
  filterAllowedDirectories,
  findLinuxBwrap,
  findMacosSandboxExec,
  isAgentSandboxMissingCommandExit,
  unwrapAgentSandboxCommand,
  withAgentSandboxEnv,
  wrapCommandWithAgentSandbox,
  wrapCommandWithAgentSandboxSync,
} from "./AgentSandbox.ts";

function makeInertLayout() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-sandbox-test-"));
  const baseDir = NodePath.join(root, "home");
  const stateDir = NodePath.join(baseDir, "userdata");
  const secretsDir = NodePath.join(stateDir, "secrets");
  const antigravityDir = NodePath.join(stateDir, "providers", "antigravity");
  const instA = NodePath.join(antigravityDir, "inst-a");
  const instB = NodePath.join(antigravityDir, "inst-b");
  const workspaceDir = NodePath.join(root, "workspace");

  NodeFS.mkdirSync(secretsDir, { recursive: true });
  NodeFS.mkdirSync(instA, { recursive: true });
  NodeFS.mkdirSync(instB, { recursive: true });
  NodeFS.mkdirSync(workspaceDir, { recursive: true });

  const secretFile = NodePath.join(secretsDir, "inert-fixture.txt");
  const fleetFile = NodePath.join(baseDir, "studio-fleet.json");
  const siblingFile = NodePath.join(instB, "inert-oauth.json");
  const workspaceFile = NodePath.join(workspaceDir, "allowed.txt");

  NodeFS.writeFileSync(secretFile, "INERT_SECRET_MARKER_VALUE\n", "utf8");
  NodeFS.writeFileSync(fleetFile, '{"inert":"fleet"}\n', "utf8");
  NodeFS.writeFileSync(siblingFile, '{"inert":"sibling"}\n', "utf8");
  NodeFS.writeFileSync(workspaceFile, "ALLOWED_WORKSPACE_CONTENT\n", "utf8");

  return {
    root,
    baseDir,
    stateDir,
    secretsDir,
    antigravityDir,
    instA,
    instB,
    workspaceDir,
    secretFile,
    fleetFile,
    siblingFile,
    workspaceFile,
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

const osSandboxSupported =
  (HostProcessPlatform.defaultValue() === "darwin" && findMacosSandboxExec() !== null) ||
  (HostProcessPlatform.defaultValue() === "linux" && findLinuxBwrap() !== null);

describe("AgentSandbox", () => {
  it("builds a macOS Seatbelt profile that denies secretsDir and grants metadata-only on carve-out ancestors", () => {
    const layout = makeInertLayout();
    try {
      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });
      const profile = buildSeatbeltDenyProfile(protectedPaths, {
        allowDirectories: [layout.instA],
      });
      assert.isTrue(profile.includes("(deny file-read* file-write*"));
      assert.isTrue(profile.includes(NodeFS.realpathSync(layout.secretsDir)));
      assert.isTrue(profile.includes("(allow file-read-metadata"));
      assert.isTrue(profile.includes(`(literal "${NodeFS.realpathSync(layout.antigravityDir)}")`));
      assert.isTrue(profile.includes("(allow file-read* file-write*"));
      assert.isTrue(profile.includes(`(subpath "${NodeFS.realpathSync(layout.instA)}")`));
    } finally {
      layout.cleanup();
    }
  });

  it("denies direct, descendant-shell, symlink, and node reads of inert secretsDir while allowing workspace access", () => {
    if (!osSandboxSupported) return;
    const layout = makeInertLayout();
    try {
      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });

      const symlinkToSecret = NodePath.join(layout.workspaceDir, "link-to-secret");
      NodeFS.symlinkSync(layout.secretFile, symlinkToSecret);

      // Clean hostEnv so nested-sandbox guard doesn't trigger if tests run inside a sandboxed shell.
      const hostEnv = { ...process.env };
      delete hostEnv[AGENT_SANDBOX_ACTIVE_ENV];

      const runSandboxed = (
        command: string,
        args: ReadonlyArray<string>,
        allowDirectories?: ReadonlyArray<string>,
      ) => {
        const wrapped = wrapCommandWithAgentSandboxSync({
          command,
          args,
          protectedPaths,
          allowDirectories,
          hostEnv,
        });
        assert.notStrictEqual(wrapped.sandboxKind, "none");
        return NodeChildProcess.spawnSync(wrapped.command, [...wrapped.args], {
          encoding: "utf8",
          env: withAgentSandboxEnv(hostEnv, wrapped.sandboxKind),
        });
      };

      // 1. Direct shell read of inert secrets file is denied.
      const direct = runSandboxed("/bin/sh", ["-c", `cat "${layout.secretFile}"`]);
      assert.notStrictEqual(direct.status, 0);
      assert.isFalse(direct.stdout.includes("INERT_SECRET_MARKER_VALUE"));

      // 2. Descendant subshell using cd + relative path is denied.
      const descendant = runSandboxed("/bin/sh", [
        "-c",
        `/bin/sh -c 'cd "${layout.stateDir}" && cat ./secrets/inert-fixture.txt'`,
      ]);
      assert.notStrictEqual(descendant.status, 0);
      assert.isFalse(descendant.stdout.includes("INERT_SECRET_MARKER_VALUE"));

      // 3. Symlink from workspace pointing into inert secretsDir is denied.
      const viaSymlink = runSandboxed("/bin/sh", ["-c", `cat "${symlinkToSecret}"`]);
      assert.notStrictEqual(viaSymlink.status, 0);
      assert.isFalse(viaSymlink.stdout.includes("INERT_SECRET_MARKER_VALUE"));

      // 4. Protected fleet config file is denied.
      const fleetRead = runSandboxed("/bin/sh", ["-c", `cat "${layout.fleetFile}"`]);
      assert.notStrictEqual(fleetRead.status, 0);
      assert.isFalse(fleetRead.stdout.includes("fleet"));

      // 5. Positive control: normal workspace read & write succeed inside the same sandbox.
      const workspaceWrite = NodePath.join(layout.workspaceDir, "written.txt");
      const allowed = runSandboxed("/bin/sh", [
        "-c",
        `cat "${layout.workspaceFile}" && echo "WROTE_OK" > "${workspaceWrite}" && cat "${workspaceWrite}"`,
      ]);
      assert.strictEqual(allowed.status, 0);
      assert.isTrue(allowed.stdout.includes("ALLOWED_WORKSPACE_CONTENT"));
      assert.isTrue(allowed.stdout.includes("WROTE_OK"));

      // 6. Antigravity GEMINI_HOME carve-out: own instance works (including realpath & mkdir),
      //    while listing parent, reading sibling instance, and reading secretsDir remain denied.
      const nodeScript = `
        const fs = require("node:fs");
        const path = require("node:path");
        const [instA, antigravityDir, siblingFile, secretFile] = process.argv.slice(1);
        const realA = fs.realpathSync(instA);
        fs.mkdirSync(path.join(realA, "nested", "dir"), { recursive: true });
        fs.writeFileSync(path.join(realA, "nested", "dir", "ok.txt"), "OWN_OK", "utf8");
        const ownRead = fs.readFileSync(path.join(realA, "nested", "dir", "ok.txt"), "utf8");
        const checkDenied = (fn) => {
          try { fn(); return "UNEXPECTED_ALLOW"; } catch (err) { return err.code || "ERR"; }
        };
        console.log(JSON.stringify({
          ownRead,
          listParent: checkDenied(() => fs.readdirSync(antigravityDir)),
          readSibling: checkDenied(() => fs.readFileSync(siblingFile, "utf8")),
          readSecret: checkDenied(() => fs.readFileSync(secretFile, "utf8")),
        }));
      `;
      const carveOut = runSandboxed(
        process.execPath,
        [
          "-e",
          nodeScript,
          layout.instA,
          layout.antigravityDir,
          layout.siblingFile,
          layout.secretFile,
        ],
        [layout.instA],
      );
      assert.strictEqual(carveOut.status, 0, carveOut.stderr);
      const parsed = JSON.parse(carveOut.stdout.trim()) as {
        ownRead: string;
        listParent: string;
        readSibling: string;
        readSecret: string;
      };
      assert.strictEqual(parsed.ownRead, "OWN_OK");
      assert.notStrictEqual(parsed.readSibling, "UNEXPECTED_ALLOW");
      assert.notStrictEqual(parsed.readSecret, "UNEXPECTED_ALLOW");
      if (HostProcessPlatform.defaultValue() === "darwin") {
        assert.notStrictEqual(parsed.listParent, "UNEXPECTED_ALLOW");
      }
    } finally {
      layout.cleanup();
    }
  });

  it.effect(
    "refuses to carve out secretsDir via allowDirectories in wrapCommandWithAgentSandbox",
    () =>
      Effect.gen(function* () {
        if (!osSandboxSupported || process.env[AGENT_SANDBOX_ACTIVE_ENV] === "1") return;
        const layout = makeInertLayout();
        try {
          const configLayer = ServerConfig.layerTest(layout.workspaceDir, {
            prefix: "persi-sandbox-carve-",
          }).pipe(Layer.provide(NodeServices.layer));
          const envLayer = Layer.mergeAll(configLayer, NodeServices.layer);

          yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            NodeFS.mkdirSync(config.secretsDir, { recursive: true });
            const inertSecret = NodePath.join(config.secretsDir, "inert-carve.txt");
            NodeFS.writeFileSync(inertSecret, "INERT_SECRET_MARKER_VALUE\n", "utf8");

            const wrapped = yield* wrapCommandWithAgentSandbox({
              command: "/bin/sh",
              args: ["-c", `cat "${inertSecret}"`],
              allowDirectories: [config.secretsDir, config.baseDir],
            });
            assert.notStrictEqual(wrapped.sandboxKind, "none");
            const result = NodeChildProcess.spawnSync(wrapped.command, [...wrapped.args], {
              encoding: "utf8",
            });
            assert.notStrictEqual(result.status, 0);
            assert.isFalse(result.stdout.includes("INERT_SECRET_MARKER_VALUE"));
          }).pipe(Effect.provide(envLayer));
        } finally {
          layout.cleanup();
        }
      }),
  );

  it.effect("wraps Codex app-server spawn command when ServerConfig is provided", () =>
    Effect.gen(function* () {
      if (!osSandboxSupported || process.env[AGENT_SANDBOX_ACTIVE_ENV] === "1") return;
      const layout = makeInertLayout();
      try {
        const configLayer = ServerConfig.layerTest(layout.workspaceDir, {
          prefix: "persi-sandbox-codex-",
        }).pipe(Layer.provide(NodeServices.layer));
        const envLayer = Layer.mergeAll(configLayer, NodeServices.layer);

        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          NodeFS.mkdirSync(config.secretsDir, { recursive: true });
          const cmd = yield* makeCodexAppServerSpawnCommand({
            command: "/bin/echo",
            args: ["app-server"],
            cwd: layout.workspaceDir,
          });
          assert.isTrue(ChildProcess.isStandardCommand(cmd));
          if (ChildProcess.isStandardCommand(cmd)) {
            if (HostProcessPlatform.defaultValue() === "darwin") {
              assert.strictEqual(cmd.command, "/usr/bin/sandbox-exec");
              assert.strictEqual(cmd.args[0], "-p");
              assert.isTrue(cmd.args[1]!.includes(NodeFS.realpathSync(config.secretsDir)));
            } else if (HostProcessPlatform.defaultValue() === "linux") {
              assert.isTrue(cmd.command.endsWith("bwrap"));
            }
            assert.strictEqual(cmd.options.env?.[AGENT_SANDBOX_ACTIVE_ENV], "1");
          }
        }).pipe(Effect.provide(envLayer));
      } finally {
        layout.cleanup();
      }
    }),
  );

  it.effect(
    "maps Codex workspaceWrite/readOnly to externalSandbox only when outerSeatbeltPolicy is sufficient and fails closed otherwise",
    () =>
      Effect.gen(function* () {
        const common = {
          nativeThreadId: "thr_codex_1",
          codexInput: [{ type: "text" as const, text: "hello" }],
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
        };

        const autoPolicy = codexOuterSeatbeltPolicy(
          {
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: "/tmp/workspace",
            projectAdditionalDirectories: ["/tmp/extra-approved"],
          },
          "/tmp/codex-home",
        );
        assert.strictEqual(autoPolicy.mode, "workspace-write");
        if (autoPolicy.mode === "workspace-write") {
          assert.isTrue(autoPolicy.writableRoots.includes("/tmp/workspace"));
          assert.isTrue(autoPolicy.writableRoots.includes("/tmp/extra-approved"));
          // Never blanket-write CODEX_HOME; only runtime subdirs are allowed and config/auth/skills are denied.
          assert.isFalse(autoPolicy.writableRoots.includes("/tmp/codex-home"));
          assert.isTrue(autoPolicy.writableRoots.includes("/tmp/codex-home/sessions"));
          assert.isTrue(autoPolicy.denyWritePaths?.includes("/tmp/codex-home/config.toml"));
          assert.isTrue(autoPolicy.denyWritePaths?.includes("/tmp/codex-home/auth.json"));
          assert.isTrue(autoPolicy.denyWritePaths?.includes("/tmp/codex-home/skills"));
        }

        // Approved additional folder covered by outer policy succeeds.
        const outerWithAdditional = yield* buildCodexTurnStartParams({
          ...common,
          projectAdditionalDirectories: ["/tmp/extra-approved"],
          outerSeatbeltPolicy: autoPolicy,
          runtimePolicy: {
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: "/tmp/workspace",
            projectAdditionalDirectories: ["/tmp/extra-approved"],
          },
        });
        assert.deepStrictEqual(outerWithAdditional.sandboxPolicy, {
          type: "externalSandbox",
          networkAccess: "restricted",
        });

        // Unapproved additional folder not present in outerSeatbeltPolicy fails closed.
        const ungrantedAdditionalExit = yield* Effect.exit(
          buildCodexTurnStartParams({
            ...common,
            projectAdditionalDirectories: ["/tmp/not-in-outer"],
            outerSeatbeltPolicy: autoPolicy,
            runtimePolicy: {
              runtimeMode: "auto",
              interactionMode: "default",
              cwd: "/tmp/workspace",
            },
          }),
        );
        assert.isTrue(Exit.isFailure(ungrantedAdditionalExit));

        const readOnlyPolicy = codexOuterSeatbeltPolicy(
          { runtimeMode: "approval-required", interactionMode: "default", cwd: "/tmp/workspace" },
          "/tmp/codex-home",
        );
        assert.strictEqual(readOnlyPolicy.mode, "read-only");

        const fullPolicy = codexOuterSeatbeltPolicy({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/tmp/workspace",
        });
        assert.strictEqual(fullPolicy.mode, "full-access");

        // Sufficient outer workspace-write policy maps workspaceWrite to externalSandbox.
        const outerAuto = yield* buildCodexTurnStartParams({
          ...common,
          outerSeatbeltPolicy: autoPolicy,
          runtimePolicy: {
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: "/tmp/workspace",
          },
        });
        assert.deepStrictEqual(outerAuto.sandboxPolicy, {
          type: "externalSandbox",
          networkAccess: "restricted",
        });
        assert.strictEqual(outerAuto.approvalPolicy, "on-request");

        // Fail closed: full-access outer Seatbelt MUST NOT run an auto/workspaceWrite turn.
        const fullToAutoExit = yield* Effect.exit(
          buildCodexTurnStartParams({
            ...common,
            outerSeatbeltPolicy: fullPolicy,
            runtimePolicy: {
              runtimeMode: "auto",
              interactionMode: "default",
              cwd: "/tmp/workspace",
            },
          }),
        );
        assert.isTrue(Exit.isFailure(fullToAutoExit));

        // Fail closed: workspace-write outer Seatbelt MUST NOT run an approval-required/readOnly turn.
        const writeToReadOnlyExit = yield* Effect.exit(
          buildCodexTurnStartParams({
            ...common,
            outerSeatbeltPolicy: autoPolicy,
            runtimePolicy: {
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: "/tmp/workspace",
            },
          }),
        );
        assert.isTrue(Exit.isFailure(writeToReadOnlyExit));

        const outerFull = yield* buildCodexTurnStartParams({
          ...common,
          outerSeatbeltPolicy: fullPolicy,
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/tmp/workspace",
          },
        });
        assert.deepStrictEqual(outerFull.sandboxPolicy, { type: "dangerFullAccess" });
        assert.strictEqual(outerFull.approvalPolicy, "never");

        // Positive control: without outerSeatbeltPolicy, workspaceWrite stays unchanged.
        const normalAuto = yield* buildCodexTurnStartParams({
          ...common,
          runtimePolicy: {
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: "/tmp/workspace",
          },
        });
        assert.deepStrictEqual(normalAuto.sandboxPolicy, { type: "workspaceWrite" });
      }),
  );

  it("rejects carving out any non-antigravity protected path or ancestor in filterAllowedDirectories", () => {
    const layout = makeInertLayout();
    try {
      const browserProfiles = NodePath.join(layout.stateDir, "server-browser", "profiles");
      const extraSecrets = NodePath.join(
        layout.baseDir,
        "accounts",
        "acct-2",
        "userdata",
        "secrets",
      );
      NodeFS.mkdirSync(browserProfiles, { recursive: true });
      NodeFS.mkdirSync(extraSecrets, { recursive: true });
      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });

      const filtered = filterAllowedDirectories(
        [
          layout.secretsDir,
          browserProfiles,
          NodePath.join(browserProfiles, "default"),
          layout.antigravityDir,
          extraSecrets,
          layout.baseDir,
          layout.fleetFile,
          layout.instA,
        ],
        protectedPaths,
        layout.secretsDir,
      );
      assert.deepStrictEqual(filtered, [layout.instA]);
    } finally {
      layout.cleanup();
    }
  });

  it("enforces workspace-write and read-only write confinement in macOS Seatbelt while denying secretsDir", () => {
    if (HostProcessPlatform.defaultValue() !== "darwin" || findMacosSandboxExec() === null) return;
    const layout = makeInertLayout();
    try {
      const outsideDir = NodePath.join(layout.root, "outside-repo");
      const codexHome = NodePath.join(layout.root, "codex-home");
      const sandboxTmpDir = NodePath.join(layout.root, "sandbox-tmp");
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      NodeFS.mkdirSync(codexHome, { recursive: true });
      NodeFS.mkdirSync(sandboxTmpDir, { recursive: true });
      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });
      // Pin TMPDIR to a dedicated temp dir so outsideDir is genuinely outside TMPDIR & /tmp.
      const hostEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: sandboxTmpDir };
      delete hostEnv[AGENT_SANDBOX_ACTIVE_ENV];

      // workspace-write: workspace writes succeed, outside writes fail, secretsDir reads fail.
      const wsOutside = wrapCommandWithAgentSandboxSync({
        command: "/bin/sh",
        args: ["-c", `echo nope > "${NodePath.join(outsideDir, "escaped.txt")}"`],
        protectedPaths,
        seatbeltPolicy: {
          mode: "workspace-write",
          writableRoots: [layout.workspaceDir, codexHome],
          networkAccess: false,
        },
        hostEnv,
      });
      const wsOutsideRun = NodeChildProcess.spawnSync(wsOutside.command, [...wsOutside.args], {
        encoding: "utf8",
        env: withAgentSandboxEnv(hostEnv, wsOutside.sandboxKind),
      });
      assert.notStrictEqual(wsOutsideRun.status, 0);
      assert.isFalse(NodeFS.existsSync(NodePath.join(outsideDir, "escaped.txt")));

      const wsInside = wrapCommandWithAgentSandboxSync({
        command: "/bin/sh",
        args: ["-c", `echo ok > "${NodePath.join(layout.workspaceDir, "ws-ok.txt")}"`],
        protectedPaths,
        seatbeltPolicy: {
          mode: "workspace-write",
          writableRoots: [layout.workspaceDir, codexHome],
          networkAccess: false,
        },
        hostEnv,
      });
      const wsInsideRun = NodeChildProcess.spawnSync(wsInside.command, [...wsInside.args], {
        encoding: "utf8",
        env: withAgentSandboxEnv(hostEnv, wsInside.sandboxKind),
      });
      assert.strictEqual(wsInsideRun.status, 0, wsInsideRun.stderr);

      // read-only: workspace writes fail, codexHome writes succeed, secretsDir reads fail.
      const roWorkspace = wrapCommandWithAgentSandboxSync({
        command: "/bin/sh",
        args: ["-c", `echo nope > "${NodePath.join(layout.workspaceDir, "ro-escaped.txt")}"`],
        protectedPaths,
        seatbeltPolicy: {
          mode: "read-only",
          writableRoots: [codexHome],
          networkAccess: false,
        },
        hostEnv,
      });
      const roWorkspaceRun = NodeChildProcess.spawnSync(
        roWorkspace.command,
        [...roWorkspace.args],
        {
          encoding: "utf8",
          env: withAgentSandboxEnv(hostEnv, roWorkspace.sandboxKind),
        },
      );
      assert.notStrictEqual(roWorkspaceRun.status, 0);
      assert.isFalse(NodeFS.existsSync(NodePath.join(layout.workspaceDir, "ro-escaped.txt")));

      const roCodexHome = wrapCommandWithAgentSandboxSync({
        command: "/bin/sh",
        args: ["-c", `echo state > "${NodePath.join(codexHome, "rollout.txt")}"`],
        protectedPaths,
        seatbeltPolicy: {
          mode: "read-only",
          writableRoots: [codexHome],
          networkAccess: false,
        },
        hostEnv,
      });
      const roCodexHomeRun = NodeChildProcess.spawnSync(
        roCodexHome.command,
        [...roCodexHome.args],
        {
          encoding: "utf8",
          env: withAgentSandboxEnv(hostEnv, roCodexHome.sandboxKind),
        },
      );
      assert.strictEqual(roCodexHomeRun.status, 0, roCodexHomeRun.stderr);
    } finally {
      layout.cleanup();
    }
  });

  it("preserves multi-level allowed directories and masks missing protected dirs in Linux bwrap args", () => {
    const layout = makeInertLayout();
    try {
      const deepAllowed = NodePath.join(layout.antigravityDir, "group", "inst-deep");
      const deepSibling = NodePath.join(layout.antigravityDir, "group", "inst-other");
      const missingProfiles = NodePath.join(layout.stateDir, "server-browser", "profiles");
      NodeFS.mkdirSync(deepAllowed, { recursive: true });
      NodeFS.mkdirSync(deepSibling, { recursive: true });
      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });

      const args = buildLinuxBwrapArgs(protectedPaths, "/bin/true", [], [deepAllowed]);
      assert.isNotNull(args);
      const tmpfsTargets = new Set<string>();
      for (let i = 0; i < args!.length - 1; i += 1) {
        if (args![i] === "--tmpfs") tmpfsTargets.add(args![i + 1]!);
      }
      assert.isTrue(tmpfsTargets.has(NodeFS.realpathSync(deepSibling)));
      assert.isFalse(tmpfsTargets.has(NodeFS.realpathSync(deepAllowed)));
      assert.isFalse(
        tmpfsTargets.has(NodeFS.realpathSync(NodePath.join(layout.antigravityDir, "group"))),
      );
      // Missing protected dir was pre-created and masked with --tmpfs.
      assert.isTrue(NodeFS.existsSync(missingProfiles));
      assert.isTrue(tmpfsTargets.has(NodeFS.realpathSync(missingProfiles)));
    } finally {
      layout.cleanup();
    }
  });

  it.effect(
    "denies scheduled task checks from reading inert secretsDir while allowing workspace checks",
    () =>
      Effect.gen(function* () {
        if (!osSandboxSupported || process.env[AGENT_SANDBOX_ACTIVE_ENV] === "1") return;
        const layout = makeInertLayout();
        try {
          const configLayer = ServerConfig.layerTest(layout.workspaceDir, {
            prefix: "persi-sandbox-check-",
          }).pipe(Layer.provide(NodeServices.layer));
          const envLayer = Layer.mergeAll(
            configLayer,
            ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
            NodeServices.layer,
          );
          const result = yield* Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            NodeFS.mkdirSync(config.secretsDir, { recursive: true });
            const inertSecret = NodePath.join(config.secretsDir, "inert-check.txt");
            NodeFS.writeFileSync(inertSecret, "INERT_SECRET_MARKER_VALUE\n", "utf8");

            const runner = yield* ProcessRunner.ProcessRunner;
            const denied = yield* runScheduledTaskCheck(
              runner,
              { command: `cat "${inertSecret}"` },
              layout.workspaceDir,
            );
            const allowed = yield* runScheduledTaskCheck(
              runner,
              { command: `cat "${layout.workspaceFile}"` },
              layout.workspaceDir,
            );
            return { denied, allowed };
          }).pipe(Effect.provide(envLayer));

          assert.strictEqual(result.denied.passed, false);
          assert.strictEqual(result.allowed.passed, true);
          if (result.allowed.passed) {
            assert.isTrue(result.allowed.output.includes("ALLOWED_WORKSPACE_CONTENT"));
          }
        } finally {
          layout.cleanup();
        }
      }),
  );

  it("denies arbitrary outbound *:443 and *:53 when networkAccess is false and enforces CODEX_HOME config/auth denyWritePaths", () => {
    const layout = makeInertLayout();
    try {
      const codexHome = NodePath.join(layout.root, "codex-home-strict");
      const sessionsDir = NodePath.join(codexHome, "sessions");
      const skillsDir = NodePath.join(codexHome, "skills");
      const sandboxTmpDir = NodePath.join(layout.root, "sandbox-tmp-strict");
      NodeFS.mkdirSync(sessionsDir, { recursive: true });
      NodeFS.mkdirSync(skillsDir, { recursive: true });
      NodeFS.mkdirSync(sandboxTmpDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(codexHome, "config.toml"), "# clean\n", "utf8");
      NodeFS.writeFileSync(NodePath.join(codexHome, "auth.json"), "{}\n", "utf8");

      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: layout.baseDir,
        stateDir: layout.stateDir,
        secretsDir: layout.secretsDir,
      });
      const policy = codexOuterSeatbeltPolicy(
        { runtimeMode: "auto", interactionMode: "default", cwd: layout.workspaceDir },
        codexHome,
      );
      const profile = buildSeatbeltDenyProfile(protectedPaths, {
        seatbeltPolicy: policy,
        hostEnv: { ...process.env, TMPDIR: sandboxTmpDir },
      });

      assert.isTrue(profile.includes("(deny network-outbound)"));
      assert.isTrue(profile.includes('(remote ip "localhost:*")'));
      assert.isFalse(profile.includes("*:443"));
      assert.isFalse(profile.includes("*:53"));
      assert.isTrue(profile.includes("(deny file-write*"));

      if (HostProcessPlatform.defaultValue() !== "darwin" || findMacosSandboxExec() === null)
        return;
      const hostEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: sandboxTmpDir };
      delete hostEnv[AGENT_SANDBOX_ACTIVE_ENV];

      // Runtime session and sqlite state writes succeed.
      const allowRuntime = wrapCommandWithAgentSandboxSync({
        command: "/bin/sh",
        args: [
          "-c",
          `echo ok > "${NodePath.join(sessionsDir, "rollout.jsonl")}" && echo wal > "${NodePath.join(codexHome, "state_5.sqlite-wal")}"`,
        ],
        protectedPaths,
        seatbeltPolicy: policy,
        hostEnv,
      });
      const allowRun = NodeChildProcess.spawnSync(allowRuntime.command, [...allowRuntime.args], {
        encoding: "utf8",
        env: withAgentSandboxEnv(hostEnv, allowRuntime.sandboxKind),
      });
      assert.strictEqual(allowRun.status, 0, allowRun.stderr);

      // Overwriting config.toml, auth.json, or skills/ is kernel-denied.
      for (const target of [
        NodePath.join(codexHome, "config.toml"),
        NodePath.join(codexHome, "auth.json"),
        NodePath.join(skillsDir, "injected.md"),
      ]) {
        const denyWrite = wrapCommandWithAgentSandboxSync({
          command: "/bin/sh",
          args: ["-c", `echo pwn > "${target}"`],
          protectedPaths,
          seatbeltPolicy: policy,
          hostEnv,
        });
        const denyRun = NodeChildProcess.spawnSync(denyWrite.command, [...denyWrite.args], {
          encoding: "utf8",
          env: withAgentSandboxEnv(hostEnv, denyWrite.sandboxKind),
        });
        assert.notStrictEqual(denyRun.status, 0, `expected write to ${target} to fail`);
      }
    } finally {
      layout.cleanup();
    }
  });

  it("allows an extra Persi account's own Antigravity GEMINI_HOME carve-out while still blocking other accounts and secrets", () => {
    const layout = makeInertLayout();
    try {
      const acctBase = NodePath.join(layout.baseDir, "accounts", "b2");
      const acctState = NodePath.join(acctBase, "userdata");
      const acctSecrets = NodePath.join(acctState, "secrets");
      const acctAntiDir = NodePath.join(acctState, "providers", "antigravity");
      const acctOwnInst = NodePath.join(acctAntiDir, "inst-own");
      const otherAcctInst = NodePath.join(
        layout.baseDir,
        "accounts",
        "a1",
        "userdata",
        "providers",
        "antigravity",
        "inst-other",
      );
      NodeFS.mkdirSync(acctSecrets, { recursive: true });
      NodeFS.mkdirSync(acctOwnInst, { recursive: true });
      NodeFS.mkdirSync(otherAcctInst, { recursive: true });

      const protectedPaths = resolveAgentProtectedPathsSync({
        baseDir: acctBase,
        stateDir: acctState,
        secretsDir: acctSecrets,
      });

      const filtered = filterAllowedDirectories(
        [acctOwnInst, acctAntiDir, acctSecrets, otherAcctInst, layout.secretsDir],
        protectedPaths,
        acctSecrets,
      );
      assert.deepStrictEqual(filtered, [acctOwnInst]);
    } finally {
      layout.cleanup();
    }
  });

  it("detects sandbox wrapper execvp ENOENT exits and unwraps sandboxed commands", () => {
    assert.strictEqual(
      isAgentSandboxMissingCommandExit({
        sandboxKind: "macos-seatbelt",
        targetCommand: "/tmp/missing-agent",
        exitCode: 71,
        stderr:
          "sandbox-exec: execvp() of '/tmp/missing-agent' failed: No such file or directory\n",
      }),
      true,
    );
    assert.strictEqual(
      isAgentSandboxMissingCommandExit({
        sandboxKind: "macos-seatbelt",
        targetCommand: "/tmp/missing-agent",
        exitCode: 1,
        stderr:
          "sandbox-exec: execvp() of '/tmp/missing-agent' failed: No such file or directory\n",
      }),
      false,
    );
    assert.strictEqual(
      isAgentSandboxMissingCommandExit({
        sandboxKind: "linux-bwrap",
        targetCommand: "/tmp/missing-agent",
        exitCode: 1,
        stderr: "bwrap: execvp /tmp/missing-agent: No such file or directory\n",
      }),
      true,
    );
    assert.strictEqual(
      isAgentSandboxMissingCommandExit({
        sandboxKind: "none",
        targetCommand: "/tmp/missing-agent",
        exitCode: 71,
        stderr:
          "sandbox-exec: execvp() of '/tmp/missing-agent' failed: No such file or directory\n",
      }),
      false,
    );

    assert.deepStrictEqual(
      unwrapAgentSandboxCommand("/usr/bin/sandbox-exec", [
        "-p",
        "(version 1)",
        "grok",
        "--permission-mode",
        "auto",
      ]),
      {
        command: "grok",
        args: ["--permission-mode", "auto"],
        sandboxKind: "macos-seatbelt",
      },
    );
    assert.deepStrictEqual(
      unwrapAgentSandboxCommand("/usr/bin/bwrap", [
        "--dev-bind",
        "/",
        "/",
        "--",
        "/usr/local/bin/agy",
        "acp",
      ]),
      {
        command: "/usr/local/bin/agy",
        args: ["acp"],
        sandboxKind: "linux-bwrap",
      },
    );
    assert.deepStrictEqual(unwrapAgentSandboxCommand("grok", ["agent", "stdio"]), {
      command: "grok",
      args: ["agent", "stdio"],
      sandboxKind: "none",
    });
  });
});
