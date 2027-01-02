// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect FileSystem has no native realpath (the on-disk spelling) and no bigint stat (file identity).
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Uses native fs.promises realpath and bigint stat.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Synchronous protected path resolution for non-Effect spawn sites.
import * as NodePath from "node:path";

import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import {
  ACCOUNT_HOMES_DIRECTORY,
  MAIN_ACCOUNT_ID,
  accountOfHome,
  isAccountHomeId,
} from "@specweave-studio/shared/accountHomes";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { serviceAppRoot, serviceHomesIn } from "../accountHome.ts";
import type * as ServerConfig from "../config.ts";
import { FLEET_CONFIG_FILE, FLEET_WORK_FALLBACK_FILE } from "../studioFleet.ts";

/**
 * Server files the agents the app launches must never open through the paths
 * this module guards. They run as the same OS user, so file modes do not keep
 * them out. A folder covers everything inside it; a file covers that exact file.
 *
 * Covered: Claude Code's own file tools (deny rules), ACP client file requests,
 * the `preview_upload` and `chrome_upload` MCP tools and local-image inlining in `html_preview` /
 * `html_render`. Not covered: shell commands (Claude's Bash rules only catch a
 * command that spells a path out; Claude's sandbox, when the user enables it,
 * is what stops the rest), Codex turns, and work delegated to other providers
 * (`studio_thread_launch`, `create_threads`) or run as commands the server
 * executes (scheduler checks, MCP-launched commands).
 *
 * Only credential stores are listed. The rest of the data home (logs,
 * settings, attachments, browser artifacts and downloads) stays readable
 * because agents legitimately triage and attach from it. That includes
 * `<stateDir>/settings.json`, which still holds the Antigravity `apiKey` and
 * the OpenCode `serverPassword` in plain text: they are redacted for clients
 * only, and moving them out is a data migration that needs the owner's OK.
 */
/** The path operations used here; Effect's Path and `node:path` both fit. */
export type AgentPathOps = Pick<
  Path.Path,
  "basename" | "dirname" | "isAbsolute" | "join" | "relative" | "resolve"
>;

export interface AgentProtectedPaths {
  readonly directories: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
  /**
   * `<root>/accounts` (2005): every extra Persi account home found there when a path is checked
   * gets the same entries as this server's own, plus its Electron profile.
   */
  readonly accountHomes?: string | undefined;
  /** This server account's own `<stateDir>/providers/antigravity` root, for scoped GEMINI_HOME carve-outs. */
  readonly ownAntigravityDir?: string | undefined;
}

/** The credential stores of one home with state folder `stateDir`. */
const homeCredentialStores = (
  path: AgentPathOps,
  home: { readonly baseDir: string; readonly stateDir: string; readonly secretsDir: string },
): AgentProtectedPaths => ({
  directories: [
    // BYO provider keys, Codex/GitHub tokens, the signing key, fleet grants,
    // cloud and MCP credentials.
    home.secretsDir,
    // Cookies and saved sign-ins of the server-side browser.
    path.join(home.stateDir, "server-browser", "profiles"),
    // Per-instance Antigravity GEMINI_HOME folders with Google OAuth tokens
    // (antigravityAuthSupport.ts).
    path.join(home.stateDir, "providers", "antigravity"),
  ],
  files: [
    // Management tokens for the owner's other machines.
    path.join(home.baseDir, FLEET_CONFIG_FILE),
    // No secret, but it says where work for those machines may be sent.
    path.join(home.baseDir, FLEET_WORK_FALLBACK_FILE),
  ],
});

/** An extra account home's stores and its Electron profile (the desktop's accountProfilePath). */
const accountHomeStores = (path: AgentPathOps, baseDir: string): AgentProtectedPaths => {
  const stateDir = path.join(baseDir, "userdata");
  const stores = homeCredentialStores(path, {
    baseDir,
    stateDir,
    secretsDir: path.join(stateDir, "secrets"),
  });
  return { ...stores, directories: [...stores.directories, path.join(baseDir, "electron")] };
};

