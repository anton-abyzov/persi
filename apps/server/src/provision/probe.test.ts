// @effect-diagnostics nodeBuiltinImport:off -- Uses scratch temp dirs and fake CLI scripts to test real stat/exec behavior.
// @effect-diagnostics globalDate:off -- ProvisionHost.now is a plain Date clock.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { Ctx } from "./context.ts";
import { makeNodeProvisionHost, type ExecResult, type ProvisionHost } from "./host.ts";
import { probeClaudeSignedIn, probeCodexSignedIn, probeProviders } from "./probe.ts";

type Answer =
  | ExecResult
  | ((
      args: ReadonlyArray<string>,
      env?: Readonly<Record<string, string | undefined>>,
    ) => ExecResult);

interface FakeProbeHost extends ProvisionHost {
  readonly files: Map<string, string>;
  readonly answers: Map<string, Answer>;
  readonly calls: Array<{
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
  }>;
  readonly reads: string[];
  readonly fileSizeChecks: string[];
}

function makeFakeHost(
  options: {
    readonly platform?: "darwin" | "linux";
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): FakeProbeHost {
  const platform = options.platform ?? "darwin";
  const home = platform === "darwin" ? "/Users/ada" : "/home/ada";
  const files = new Map<string, string>();
  const answers = new Map<string, Answer>();
  const calls: FakeProbeHost["calls"] = [];
  const reads: string[] = [];
  const fileSizeChecks: string[] = [];

  return {
    files,
    answers,
    calls,
    reads,
    fileSizeChecks,
    platform,
    arch: platform === "darwin" ? "arm64" : "x64",
    home,
    user: "ada",
    uid: 501,
    env: options.env ?? { PATH: "/usr/bin:/bin" },
    interactive: false,
    exec: async (command, args, execOptions) => {
      calls.push({ command, args, ...(execOptions?.env ? { env: execOptions.env } : {}) });
      const key = `${command} ${args.join(" ")}`;
      const answer = answers.get(key) ?? answers.get(command);
      if (answer) return typeof answer === "function" ? answer(args, execOptions?.env) : answer;
      return { code: 127, stdout: "", stderr: `${command}: not found` };
    },
    readText: async (path) => {
      reads.push(path);
      return files.get(path) ?? null;
    },
    listDir: async () => [],
    writeText: async () => {},
    appendText: async () => {},
    exists: async (path) => files.has(path),
    fileSize: async (path) => {
      fileSizeChecks.push(path);
      const value = files.get(path);
      return value === undefined ? null : Buffer.byteLength(value, "utf8");
    },
    isExecutable: async () => false,
    readLink: async () => null,
    realPath: async (path) => path,
    mkdirp: async () => {},
    remove: async () => {},
    rename: async () => {},
    symlink: async () => {},
    chmod: async () => {},
    download: async () => {},
    downloadSigned: async () => {},
    fetchText: async () => ({ ok: false, status: 404, text: "" }),
    sha256File: async () => "0".repeat(64),
    sha256Text: () => "0".repeat(64),
    which: async () => null,
    now: () => new Date(Date.UTC(2026, 11, 27, 12)),
  };
}

function makeCtx(host: ProvisionHost): Ctx {
  return {
    host,
    key: host.platform === "darwin" ? "darwin-arm64" : "linux-x64",
    target: {
      platform: host.platform,
      arch: host.arch,
      osId: host.platform === "darwin" ? "macos" : "ubuntu",
      osVersion: host.platform === "darwin" ? "15.4" : "24.04",
      prettyName: host.platform === "darwin" ? "macOS 15.4" : "Ubuntu 24.04",
      libc: host.platform === "darwin" ? "darwin" : "glibc",
      init: host.platform === "darwin" ? "launchd" : "systemd",
      supported: true,
      key: host.platform === "darwin" ? "darwin-arm64" : "linux-x64",
      reason: null,
      nearest: null,
      distro: null,
      codename: null,
    },
    paths: {
      home: `${host.home}/.specwithcode`,
      homeSource: "test",
      binDir: `${host.home}/.local/bin`,
      provisionDir: `${host.home}/.specwithcode/provision`,
      statePath: `${host.home}/.specwithcode/provision/state.json`,
      lockPath: `${host.home}/.specwithcode/provision/run.lock`,
      downloads: `${host.home}/.specwithcode/provision/downloads`,
      unitPath: `${host.home}/.config/systemd/user/studio.service`,
      plistPath: `${host.home}/Library/LaunchAgents/com.specweave.studio.plist`,
    },
    options: {
      dryRun: true,
      resume: false,
      manifestVersion: "1.0.0",
      mode: "cli",
      loginShellPath: () => "/usr/bin:/bin",
      runtime: { version: "v22.20.0", execPath: "/usr/bin/node" },
    },
    wantedServer: "1.0.0",
    log: async () => {},
    emit: () => {},
  };
}

describe("probeClaudeSignedIn", () => {
  it("uses claude auth status exit code when the binary is present and never reads credentials or Keychain", async () => {
    const host = makeFakeHost({ platform: "darwin" });
    host.files.set(
      `${host.home}/.claude/.credentials.json`,
      '{"claudeAiOauth":{"accessToken":"x"}}',
    );
    host.answers.set("/usr/local/bin/claude auth status", {
      code: 0,
      stdout: '{"loggedIn":true}',
      stderr: "",
    });

    expect(
      await probeClaudeSignedIn(host, "/usr/local/bin/claude", "/usr/local/bin:/usr/bin"),
    ).toBe(true);
    expect(host.calls).toEqual([
      {
        command: "/usr/local/bin/claude",
        args: ["auth", "status"],
        env: {
          DISABLE_AUTOUPDATER: "1",
          NO_COLOR: "1",
          PATH: "/usr/local/bin:/usr/bin",
        },
      },
    ]);
    expect(host.reads).not.toContain(`${host.home}/.claude/.credentials.json`);
    expect(host.calls.some((call) => call.command === "security")).toBe(false);
  });

  it("reports signed out when claude auth status exits non-zero even if a stale credentials file exists", async () => {
    const host = makeFakeHost({ platform: "darwin" });
    host.files.set(`${host.home}/.claude/.credentials.json`, '{"stale":true}');
    host.answers.set("/usr/local/bin/claude auth status", {
      code: 1,
      stdout: '{"loggedIn":false}',
      stderr: "",
    });

    expect(
      await probeClaudeSignedIn(host, "/usr/local/bin/claude", "/usr/local/bin:/usr/bin"),
    ).toBe(false);
    expect(host.reads).not.toContain(`${host.home}/.claude/.credentials.json`);
    expect(host.fileSizeChecks).toEqual([]);
    expect(host.calls.some((call) => call.command === "security")).toBe(false);
  });

  it("reports unknown (null) when claude auth status times out or is killed (exit 128)", async () => {
    const host = makeFakeHost({ platform: "darwin" });
    host.files.set(`${host.home}/.claude/.credentials.json`, '{"nonEmpty":true}');
    host.answers.set("/usr/local/bin/claude auth status", {
      code: 128,
      stdout: "",
      stderr: "killed",
    });

    expect(
      await probeClaudeSignedIn(host, "/usr/local/bin/claude", "/usr/local/bin:/usr/bin"),
    ).toBeNull();
    expect(host.reads).not.toContain(`${host.home}/.claude/.credentials.json`);
    expect(host.fileSizeChecks).toEqual([]);
  });

  it("keeps the ANTHROPIC_API_KEY and apiKeyHelper branches unchanged", async () => {
    const envHost = makeFakeHost({
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "test-key" },
    });
    expect(await probeClaudeSignedIn(envHost, "/usr/local/bin/claude", "/usr/bin:/bin")).toBe(true);
    expect(envHost.calls).toEqual([]);
    expect(envHost.reads).toEqual([]);

    const helperHost = makeFakeHost({ platform: "darwin" });
    helperHost.files.set(
      `${helperHost.home}/.claude/settings.json`,
      '{"apiKeyHelper":"/usr/local/bin/key-helper"}',
    );
    expect(await probeClaudeSignedIn(helperHost, "/usr/local/bin/claude", "/usr/bin:/bin")).toBe(
      true,
    );
    expect(helperHost.calls).toEqual([]);
    expect(helperHost.reads).toEqual([`${helperHost.home}/.claude/settings.json`]);
  });

  it("falls back to file size without reading when the Claude binary is missing or cannot spawn", async () => {
    for (const claudePath of [null, "/missing/claude"] as const) {
      const host = makeFakeHost({ platform: "darwin" });
      const credentialsPath = `${host.home}/.claude/.credentials.json`;

      expect(await probeClaudeSignedIn(host, claudePath, "/usr/bin:/bin")).toBe(false);

      host.files.set(credentialsPath, "");
      expect(await probeClaudeSignedIn(host, claudePath, "/usr/bin:/bin")).toBe(false);

      host.files.set(credentialsPath, "{}");
      expect(await probeClaudeSignedIn(host, claudePath, "/usr/bin:/bin")).toBe(true);

      expect(host.reads).not.toContain(credentialsPath);
      expect(host.fileSizeChecks).toContain(credentialsPath);
      expect(host.calls.some((call) => call.command === "security")).toBe(false);
    }
  });
});

