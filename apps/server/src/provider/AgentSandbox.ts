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

export function findMacosSandboxExec(): string | null {
  if (cachedMacosSandboxExec === undefined) {
    cachedMacosSandboxExec = isExecutableFile(MACOS_SANDBOX_EXEC) ? MACOS_SANDBOX_EXEC : null;
  }
  return cachedMacosSandboxExec;
}

export function findLinuxBwrap(): string | null {
  if (cachedLinuxBwrap === undefined) {
    cachedLinuxBwrap = LINUX_BWRAP_CANDIDATES.find(isExecutableFile) ?? null;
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

function canonicalRealpath(target: string): string {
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
 * Builds a macOS Seatbelt profile that allows normal tool execution while
 * kernel-denying reads and writes to Persi's secrets directory and protected
 * credential stores (including extra account homes).
 *
 * Optional `allowDirectories` carves out a provider's own instance folder (such
 * as an Antigravity `GEMINI_HOME` inside `providers/antigravity/<instance>`)
 * using Seatbelt's last-match-wins semantics while keeping `secretsDir` and
 * sibling instances denied. Ancestor directories strictly between a denied root
 * and an allowed child receive `file-read-metadata` on the exact literal path
 * only so `lstat`/`realpath` on the allowed child succeed while `readdir` and
 * sibling reads remain denied.
 */
export function buildSeatbeltDenyProfile(
  protectedPaths: AgentProtectedPaths,
  options?: { readonly allowDirectories?: ReadonlyArray<string> | undefined },
): string {
  const deniedDirs = [...new Set(protectedPaths.directories)];
  const deniedFiles = [...new Set(protectedPaths.files)];
  const denyClauses: Array<string> = [];
  for (const dir of deniedDirs) {
    const escaped = escapeSbplString(dir);
    if (escaped !== null) denyClauses.push(`  (subpath "${escaped}")`);
  }
  for (const file of deniedFiles) {
    const escaped = escapeSbplString(file);
    if (escaped !== null) denyClauses.push(`  (literal "${escaped}")`);
  }
  const lines = ["(version 1)", "(allow default)"];
  if (denyClauses.length > 0) {
    lines.push("(deny file-read* file-write*", ...denyClauses, ")");
  }

  const expandedAllows = new Set<string>();
  const ancestorMetadataLiterals = new Set<string>();
  for (const rawAllow of options?.allowDirectories ?? []) {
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

function buildLinuxBwrapArgs(
  protectedPaths: AgentProtectedPaths,
  targetCommand: string,
  targetArgs: ReadonlyArray<string>,
  allowDirectories?: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  const allowedSet = new Set(
    (allowDirectories ?? []).flatMap((dir) => [NodePath.resolve(dir), canonicalRealpath(dir)]),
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
      continue;
    }
    if (seenDirs.has(real)) continue;
    // Skip masking a parent directory if a child is explicitly allowed (e.g. Antigravity GEMINI_HOME);
    // sibling entries inside it are still masked individually below.
    const containsAllowed = [...allowedSet].some((allowed) => isPathInside(real, allowed));
    if (containsAllowed) {
      try {
        for (const entry of NodeFS.readdirSync(real)) {
          const child = NodePath.join(real, entry);
          if (allowedSet.has(child)) continue;
          const childStat = NodeFS.statSync(child);
          if (childStat.isDirectory()) {
            mounts.push("--tmpfs", child);
          } else if (childStat.isFile()) {
            mounts.push("--ro-bind", "/dev/null", child);
          }
        }
      } catch {
        // Best-effort sibling masking.
      }
      continue;
    }
    seenDirs.add(real);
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

  // Convert shell-string invocations into explicit `/bin/sh -c` so the outer
  // sandbox binary runs directly with `shell: false`.
  const targetCommand = input.shell ? "/bin/sh" : input.command;
  const targetArgs = input.shell ? ["-c", [input.command, ...input.args].join(" ")] : input.args;

  if (platform === "darwin" && hostEnv[AGENT_SANDBOX_ACTIVE_ENV] !== "1") {
    const sandboxExec = findMacosSandboxExec();
    if (sandboxExec !== null) {
      const profile = buildSeatbeltDenyProfile(input.protectedPaths, {
        allowDirectories: input.allowDirectories,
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
        input.allowDirectories,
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

function filterAllowedDirectories(
  allowDirectories: ReadonlyArray<string> | undefined,
  secretsDir: string,
): ReadonlyArray<string> | undefined {
  if (allowDirectories === undefined || allowDirectories.length === 0) return undefined;
  const secretRoots = [NodePath.resolve(secretsDir), canonicalRealpath(secretsDir)];
  const safe = allowDirectories.filter((raw) => {
    const candidates = [NodePath.resolve(raw), canonicalRealpath(raw)];
    return !candidates.some((candidate) =>
      secretRoots.some(
        (secretRoot) => isPathInside(secretRoot, candidate) || isPathInside(candidate, secretRoot),
      ),
    );
  });
  return safe.length > 0 ? safe : undefined;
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
}) {
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(configOpt)) {
    return {
      command: input.command,
      args: input.args,
      shell: input.shell ?? false,
      sandboxKind: "none",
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
    allowDirectories: filterAllowedDirectories(input.allowDirectories, configOpt.value.secretsDir),
  });
});