/**
 * The credential stores of this server, from its real configured paths, and of the other Persi
 * accounts' homes on this computer: an extra account's server also guards its root home.
 */
export function agentProtectedPathsForConfig(
  config: Partial<
    Pick<ServerConfig.ServerConfig["Service"], "baseDir" | "stateDir" | "secretsDir">
  >,
  path: AgentPathOps,
): AgentProtectedPaths {
  const stateDir =
    typeof config.stateDir === "string" && config.stateDir.length > 0 ? config.stateDir : undefined;
  const baseDir =
    typeof config.baseDir === "string" && config.baseDir.length > 0
      ? config.baseDir
      : stateDir !== undefined
        ? path.dirname(stateDir)
        : undefined;
  const secretsDir =
    typeof config.secretsDir === "string" && config.secretsDir.length > 0
      ? config.secretsDir
      : stateDir !== undefined
        ? path.join(stateDir, "secrets")
        : undefined;
  if (stateDir === undefined || baseDir === undefined || secretsDir === undefined) {
    return {
      directories: secretsDir !== undefined ? [secretsDir] : [],
      files: [],
    };
  }
  const own = homeCredentialStores(path, { baseDir, stateDir, secretsDir });
  const ownAntigravityDir = path.join(stateDir, "providers", "antigravity");
  const { id, root } = accountOfHome(baseDir);
  const accountHomes = path.join(serviceAppRoot(baseDir) ?? root, ACCOUNT_HOMES_DIRECTORY);
  if (id === MAIN_ACCOUNT_ID) return { ...own, accountHomes, ownAntigravityDir };
  // The main account's server runs in the root or in an installed service's home inside it.
  const main = [root, ...serviceHomesIn(root)].map((mainBaseDir) => {
    const mainStateDir = path.join(mainBaseDir, "userdata");
    return homeCredentialStores(path, {
      baseDir: mainBaseDir,
      stateDir: mainStateDir,
      secretsDir: path.join(mainStateDir, "secrets"),
    });
  });
  return {
    directories: [...own.directories, ...main.flatMap((home) => home.directories)],
    files: [...own.files, ...main.flatMap((home) => home.files)],
    accountHomes,
    ownAntigravityDir,
  };
}

/** `paths` with the stores of the account homes that exist now. */
const withAccountHomes = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: AgentPathOps,
  paths: AgentProtectedPaths,
) {
  if (paths.accountHomes === undefined) return paths;
  const names = yield* fileSystem
    .readDirectory(paths.accountHomes)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const homes = names
    .filter(isAccountHomeId)
    .toSorted()
    .map((name) => accountHomeStores(path, path.join(paths.accountHomes!, name)));
  if (homes.length === 0) return paths;
  return {
    directories: [...paths.directories, ...homes.flatMap((home) => home.directories)],
    files: [...paths.files, ...homes.flatMap((home) => home.files)],
    accountHomes: paths.accountHomes,
    ownAntigravityDir: paths.ownAntigravityDir,
  } satisfies AgentProtectedPaths;
});

const MAX_LINK_HOPS = 40;

/**
 * The on-disk spelling of an existing path (realpath(3)). On a case-insensitive
 * volume `SECRETS` or `ſecrets` (U+017F, which APFS folds to `s`) comes back as
 * the stored `secrets`, which a string comparison alone would miss.
 */
const nativeRealPath = (target: string) =>
  Effect.tryPromise(() => NodeFSP.realpath(target)).pipe(Effect.option);

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly directory: boolean;
}

/** Which file a path names (links followed), whatever it is spelled or linked as. */
const identityOf = (target: string) =>
  Effect.tryPromise(() => NodeFSP.stat(target, { bigint: true })).pipe(
    Effect.map((info): FileIdentity => ({
      dev: info.dev,
      ino: info.ino,
      directory: info.isDirectory(),
    })),
    Effect.option,
    Effect.map((identity) =>
      identity._tag === "Some" && identity.value.ino !== 0n ? identity.value : undefined,
    ),
  );

const sameFile = (left: FileIdentity, right: FileIdentity) =>
  left.dev === right.dev && left.ino === right.ino;