describe("probeCodexSignedIn", () => {
  it("uses codex login status exit code when the binary is present and never reads auth.json", async () => {
    const host = makeFakeHost({ platform: "darwin" });
    host.files.set(`${host.home}/.codex/auth.json`, '{"tokens":{"access_token":"x"}}');
    host.answers.set("/usr/local/bin/codex login status", {
      code: 0,
      stdout: "Logged in using ChatGPT\n",
      stderr: "",
    });

    expect(await probeCodexSignedIn(host, "/usr/local/bin/codex", "/usr/local/bin:/usr/bin")).toBe(
      true,
    );
    expect(host.calls).toEqual([
      {
        command: "/usr/local/bin/codex",
        args: ["login", "status"],
        env: {
          DISABLE_AUTOUPDATER: "1",
          NO_COLOR: "1",
          PATH: "/usr/local/bin:/usr/bin",
        },
      },
    ]);
    expect(host.reads).not.toContain(`${host.home}/.codex/auth.json`);
  });

  it("reports signed out when codex login status exits non-zero even if a stale auth.json exists", async () => {
    const host = makeFakeHost({ platform: "linux" });
    host.files.set(`${host.home}/.codex/auth.json`, '{"stale":true}');
    host.answers.set("/usr/local/bin/codex login status", {
      code: 1,
      stdout: "Not logged in\n",
      stderr: "",
    });

    expect(await probeCodexSignedIn(host, "/usr/local/bin/codex", "/usr/local/bin:/usr/bin")).toBe(
      false,
    );
    expect(host.reads).toEqual([]);
    expect(host.fileSizeChecks).toEqual([]);
  });

  it("reports unknown (null) when codex login status times out or is killed (exit 128)", async () => {
    const host = makeFakeHost({ platform: "linux" });
    host.files.set(`${host.home}/.codex/auth.json`, '{"nonEmpty":true}');
    host.answers.set("/usr/local/bin/codex login status", {
      code: 128,
      stdout: "",
      stderr: "killed",
    });

    expect(
      await probeCodexSignedIn(host, "/usr/local/bin/codex", "/usr/local/bin:/usr/bin"),
    ).toBeNull();
    expect(host.reads).toEqual([]);
    expect(host.fileSizeChecks).toEqual([]);
  });

  it("falls back to CODEX_HOME/auth.json size without reading when the Codex binary is missing or cannot spawn", async () => {
    for (const codexPath of [null, "/missing/codex"] as const) {
      const host = makeFakeHost({
        platform: "linux",
        env: { PATH: "/usr/bin:/bin", CODEX_HOME: "/custom/codex-home" },
      });
      const authPath = "/custom/codex-home/auth.json";

      expect(await probeCodexSignedIn(host, codexPath, "/usr/bin:/bin")).toBe(false);

      host.files.set(authPath, "");
      expect(await probeCodexSignedIn(host, codexPath, "/usr/bin:/bin")).toBe(false);

      host.files.set(authPath, "{}");
      expect(await probeCodexSignedIn(host, codexPath, "/usr/bin:/bin")).toBe(true);

      expect(host.reads).toEqual([]);
      expect(host.fileSizeChecks).toContain(authPath);
    }
  });
});

