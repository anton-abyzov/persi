// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cached one-shot bwrap unprivileged-userns probe on Linux.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous OS binary lookup and realpath expansion for process launch hooks.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Canonical path handling for sandbox profiles.
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import {
  resolveAgentProtectedPathsForConfig,
  resolveAgentProtectedPathsSync,
  type AgentProtectedPaths,
} from "./AgentProtectedPaths.ts";

/**
 * Env marker inherited by sandboxed agent processes. Prevents macOS Seatbelt
 * nesting (which fails with exit 71) if a child invokes another Persi helper,
 * while the kernel Seatbelt profile itself remains non-removable by descendants.
 */
export const AGENT_SANDBOX_ACTIVE_ENV = "SPECWEAVE_AGENT_SANDBOX_ACTIVE";

export type AgentSandboxKind = "macos-seatbelt" | "linux-bwrap" | "none";

export interface AgentSandboxWrappedCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly sandboxKind: AgentSandboxKind;
}

/**
 * Optional macOS Seatbelt write and network confinement layered alongside
 * Persi's protected credential denials. Used for providers such as Codex
 * whose inner macOS Seatbelt sandbox cannot nest inside Persi's outer profile.
 */
export type AgentSandboxSeatbeltPolicy =
  | { readonly mode: "full-access" }
  | {
      readonly mode: "workspace-write";
      readonly writableRoots: ReadonlyArray<string>;
      readonly writableRegexes?: ReadonlyArray<string> | undefined;
      readonly denyWritePaths?: ReadonlyArray<string> | undefined;
      readonly networkAccess?: boolean | undefined;
    }
  | {
      readonly mode: "read-only";
      readonly writableRoots?: ReadonlyArray<string> | undefined;
      readonly writableRegexes?: ReadonlyArray<string> | undefined;
      readonly denyWritePaths?: ReadonlyArray<string> | undefined;
      readonly networkAccess?: boolean | undefined;
    };

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const LINUX_BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] as const;

let cachedMacosSandboxExec: string | null | undefined;
let cachedLinuxBwrap: string | null | undefined;