/**
 * Where a path really lands: symlinks resolved, including a dangling final
 * link and missing trailing components (a file about to be written).
 */
export const resolveAgentPath = Effect.fn("AgentProtectedPaths.resolve")(function* (
  fileSystem: FileSystem.FileSystem,
  path: AgentPathOps,
  target: string,
) {
  let current = path.resolve(target);
  const missing: Array<string> = [];
  let linkHops = 0;
  while (true) {
    const real = yield* nativeRealPath(current);
    if (real._tag === "Some") return path.join(real.value, ...missing);
    const link = yield* fileSystem.readLink(current).pipe(Effect.option);
    if (link._tag === "Some" && linkHops < MAX_LINK_HOPS) {
      // A dangling link: follow it to where a write would land.
      linkHops++;
      current = path.resolve(path.dirname(current), link.value);
      continue;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(current, ...missing);
});

/** Each protected entry as configured and as it really resolves, without duplicates. */
export const expandAgentProtectedPaths = Effect.fn("AgentProtectedPaths.expand")(function* (
  fileSystem: FileSystem.FileSystem,
  path: AgentPathOps,
  paths: AgentProtectedPaths,
) {
  const expand = (entries: ReadonlyArray<string>) =>
    Effect.forEach(entries, (entry) =>
      resolveAgentPath(fileSystem, path, entry).pipe(
        Effect.map((real) => [path.resolve(entry), real]),
      ),
    ).pipe(Effect.map((pairs) => [...new Set(pairs.flat())]));
  return {
    directories: yield* expand(paths.directories),
    files: yield* expand(paths.files),
    accountHomes: paths.accountHomes,
    ownAntigravityDir: paths.ownAntigravityDir,
  } satisfies AgentProtectedPaths;
});

function isInside(
  path: AgentPathOps,
  fold: (value: string) => string,
  root: string,
  candidate: string,
): boolean {
  const relative = path.relative(fold(root), fold(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Checks agent-supplied host paths against the protected entries. */
export interface AgentPathGuard {
  /**
   * Whether a path is, or resolves through links to, a protected entry, or is
   * the same file as one (a hard link, or a spelling the volume folds).
   * A relative path is resolved against `cwd` when given, else the process folder.
   */
  readonly isProtected: (target: string, cwd?: string | null) => Effect.Effect<boolean>;
  /** The first of `targets` that is protected or contains a protected entry. */
  readonly firstExposing: (targets: ReadonlyArray<string>) => Effect.Effect<string | undefined>;
}

/**
 * One guard per adapter or service: the link-resolved entries are expanded
 * once, on first use. Protected identities are re-read on every check (a few
 * stat calls), so a folder created or replaced later is still recognised.
 */
export function makeAgentPathGuard(
  fileSystem: FileSystem.FileSystem,
  path: AgentPathOps,
  paths: AgentProtectedPaths,
): AgentPathGuard {
  // Keyed by the account homes that exist, so a home added later is guarded at once.
  let expandedCache: { readonly key: string; readonly value: AgentProtectedPaths } | undefined;
  const current = Effect.gen(function* () {
    const all = yield* withAccountHomes(fileSystem, path, paths);
    const key = all.directories.join("\0");
    if (expandedCache?.key !== key) {
      expandedCache = { key, value: yield* expandAgentProtectedPaths(fileSystem, path, all) };
    }
    return { paths: all, entries: expandedCache.value };
  });
  // macOS and Windows volumes are case-insensitive by default. Lower case is
  // only the fast path; file identity below is the authoritative check.
  const folder = Effect.map(
    HostProcessPlatform,
    (platform) => (value: string) =>
      platform === "darwin" || platform === "win32" ? value.toLowerCase() : value,
  );
  const identities = (entries: ReadonlyArray<string>) =>
    Effect.forEach(entries, identityOf).pipe(
      Effect.map((found) => found.filter((identity) => identity !== undefined)),
    );
  /** `target` and each existing folder above it, as file identities. */
  const lineage = Effect.fnUntraced(function* (target: string) {
    const found: Array<{ readonly identity: FileIdentity; readonly self: boolean }> = [];
    let current = path.resolve(target);
    while (true) {
      const identity = yield* identityOf(current);
      if (identity !== undefined) found.push({ identity, self: current === path.resolve(target) });
      const parent = path.dirname(current);
      if (parent === current) return found;
      current = parent;
    }
  });
  const candidatesFor = Effect.fnUntraced(function* (target: string, cwd?: string | null) {
    // A relative path means the request's folder when it names one, and the
    // process folder only when it does not.
    const spelling =
      cwd === undefined || cwd === null ? path.resolve(target) : path.resolve(cwd, target);
    return new Set([spelling, yield* resolveAgentPath(fileSystem, path, spelling)]);
  });

  const isProtected = Effect.fn("AgentProtectedPaths.isProtected")(function* (
    target: string,
    cwd?: string | null,
  ) {
    const fold = yield* folder;
    const { paths: all, entries } = yield* current;
    const candidates = yield* candidatesFor(target, cwd);
    for (const candidate of candidates) {
      if (entries.directories.some((root) => isInside(path, fold, root, candidate))) return true;
      if (entries.files.some((file) => fold(file) === fold(candidate))) return true;
    }
    const protectedDirectories = yield* identities(all.directories);
    const protectedFiles = yield* identities(all.files);
    for (const candidate of candidates) {
      for (const { identity, self } of yield* lineage(candidate)) {
        if (protectedDirectories.some((entry) => sameFile(entry, identity))) return true;
        if (self && protectedFiles.some((entry) => sameFile(entry, identity))) return true;
      }
    }
    return false;
  });

  /** Whether a folder holds a protected entry, so uploading it whole would expose one. */
  const containsProtected = Effect.fnUntraced(function* (target: string) {
    const fold = yield* folder;
    const { paths: listed, entries } = yield* current;
    const candidates = yield* candidatesFor(target);
    const all = [...entries.directories, ...entries.files];
    for (const candidate of candidates) {
      if (all.some((entry) => isInside(path, fold, candidate, entry))) return true;
    }
    const targetIdentities = yield* identities([...candidates]);
    if (targetIdentities.length === 0) return false;
    for (const entry of [...listed.directories, ...listed.files]) {
      for (const { identity } of yield* lineage(entry)) {
        if (targetIdentities.some((candidate) => sameFile(candidate, identity))) return true;
      }
    }
    return false;
  });

  const firstExposing = Effect.fn("AgentProtectedPaths.firstExposing")(function* (
    targets: ReadonlyArray<string>,
  ) {
    for (const target of targets) {
      if ((yield* isProtected(target)) || (yield* containsProtected(target))) return target;
    }
    return undefined;
  });

  return { isProtected, firstExposing };
}

/** A one-off check; services keep a guard from {@link makeAgentPathGuard} instead. */
export const isAgentProtectedPath = (
  fileSystem: FileSystem.FileSystem,
  path: AgentPathOps,
  paths: AgentProtectedPaths,
  target: string,
  cwd?: string | null,
) => makeAgentPathGuard(fileSystem, path, paths).isProtected(target, cwd);

/** Claude rule paths: `//` marks an absolute path; Windows drives become `//c/...`. */
export function claudeRulePath(absolutePath: string): string {
  const drive = /^([A-Za-z]):[\\/](.*)$/u.exec(absolutePath);
  if (drive !== null) {
    return `//${drive[1]!.toLowerCase()}/${drive[2]!.replaceAll("\\", "/")}`;
  }
  return `/${absolutePath}`;
}

/** The ways a shell command can spell a path under the home folder. */
function shellSpellings(path: AgentPathOps, absolutePath: string, homeDir: string | undefined) {
  const spellings = [absolutePath];
  if (homeDir !== undefined && homeDir.length > 0) {
    const relative = path.relative(homeDir, absolutePath);
    if (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      // `~` and `$HOME` are POSIX shell spellings (Git Bash on Windows), so
      // the rest of the path is written with `/` there too.
      const shellRelative = relative.replaceAll("\\", "/");
      spellings.push(`~/${shellRelative}`, `$HOME/${shellRelative}`, `\${HOME}/${shellRelative}`);
    }
  }
  return spellings;
}

/**
 * Deny rules for Claude Code. Read rules cover the built-in readers (also
 * Grep and Glob); Edit rules cover every file-editing tool, Write included,
 * and Claude Code warns on a Write(path) rule. Bash rules only refuse a
 * command that spells a protected path out; `cd` into the data home and a
 * relative path, globs (`secret?/`) or quoting (`"$HOME"/…`) get past them.
 * Only Claude's sandbox, when the user enables it, stops those.
 */
export function claudeAgentSecretDenyRules(
  path: AgentPathOps,
  paths: AgentProtectedPaths,
  homeDir: string | undefined,
): ReadonlyArray<string> {
  const rules: Array<string> = [];
  // Account homes added after this is computed: `*` stands for any account id.
  const later =
    paths.accountHomes === undefined
      ? undefined
      : accountHomeStores(path, path.join(paths.accountHomes, "*"));
  for (const directory of [...paths.directories, ...(later?.directories ?? [])]) {
    const rulePath = claudeRulePath(directory);
    rules.push(`Read(${rulePath})`, `Read(${rulePath}/**)`, `Edit(${rulePath}/**)`);
  }
  for (const file of [...paths.files, ...(later?.files ?? [])]) {
    const rulePath = claudeRulePath(file);
    rules.push(`Read(${rulePath})`, `Edit(${rulePath})`);
  }
  // Bash rules match command text. A folder is matched as the folder itself
  // at the end of the text or followed by `/`, so a sibling such as
  // `secrets-backup` is not refused; a file is matched as a substring, so
  // `studio-fleet.json.bak` is refused too.
  for (const directory of [...paths.directories, ...(later?.directories ?? [])]) {
    for (const spelling of shellSpellings(path, directory, homeDir)) {
      rules.push(`Bash(*${spelling}/*)`, `Bash(*${spelling})`);
      if (spelling.includes("\\")) rules.push(`Bash(*${spelling}\\*)`);
    }
  }
  for (const file of [...paths.files, ...(later?.files ?? [])]) {
    for (const spelling of shellSpellings(path, file, homeDir)) {
      rules.push(`Bash(*${spelling}*)`);
    }
  }
  return [...new Set(rules)];
}

const union = (existing: ReadonlyArray<string> | undefined, added: ReadonlyArray<string>) => [
  ...new Set([...(existing ?? []), ...added]),
];

/** What Claude Code is told to refuse, computed once per adapter. */
export interface ClaudeAgentSecretDeny {
  readonly rules: ReadonlyArray<string>;
  readonly sandboxPaths: ReadonlyArray<string>;
}

export function makeClaudeAgentSecretDeny(
  path: AgentPathOps,
  paths: AgentProtectedPaths,
  homeDir: string | undefined,
): ClaudeAgentSecretDeny {
  return {
    rules: claudeAgentSecretDenyRules(path, paths, homeDir),
    sandboxPaths: [...new Set([...paths.directories, ...paths.files])],
  };
}

/**
 * Adds the deny rules to the settings Claude Code receives as `--settings`.
 * Existing rules and sandbox paths are kept; user, project and local settings
 * files are separate sources Claude Code merges itself, so they are untouched.
 * The sandbox paths take effect only when the user has Claude's sandbox on.
 */
export function withClaudeAgentSecretDenySettings(
  settings: ClaudeSdkSettings,
  deny: ClaudeAgentSecretDeny,
  extraDenyWrite?: ReadonlyArray<string>,
): ClaudeSdkSettings {
  const permissions = settings.permissions ?? {};
  const sandbox = settings.sandbox ?? {};
  const filesystem = sandbox.filesystem ?? {};
  const denyWritePaths =
    sandbox.enabled === true && extraDenyWrite !== undefined && extraDenyWrite.length > 0
      ? [...deny.sandboxPaths, ...extraDenyWrite]
      : deny.sandboxPaths;
  return {
    ...settings,
    permissions: { ...permissions, deny: union(permissions.deny, deny.rules) },
    sandbox: {
      ...sandbox,
      ...(sandbox.enabled === true ? { allowUnsandboxedCommands: false } : {}),
      filesystem: {
        ...filesystem,
        denyRead: union(filesystem.denyRead, deny.sandboxPaths),
        denyWrite: union(filesystem.denyWrite, denyWritePaths),
      },
    },
  };
}

const CLAUDE_MANAGED_SETTINGS_PATHS: ReadonlyArray<string> = [
  "/Library/Application Support/ClaudeCode/managed-settings.json",
  "/etc/claude-code/managed-settings.json",
];

/**
 * Resolves the user-level Claude Code `settings.json` path(s) for a session,
 * honoring `CLAUDE_CONFIG_DIR` (resolved relative to `cwd` when not absolute,
 * including an empty value which the SDK resolves against `cwd`) as well as
 * the fallback `$HOME/.claude/settings.json`.
 */
export function resolveClaudeUserSettingsPaths(input: {
  readonly claudeConfigDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly homeDir?: string | undefined;
}): ReadonlyArray<string> {
  const paths: Array<string> = [];
  const cwd = input.cwd?.trim();
  if (input.claudeConfigDir !== undefined) {
    const rawConfigDir = input.claudeConfigDir.trim();
    const resolvedDir =
      rawConfigDir.length > 0 && NodePath.isAbsolute(rawConfigDir)
        ? rawConfigDir
        : cwd
          ? NodePath.resolve(cwd, rawConfigDir)
          : NodePath.resolve(rawConfigDir);
    const configSettings = NodePath.join(resolvedDir, "settings.json");
    if (!paths.includes(configSettings)) {
      paths.push(configSettings);
    }
  }
  const home = input.homeDir?.trim();
  if (home) {
    const homeSettings = NodePath.join(home, ".claude", "settings.json");
    if (!paths.includes(homeSettings)) {
      paths.push(homeSettings);
    }
  }
  return paths;
}

/**
 * Inspects active Claude Code `settingSources` files on disk for any
 * `sandbox.excludedCommands` entry. Fails closed (returns `true`) if an
 * existing settings file cannot be read or parsed, or if alternate settings
 * selectors (`CLAUDE_CONFIG_DIR=""`, `CLAUDE_CODE_USE_COWORK_PLUGINS`,
 * `CLAUDE_CODE_MANAGED_SETTINGS_PATH`) or managed settings files could supply
 * `excludedCommands`, so Persi keeps its outer macOS Seatbelt active.
 */
export function claudeSettingSourcesHaveExcludedCommands(input: {
  readonly settingSources?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): boolean {
  // Blank CLAUDE_CONFIG_DIR or cowork/managed settings overrides can redirect Claude
  // to alternate settings files (e.g. cowork_settings.json); fail closed.
  if (input.claudeConfigDir !== undefined && input.claudeConfigDir.trim() === "") {
    return true;
  }
  if (
    Boolean(input.env?.CLAUDE_CODE_USE_COWORK_PLUGINS?.trim()) ||
    Boolean(input.env?.CLAUDE_CODE_MANAGED_SETTINGS_PATH?.trim())
  ) {
    return true;
  }
  const sources = new Set(input.settingSources ?? ["user", "project", "local"]);
  const candidateFiles: Array<string> = [...CLAUDE_MANAGED_SETTINGS_PATHS];
  const cwd = input.cwd?.trim();
  if (sources.has("user")) {
    candidateFiles.push(
      ...resolveClaudeUserSettingsPaths({
        claudeConfigDir: input.claudeConfigDir,
        cwd,
        homeDir: input.homeDir,
      }),
    );
  }
  if (sources.has("project") && cwd) {
    candidateFiles.push(NodePath.join(cwd, ".claude", "settings.json"));
  }
  if (sources.has("local") && cwd) {
    candidateFiles.push(NodePath.join(cwd, ".claude", "settings.local.json"));
  }
  for (const filePath of candidateFiles) {
    let raw: string;
    try {
      raw = NodeFS.readFileSync(filePath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return true;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return true;
      }
      const sandbox = (parsed as { readonly sandbox?: unknown }).sandbox;
      if (sandbox === undefined || sandbox === null) continue;
      if (typeof sandbox !== "object" || Array.isArray(sandbox)) return true;
      const excluded = (sandbox as { readonly excludedCommands?: unknown }).excludedCommands;
      if (
        Array.isArray(excluded) ? excluded.length > 0 : excluded !== undefined && excluded !== null
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/** The Claude deny settings for this server's real (and link-resolved) credential paths. */
export const claudeAgentSecretDenyForConfig = Effect.fn("AgentProtectedPaths.claudeDeny")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: AgentPathOps;
    readonly config: Pick<
      ServerConfig.ServerConfig["Service"],
      "baseDir" | "stateDir" | "secretsDir"
    >;
    readonly homeDir: string | undefined;
  }) {
    const paths = yield* expandAgentProtectedPaths(
      input.fileSystem,
      input.path,
      yield* withAccountHomes(
        input.fileSystem,
        input.path,
        agentProtectedPathsForConfig(input.config, input.path),
      ),
    );
    return makeClaudeAgentSecretDeny(input.path, paths, input.homeDir);
  },
);

/**
 * Resolves all protected credential paths for `config` (including extra account
 * homes and link-resolved canonical spellings) for OS sandbox enforcement.
 */
export const resolveAgentProtectedPathsForConfig = Effect.fn(
  "AgentProtectedPaths.resolveForConfig",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: AgentPathOps;
  readonly config: Pick<
    ServerConfig.ServerConfig["Service"],
    "baseDir" | "stateDir" | "secretsDir"
  >;
}) {
  return yield* expandAgentProtectedPaths(
    input.fileSystem,
    input.path,
    yield* withAccountHomes(
      input.fileSystem,
      input.path,
      agentProtectedPathsForConfig(input.config, input.path),
    ),
  );
});

function resolvePathSync(target: string): string {
  let current = NodePath.resolve(target);
  const missing: Array<string> = [];
  let linkHops = 0;
  while (true) {
    try {
      const real = NodeFS.realpathSync(current);
      return NodePath.join(real, ...missing);
    } catch {
      // Fall through to dangling symlink or missing parent lookup.
    }
    try {
      const link = NodeFS.readlinkSync(current);
      if (linkHops < MAX_LINK_HOPS) {
        linkHops++;
        current = NodePath.resolve(NodePath.dirname(current), link);
        continue;
      }
    } catch {
      // Not a symlink.
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    missing.unshift(pathBaseName(current));
    current = parent;
  }
  return NodePath.join(current, ...missing);
}

function pathBaseName(value: string): string {
  return NodePath.basename(value);
}

/**
 * Synchronous counterpart of {@link resolveAgentProtectedPathsForConfig} for
 * spawn hooks that must return a child process synchronously (e.g. Claude SDK).
 */
export function resolveAgentProtectedPathsSync(
  config: Pick<ServerConfig.ServerConfig["Service"], "baseDir" | "stateDir" | "secretsDir">,
): AgentProtectedPaths {
  const base = agentProtectedPathsForConfig(config, NodePath);
  const directories = [...base.directories];
  const files = [...base.files];
  if (base.accountHomes !== undefined) {
    try {
      const names = NodeFS.readdirSync(base.accountHomes).filter(isAccountHomeId).toSorted();
      for (const name of names) {
        const home = accountHomeStores(NodePath, NodePath.join(base.accountHomes, name));
        directories.push(...home.directories);
        files.push(...home.files);
      }
    } catch {
      // No extra account homes directory yet.
    }
  }
  const expand = (entries: ReadonlyArray<string>) => [
    ...new Set(entries.flatMap((entry) => [NodePath.resolve(entry), resolvePathSync(entry)])),
  ];
  return {
    directories: expand(directories),
    files: expand(files),
    accountHomes: base.accountHomes,
    ownAntigravityDir: base.ownAntigravityDir,
  };
}