describe("probeProviders", () => {
  it("keeps signedIn null when a provider binary is absent and uses status calls when present", async () => {
    const host = makeFakeHost({ platform: "darwin" });
    host.files.set(`${host.home}/.claude/.credentials.json`, "{}");
    host.files.set(`${host.home}/.codex/auth.json`, "{}");

    const absent = await probeProviders(
      makeCtx(host),
      { claude: null, codex: null, gh: null },
      "/usr/bin",
    );
    expect(
      absent.map((entry) => ({ id: entry.id, found: entry.found, signedIn: entry.signedIn })),
    ).toEqual([
      { id: "claude", found: false, signedIn: null },
      { id: "codex", found: false, signedIn: null },
      { id: "gh", found: false, signedIn: null },
    ]);
    expect(host.reads).toEqual([]);
    expect(host.calls).toEqual([]);

    host.answers.set("/bin/claude --version", { code: 0, stdout: "2.1.0", stderr: "" });
    host.answers.set("/bin/claude auth status", {
      code: 0,
      stdout: '{"loggedIn":true}',
      stderr: "",
    });
    host.answers.set("/bin/codex --version", { code: 0, stdout: "codex-cli 0.156.0", stderr: "" });
    host.answers.set("/bin/codex login status", { code: 1, stdout: "Not logged in", stderr: "" });

    const present = await probeProviders(
      makeCtx(host),
      { claude: "/bin/claude", codex: "/bin/codex", gh: null },
      "/bin",
    );
    expect(present.find((entry) => entry.id === "claude")?.signedIn).toBe(true);
    expect(present.find((entry) => entry.id === "codex")?.signedIn).toBe(false);
    expect(host.reads).not.toContain(`${host.home}/.claude/.credentials.json`);
    expect(host.reads).not.toContain(`${host.home}/.codex/auth.json`);
    expect(host.calls.some((call) => call.command === "security")).toBe(false);
  });

  it.skipIf(makeNodeProvisionHost().platform === "win32")(
    "runs fake CLIs and stats unreadable login files on the real Node host without opening them",
    async () => {
      const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "persi-probe-1401-"));
      try {
        const binDir = NodePath.join(scratch, "bin");
        const claudeDir = NodePath.join(scratch, ".claude");
        const codexDir = NodePath.join(scratch, ".codex");
        await NodeFSP.mkdir(binDir, { recursive: true });
        await NodeFSP.mkdir(claudeDir, { recursive: true });
        await NodeFSP.mkdir(codexDir, { recursive: true });

        const fakeClaude = NodePath.join(binDir, "claude");
        const fakeCodex = NodePath.join(binDir, "codex");
        await NodeFSP.writeFile(
          fakeClaude,
          '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit "${FAKE_CLAUDE_EXIT:-0}"; fi\nexit 1\n',
          { mode: 0o755 },
        );
        await NodeFSP.writeFile(
          fakeCodex,
          '#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then exit "${FAKE_CODEX_EXIT:-0}"; fi\nexit 1\n',
          { mode: 0o755 },
        );

        const claudeCreds = NodePath.join(claudeDir, ".credentials.json");
        const codexAuth = NodePath.join(codexDir, "auth.json");
        await NodeFSP.writeFile(claudeCreds, '{"nonEmpty":true}', { mode: 0o000 });
        await NodeFSP.writeFile(codexAuth, '{"nonEmpty":true}', { mode: 0o000 });

        const signedInHost = makeNodeProvisionHost({
          env: {
            HOME: scratch,
            CODEX_HOME: codexDir,
            PATH: `${binDir}:/usr/bin:/bin`,
            FAKE_CLAUDE_EXIT: "0",
            FAKE_CODEX_EXIT: "0",
          },
        });
        expect(await probeClaudeSignedIn(signedInHost, fakeClaude, `${binDir}:/usr/bin:/bin`)).toBe(
          true,
        );
        expect(await probeCodexSignedIn(signedInHost, fakeCodex, `${binDir}:/usr/bin:/bin`)).toBe(
          true,
        );

        const signedOutHost = makeNodeProvisionHost({
          env: {
            HOME: scratch,
            CODEX_HOME: codexDir,
            PATH: `${binDir}:/usr/bin:/bin`,
            FAKE_CLAUDE_EXIT: "1",
            FAKE_CODEX_EXIT: "1",
          },
        });
        expect(
          await probeClaudeSignedIn(signedOutHost, fakeClaude, `${binDir}:/usr/bin:/bin`),
        ).toBe(false);
        expect(await probeCodexSignedIn(signedOutHost, fakeCodex, `${binDir}:/usr/bin:/bin`)).toBe(
          false,
        );

        // Missing binary: stat succeeds even on mode 0o000 files without opening them.
        expect(await probeClaudeSignedIn(signedInHost, null, `${binDir}:/usr/bin:/bin`)).toBe(true);
        expect(await probeCodexSignedIn(signedInHost, null, `${binDir}:/usr/bin:/bin`)).toBe(true);
        expect(await signedInHost.fileSize(codexDir)).toBeNull();
      } finally {
        await NodeFSP.chmod(NodePath.join(scratch, ".claude", ".credentials.json"), 0o600).catch(
          () => {},
        );
        await NodeFSP.chmod(NodePath.join(scratch, ".codex", "auth.json"), 0o600).catch(() => {});
        await NodeFSP.rm(scratch, { recursive: true, force: true });
      }
    },
  );
});