function isExecutableFile(candidate: string): boolean {
  try {
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeLinuxBwrapUsable(candidate: string): boolean {
  try {
    const result = NodeChildProcess.spawnSync(candidate, ["--ro-bind", "/", "/", "/bin/true"], {
      timeout: 2_000,
      stdio: "ignore",
    });
    return result.error === undefined && result.status === 0;
  } catch {
    return false;
  }
}

export function findMacosSandboxExec(): string | null {
  if (cachedMacosSandboxExec === undefined) {
    cachedMacosSandboxExec = isExecutableFile(MACOS_SANDBOX_EXEC) ? MACOS_SANDBOX_EXEC : null;
  }
  return cachedMacosSandboxExec;
}

export function findLinuxBwrap(): string | null {
  if (cachedLinuxBwrap === undefined) {
    const candidate = LINUX_BWRAP_CANDIDATES.find(isExecutableFile) ?? null;
    cachedLinuxBwrap = candidate !== null && probeLinuxBwrapUsable(candidate) ? candidate : null;
  }
  return cachedLinuxBwrap;
}

export function isMacosAgentSandboxAvailable(
  platform: NodeJS.Platform = HostProcessPlatform.defaultValue(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    platform === "darwin" &&
    env[AGENT_SANDBOX_ACTIVE_ENV] !== "1" &&
    findMacosSandboxExec() !== null
  );
}

/** Escapes a path literal for macOS Seatbelt SBPL double-quoted strings. */
function escapeSbplString(value: string): string | null {
  if (value.length === 0 || value.includes("\0") || value.includes("\r") || value.includes("\n"))
    return null;
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/** Sanitizes a regex pattern for macOS Seatbelt SBPL `#"..."` regex literals without doubling regex escapes. */
function escapeSbplRegex(value: string): string | null {
  if (value.length === 0 || value.includes("\0") || value.includes("\r") || value.includes("\n"))
    return null;
  return value.replaceAll('"', '\\"');
}

export function canonicalRealpath(target: string): string {
  const resolved = NodePath.resolve(target);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInside(parent: string, child: string): boolean {
  const rel = NodePath.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = NodePath.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

/**
 * Only strict subdirectories of `<stateDir>/providers/antigravity` may be
 * carved out of a protected directory (for an Antigravity instance's own
 * `GEMINI_HOME`). Every other protected directory (`secretsDir`, extra account
 * `secrets`, `server-browser/profiles`, `browser-extension`, and
 * `providers/antigravity` itself) and every protected file can never be carved out.
 */
function isCarveoutCapableProtectedDir(dir: string): boolean {
  const normalized = NodePath.resolve(dir);
  return (
    NodePath.basename(normalized) === "antigravity" &&
    NodePath.basename(NodePath.dirname(normalized)) === "providers"
  );
}

export function filterAllowedDirectories(
  allowDirectories: ReadonlyArray<string> | undefined,
  protectedPaths: AgentProtectedPaths,
  secretsDir?: string,
): ReadonlyArray<string> | undefined {
  if (allowDirectories === undefined || allowDirectories.length === 0) return undefined;
  const secretRoots =
    secretsDir === undefined
      ? []
      : [...new Set([NodePath.resolve(secretsDir), canonicalRealpath(secretsDir)])];
  const protectedDirs = [
    ...new Set(
      protectedPaths.directories.flatMap((dir) => [NodePath.resolve(dir), canonicalRealpath(dir)]),
    ),
  ];
  const protectedFiles = [
    ...new Set(
      protectedPaths.files.flatMap((file) => [NodePath.resolve(file), canonicalRealpath(file)]),
    ),
  ];
  const accountHomeRoots =
    protectedPaths.accountHomes === undefined
      ? []
      : [
          ...new Set([
            NodePath.resolve(protectedPaths.accountHomes),
            canonicalRealpath(protectedPaths.accountHomes),
          ]),
        ];
  const ownAntigravityRoots =
    protectedPaths.ownAntigravityDir === undefined
      ? []
      : [
          ...new Set([
            NodePath.resolve(protectedPaths.ownAntigravityDir),
            canonicalRealpath(protectedPaths.ownAntigravityDir),
          ]),
        ];

  const safe = allowDirectories.filter((raw) => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return false;
    const candidates = [...new Set([NodePath.resolve(trimmed), canonicalRealpath(trimmed)])];
    for (const candidate of candidates) {
      if (
        secretRoots.some(
          (secretRoot) =>
            isPathInside(secretRoot, candidate) || isPathInside(candidate, secretRoot),
        )
      ) {
        return false;
      }
      if (
        protectedFiles.some(
          (file) => isPathInside(candidate, file) || isPathInside(file, candidate),
        )
      ) {
        return false;
      }
      const isOwnAntigravityChild = ownAntigravityRoots.some((ownRoot) =>
        isStrictlyInside(ownRoot, candidate),
      );
      if (
        !isOwnAntigravityChild &&
        accountHomeRoots.some(
          (acctRoot) => isPathInside(acctRoot, candidate) || isPathInside(candidate, acctRoot),
        )
      ) {
        return false;
      }
      for (const dir of protectedDirs) {
        // Never allow carving out a protected directory itself or any ancestor containing it.
        if (isPathInside(candidate, dir)) {
          return false;
        }
        // Only strict children of a `providers/antigravity` directory may be carved out.
        if (isPathInside(dir, candidate)) {
          if (!isCarveoutCapableProtectedDir(dir) || !isStrictlyInside(dir, candidate)) {
            return false;
          }
        }
      }
    }
    return true;
  });
  return safe.length > 0 ? safe : undefined;
}

/**
 * Builds a macOS Seatbelt profile that kernel-denies reads and writes to
 * Persi's secrets directory and protected credential stores (including extra
 * account homes), and optionally enforces workspace-write / read-only write
 * confinement and outbound network restrictions when the provider cannot run
 * an inner macOS Seatbelt sandbox.
 */
export function buildSeatbeltDenyProfile(
  protectedPaths: AgentProtectedPaths,
  options?: {
    readonly allowDirectories?: ReadonlyArray<string> | undefined;
    readonly seatbeltPolicy?: AgentSandboxSeatbeltPolicy | undefined;
    readonly hostEnv?: NodeJS.ProcessEnv | undefined;
  },
): string {
  const safeAllows = filterAllowedDirectories(options?.allowDirectories, protectedPaths) ?? [];
  const deniedDirs = [...new Set(protectedPaths.directories)];
  const deniedFiles = [...new Set(protectedPaths.files)];
  const lines = ["(version 1)", "(allow default)"];

  const policy = options?.seatbeltPolicy;
  if (policy !== undefined && policy.mode !== "full-access") {
    lines.push("(deny file-write*)");
    const writeClauses: Array<string> = [
      '  (literal "/dev/null")',
      '  (literal "/dev/zero")',
      '  (literal "/dev/tty")',
      '  (literal "/dev/ptmx")',
      '  (literal "/dev/dtracehelper")',
      '  (regex #"^/dev/ttys[0-9]+$")',
    ];
    const tmpdir = (options?.hostEnv ?? process.env).TMPDIR?.trim();
    const rawWritableRoots = [
      "/tmp",
      "/private/tmp",
      ...(tmpdir ? [tmpdir] : []),
      ...(policy.writableRoots ?? []),
    ];
    const expandedWritable = new Set<string>();
    for (const root of rawWritableRoots) {
      const trimmed = root.trim();
      if (trimmed.length === 0) continue;
      expandedWritable.add(NodePath.resolve(trimmed));
      expandedWritable.add(canonicalRealpath(trimmed));
    }
    for (const root of expandedWritable) {
      const escaped = escapeSbplString(root);
      if (escaped !== null) writeClauses.push(`  (subpath "${escaped}")`);
    }
    for (const pattern of policy.writableRegexes ?? []) {
      const escaped = escapeSbplRegex(pattern);
      if (escaped !== null) writeClauses.push(`  (regex #"${escaped}")`);
    }
    lines.push("(allow file-write*", ...writeClauses, ")");

    const denyWriteClauses: Array<string> = [];
    const expandedDenyWrite = new Set<string>();
    for (const target of policy.denyWritePaths ?? []) {
      const trimmed = target.trim();
      if (trimmed.length === 0) continue;
      expandedDenyWrite.add(NodePath.resolve(trimmed));
      expandedDenyWrite.add(canonicalRealpath(trimmed));
    }
    for (const target of expandedDenyWrite) {
      const escaped = escapeSbplString(target);
      if (escaped !== null) denyWriteClauses.push(`  (subpath "${escaped}")`);
    }
    if (denyWriteClauses.length > 0) {
      lines.push("(deny file-write*", ...denyWriteClauses, ")");
    }

    if (policy.networkAccess !== true) {
      // Deny all external outbound traffic (including direct *:443 and DNS *:53).
      // Only unix sockets and localhost (Persi MCP + scoped Codex API proxy) are allowed.
      lines.push(
        "(deny network-outbound)",
        "(allow network-outbound",
        "  (remote unix-socket)",
        '  (remote ip "localhost:*")',
        ")",
      );
    }
  }

  const denyClauses: Array<string> = [];
  for (const dir of deniedDirs) {
    const escaped = escapeSbplString(dir);
    if (escaped !== null) denyClauses.push(`  (subpath "${escaped}")`);
  }
  for (const file of deniedFiles) {
    const escaped = escapeSbplString(file);
    if (escaped !== null) denyClauses.push(`  (literal "${escaped}")`);
  }
  if (denyClauses.length > 0) {
    lines.push("(deny file-read* file-write*", ...denyClauses, ")");
  }

  const expandedAllows = new Set<string>();
  const ancestorMetadataLiterals = new Set<string>();
  for (const rawAllow of safeAllows) {
    for (const candidate of [NodePath.resolve(rawAllow), canonicalRealpath(rawAllow)]) {
      expandedAllows.add(candidate);
      for (const deniedDir of deniedDirs) {
        if (!isStrictlyInside(deniedDir, candidate)) continue;
        let current = NodePath.dirname(candidate);
        while (isPathInside(deniedDir, current)) {
          ancestorMetadataLiterals.add(current);
          const parent = NodePath.dirname(current);
          if (parent === current) break;
          current = parent;
        }
      }
    }
  }

  const metadataClauses: Array<string> = [];
  for (const ancestor of ancestorMetadataLiterals) {
    const escaped = escapeSbplString(ancestor);
    if (escaped !== null) metadataClauses.push(`  (literal "${escaped}")`);
  }
  if (metadataClauses.length > 0) {
    lines.push("(allow file-read-metadata", ...metadataClauses, ")");
  }

  const allowClauses: Array<string> = [];
  for (const candidate of expandedAllows) {
    const escaped = escapeSbplString(candidate);
    if (escaped !== null) allowClauses.push(`  (subpath "${escaped}")`);
  }
  if (allowClauses.length > 0) {
    lines.push("(allow file-read* file-write*", ...allowClauses, ")");
  }
  return `${lines.join("\n")}\n`;
}

function maskDirectoryPreservingAllowed(
  dir: string,
  allowedSet: ReadonlySet<string>,
  mounts: Array<string>,
): void {
  try {
    for (const entry of NodeFS.readdirSync(dir)) {
      const child = NodePath.join(dir, entry);
      if (allowedSet.has(child)) continue;
      let childStat: NodeFS.Stats;
      try {
        childStat = NodeFS.statSync(child);
      } catch {
        continue;
      }
      if (childStat.isDirectory()) {
        const containsAllowed = [...allowedSet].some((allowed) => isPathInside(child, allowed));
        if (containsAllowed) {
          maskDirectoryPreservingAllowed(child, allowedSet, mounts);
        } else {
          mounts.push("--tmpfs", child);
        }
      } else if (childStat.isFile()) {
        mounts.push("--ro-bind", "/dev/null", child);
      }
    }
  } catch {
    // Best-effort recursive sibling masking.
  }
}

export function buildLinuxBwrapArgs(
  protectedPaths: AgentProtectedPaths,
  targetCommand: string,
  targetArgs: ReadonlyArray<string>,
  allowDirectories?: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  const safeAllows = filterAllowedDirectories(allowDirectories, protectedPaths) ?? [];
  const allowedSet = new Set(
    safeAllows.flatMap((dir) => [NodePath.resolve(dir), canonicalRealpath(dir)]),
  );
  const mounts: Array<string> = [];
  const seenDirs = new Set<string>();
  for (const dir of protectedPaths.directories) {
    let real: string;
    try {
      const stat = NodeFS.statSync(dir);
      if (!stat.isDirectory()) continue;
      real = NodeFS.realpathSync(dir);
    } catch {
      // Pre-create missing protected directories (mode 0o700) when their parent is
      // writable so an already-running Linux provider cannot see secrets created later.
      try {
        NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
        real = NodeFS.realpathSync(dir);
      } catch {
        continue;
      }
    }
    if (seenDirs.has(real)) continue;
    seenDirs.add(real);
    const containsAllowed = [...allowedSet].some((allowed) => isPathInside(real, allowed));
    if (containsAllowed) {
      maskDirectoryPreservingAllowed(real, allowedSet, mounts);
      continue;
    }
    mounts.push("--tmpfs", real);
  }
  const seenFiles = new Set<string>();
  for (const file of protectedPaths.files) {
    try {
      const stat = NodeFS.statSync(file);
      if (!stat.isFile()) continue;
      const real = NodeFS.realpathSync(file);
      if (seenFiles.has(real)) continue;
      seenFiles.add(real);
      mounts.push("--ro-bind", "/dev/null", real);
    } catch {
      continue;
    }
  }
  if (mounts.length === 0) return null;
  return ["--dev-bind", "/", "/", ...mounts, "--", targetCommand, ...targetArgs];
}

/**
 * Wraps a command and args in an OS-enforced sandbox denying access to Persi's
 * protected credential paths across the process and every descendant shell.
 */
export function wrapCommandWithAgentSandboxSync(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell?: boolean | undefined;
  readonly protectedPaths: AgentProtectedPaths;
  readonly allowDirectories?: ReadonlyArray<string> | undefined;
  readonly seatbeltPolicy?: AgentSandboxSeatbeltPolicy | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly hostEnv?: NodeJS.ProcessEnv | undefined;
}): AgentSandboxWrappedCommand {
  const platform = input.platform ?? HostProcessPlatform.defaultValue();
  const hostEnv = input.hostEnv ?? process.env;
  const hasProtected =
    input.protectedPaths.directories.length > 0 || input.protectedPaths.files.length > 0;
  if (!hasProtected) {
    return {
      command: input.command,
      args: input.args,
      shell: input.shell ?? false,
      sandboxKind: "none",
    };
  }

  const safeAllows = filterAllowedDirectories(input.allowDirectories, input.protectedPaths);

  // Convert shell-string invocations into explicit `/bin/sh -c` so the outer
  // sandbox binary runs directly with `shell: false`.
  const targetCommand = input.shell ? "/bin/sh" : input.command;
  const targetArgs = input.shell ? ["-c", [input.command, ...input.args].join(" ")] : input.args;

  if (platform === "darwin" && hostEnv[AGENT_SANDBOX_ACTIVE_ENV] !== "1") {
    const sandboxExec = findMacosSandboxExec();
    if (sandboxExec !== null) {
      const profile = buildSeatbeltDenyProfile(input.protectedPaths, {
        allowDirectories: safeAllows,
        seatbeltPolicy: input.seatbeltPolicy,
        hostEnv,
      });
      return {
        command: sandboxExec,
        args: ["-p", profile, targetCommand, ...targetArgs],
        shell: false,
        sandboxKind: "macos-seatbelt",
      };
    }
  }

  if (platform === "linux" && hostEnv[AGENT_SANDBOX_ACTIVE_ENV] !== "1") {
    const bwrap = findLinuxBwrap();
    if (bwrap !== null) {
      const bwrapArgs = buildLinuxBwrapArgs(
        input.protectedPaths,
        targetCommand,
        targetArgs,
        safeAllows,
      );
      if (bwrapArgs !== null) {
        return {
          command: bwrap,
          args: bwrapArgs,
          shell: false,
          sandboxKind: "linux-bwrap",
        };
      }
    }
  }

  return {
    command: input.command,
    args: input.args,
    shell: input.shell ?? false,
    sandboxKind: "none",
  };
}

/**
 * Detects when an OS sandbox wrapper (`sandbox-exec` on macOS or `bwrap` on Linux)
 * spawned successfully but immediately failed to `execvp` the wrapped target command
 * with `ENOENT` ("No such file or directory").
 */
export function isAgentSandboxMissingCommandExit(input: {
  readonly sandboxKind: AgentSandboxKind;
  readonly targetCommand: string;
  readonly exitCode?: number | null | undefined;
  readonly stderr: string;
}): boolean {
  const firstLine = input.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return false;
  if (input.sandboxKind === "macos-seatbelt") {
    if (input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 71) {
      return false;
    }
    return (
      firstLine ===
      `sandbox-exec: execvp() of '${input.targetCommand}' failed: No such file or directory`
    );
  }
  if (input.sandboxKind === "linux-bwrap") {
    if (
      input.exitCode !== undefined &&
      input.exitCode !== null &&
      input.exitCode !== 1 &&
      input.exitCode !== 127
    ) {
      return false;
    }
    return firstLine === `bwrap: execvp ${input.targetCommand}: No such file or directory`;
  }
  return false;
}

/**
 * Unwraps an OS sandbox wrapper (`sandbox-exec` or `bwrap`) back to its inner
 * target command and arguments for inspection.
 */
export function unwrapAgentSandboxCommand(
  command: string,
  args: ReadonlyArray<string>,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly sandboxKind: AgentSandboxKind;
} {
  if (command === MACOS_SANDBOX_EXEC && args[0] === "-p" && args.length >= 3) {
    return {
      command: args[2]!,
      args: args.slice(3),
      sandboxKind: "macos-seatbelt",
    };
  }
  if ((LINUX_BWRAP_CANDIDATES as ReadonlyArray<string>).includes(command)) {
    const separatorIndex = args.indexOf("--");
    if (separatorIndex >= 0 && separatorIndex + 1 < args.length) {
      return {
        command: args[separatorIndex + 1]!,
        args: args.slice(separatorIndex + 2),
        sandboxKind: "linux-bwrap",
      };
    }
  }
  return { command, args, sandboxKind: "none" };
}

/** Adds the sandbox-active marker to a child process environment when wrapped. */
export function withAgentSandboxEnv(
  env: NodeJS.ProcessEnv | undefined,
  sandboxKind: AgentSandboxKind,
): NodeJS.ProcessEnv | undefined {
  if (sandboxKind === "none") return env;
  return {
    ...env,
    [AGENT_SANDBOX_ACTIVE_ENV]: "1",
  };
}

/**
 * Effect helper for provider spawn sites: resolves protected paths from
 * optional `ServerConfig` in context and wraps the command with OS isolation.
 * Unit tests without `ServerConfig` pass through cleanly unchanged.
 */
export const wrapCommandWithAgentSandbox = Effect.fn("AgentSandbox.wrapCommand")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell?: boolean | undefined;
  readonly allowDirectories?: ReadonlyArray<string> | undefined;
  readonly seatbeltPolicy?: AgentSandboxSeatbeltPolicy | undefined;
}) {
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(configOpt)) {
    return {
      command: input.command,
      args: input.args,
      shell: input.shell ?? false,
      sandboxKind: "none" as const,
    } satisfies AgentSandboxWrappedCommand;
  }
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  const protectedPaths =
    Option.isSome(fsOpt) && Option.isSome(pathOpt)
      ? yield* resolveAgentProtectedPathsForConfig({
          fileSystem: fsOpt.value,
          path: pathOpt.value,
          config: configOpt.value,
        })
      : resolveAgentProtectedPathsSync(configOpt.value);
  return wrapCommandWithAgentSandboxSync({
    command: input.command,
    args: input.args,
    shell: input.shell,
    protectedPaths,
    allowDirectories: filterAllowedDirectories(
      input.allowDirectories,
      protectedPaths,
      configOpt.value.secretsDir,
    ),
    seatbeltPolicy: input.seatbeltPolicy,
  });
});
