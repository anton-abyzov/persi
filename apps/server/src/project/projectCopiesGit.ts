// @effect-diagnostics nodeBuiltinImport:off - plain promises over real Git, like projectSyncGit.ts.
/**
 * Read-only Git hardening for project-copy discovery and adoption (1543).
 *
 * Neutralizes repo-local and inherited clean/smudge/process filters, diff textconv/external
 * commands, and core command hooks via `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
 * (which never splits filter subsection names containing `=`), refuses unreadable or non-UTF-8
 * config probes, prevents parent `git status` from executing submodule filters
 * (`--ignore-submodules=dirty`) while enumerating initialized submodules from the Git index so
 * skipped folders (e.g. `vendor/`, depth > 3, nested submodules) are scanned safely, and avoids
 * false-positive uncommitted counts on clean Git LFS checkouts whose mtime changed.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  PROJECT_SYNC_MAX_REPOSITORIES,
  type ProjectSyncRepositoryStatus,
} from "@specweave-studio/contracts";
import { syncRepositories } from "../fleet/ProjectSync.ts";
import { scanProjectRepositories } from "../fleet/projectSyncScan.ts";

import { readRepositoryStatus } from "../fleet/projectSyncFacts.ts";
import {
  branchAndHead,
  configCount,
  type SyncGit,
  type SyncRepository,
} from "../fleet/projectSyncGit.ts";

const GIT_UNSAFE_CONFIG_REGEX =
  "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command)|diff\\.external|core\\.(pager|editor|sshCommand|askPass|gitProxy))$";

const BASELINE_SAFE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["diff.external", ""],
  ["core.sshCommand", ""],
  ["core.askPass", ""],
  ["core.gitProxy", ""],
];

export const FILTER_DISABLED_STATUS_SENTINEL =
  "Uncommitted status skipped because active Git filters were disabled.";

function filterNameFromConfigKey(key: string): string | null {
  const lower = key.toLowerCase();
  if (!lower.startsWith("filter.")) return null;
  const lastDot = key.lastIndexOf(".");
  if (lastDot <= "filter.".length) return null;
  const suffix = lower.slice(lastDot + 1);
  if (suffix !== "clean" && suffix !== "smudge" && suffix !== "process" && suffix !== "required") {
    return null;
  }
  return key.slice("filter.".length, lastDot);
}

function modifiedTrackedPathsFromPorcelainZ(stdout: string): Array<string> {
  const fields = stdout.split("\0");
  const paths: Array<string> = [];
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy !== "??" && xy !== "!!") {
      paths.push(filePath);
    }
    if (/[RC]/.test(xy)) i += 1;
  }
  return paths;
}

/**
 * Checks via read-only `git check-attr -z filter` whether any reported modified tracked path
 * relies on one of the disabled `filter.<name>.*` drivers (e.g. Git LFS after `cp -r`).
 * Fails closed (`true`) if `check-attr` itself cannot run cleanly or emits non-UTF-8 paths.
 */
async function anyPathUsesDisabledFilter(
  base: SyncGit,
  cwd: string,
  paths: ReadonlyArray<string>,
  disabledFilters: ReadonlySet<string>,
  options: Parameters<SyncGit>[2],
): Promise<boolean> {
  if (paths.length === 0 || disabledFilters.size === 0) return false;
  // Batch in chunks to avoid hitting OS argv limits on huge dirty repos.
  const CHUNK = 128;
  for (let offset = 0; offset < paths.length; offset += CHUNK) {
    const slice = paths.slice(offset, offset + CHUNK);
    const check = await base(cwd, ["check-attr", "-z", "filter", "--", ...slice], options).catch(
      () => null,
    );
    if (!check || check.code !== 0 || check.invalidUtf8 === true) return true;
    const tokens = check.stdout.split("\0");
    // Format per entry: <path>\0<attr>\0<value>\0
    for (let idx = 0; idx + 2 < tokens.length; idx += 3) {
      const value = tokens[idx + 2] ?? "";
      if (value && value !== "unspecified" && value !== "unset" && disabledFilters.has(value)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Wraps an offline `SyncGit` runner so read-only `status`/`diff`/`ls-files` calls:
 * 1. Never recurse into submodule working trees (`--ignore-submodules=dirty`).
 * 2. Refuse when config probing fails or contains non-UTF-8 bytes (preventing key-override bypass).
 * 3. Override every repo/inherited filter, diff textconv/external, and core hook key using
 *    `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` (immune to `=` in filter names).
 * 4. Signal `FILTER_DISABLED_STATUS_SENTINEL` when a modified tracked file carries a disabled
 *    `filter=<name>` attribute (e.g. clean Git LFS files whose mtime changed), so the caller
 *    reports uncommitted status as unchecked rather than falsely dirty.
 */
export function safeReadOnlyGit(base: SyncGit): SyncGit {
  return async (cwd, args, options) => {
    const isStatus = args.includes("status");
    const needsFilterGuard = isStatus || args.includes("diff") || args.includes("ls-files");
    if (!needsFilterGuard) return base(cwd, args, options);

    const probe = await base(
      cwd,
      ["config", "--includes", "--name-only", "-z", "--get-regexp", GIT_UNSAFE_CONFIG_REGEX],
      options,
    );
    if ((probe.code !== 0 && probe.code !== 1) || probe.invalidUtf8 === true) {
      return { code: 1, stdout: "", stderr: "Refused Git status after unreadable config." };
    }

    const seen = new Set<string>();
    const pairs: Array<readonly [string, string]> = [...BASELINE_SAFE_CONFIG];
    const disabledFilters = new Set<string>();
    for (const chunk of probe.stdout.split("\0")) {
      for (const raw of chunk.split(/\r?\n/u)) {
        const key = raw.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const filterName = filterNameFromConfigKey(key);
        if (filterName !== null) disabledFilters.add(filterName);
        pairs.push([key, key.toLowerCase().endsWith(".required") ? "false" : ""]);
      }
    }

    const inherited = { ...process.env, ...options?.env };
    const baseCount = configCount(inherited);
    if (baseCount === null) {
      return { code: 1, stdout: "", stderr: "Refused Git status with invalid GIT_CONFIG_COUNT." };
    }

    const nextEnv: Record<string, string | undefined> = {
      ...options?.env,
      GIT_CONFIG_COUNT: String(baseCount + pairs.length),
    };
    for (let i = 0; i < pairs.length; i += 1) {
      const [key, value] = pairs[i]!;
      nextEnv[`GIT_CONFIG_KEY_${baseCount + i}`] = key;
      nextEnv[`GIT_CONFIG_VALUE_${baseCount + i}`] = value;
    }

    let safeArgs = args.map((arg) =>
      arg === "--ignore-submodules=none" ? "--ignore-submodules=dirty" : arg,
    );
    if (isStatus && !safeArgs.some((arg) => arg.startsWith("--ignore-submodules"))) {
      safeArgs = [...safeArgs, "--ignore-submodules=dirty"];
    }

    const result = await base(cwd, safeArgs, { ...options, env: nextEnv });
    if (isStatus && result.code === 0 && disabledFilters.size > 0) {
      if (result.invalidUtf8 === true) {
        return { code: 1, stdout: "", stderr: FILTER_DISABLED_STATUS_SENTINEL };
      }
      if (result.stdout.length > 0) {
        const modifiedTracked = modifiedTrackedPathsFromPorcelainZ(result.stdout);
        if (
          modifiedTracked.length > 0 &&
          (await anyPathUsesDisabledFilter(base, cwd, modifiedTracked, disabledFilters, options))
        ) {
          return { code: 1, stdout: "", stderr: FILTER_DISABLED_STATUS_SENTINEL };
        }
      }
    }
    return result;
  };
}

/**
 * Reads repository sync status using `safeReadOnlyGit`. When uncommitted status was skipped
 * because an active filter (e.g. Git LFS) was disabled, preserves `branch` and `head` while
 * marking `unread: true` so clean LFS copies are never misreported as having uncommitted work.
 */
export async function readSafeRepositoryStatus(
  git: SyncGit,
  repository: SyncRepository,
): Promise<ProjectSyncRepositoryStatus> {
  const status = await readRepositoryStatus(git, repository);
  if (status.unread !== true || repository.unread === true) return status;
  const bh = await branchAndHead(git, repository.cwd).catch(() => null);
  if (!bh || bh.unread) return status;
  return {
    path: repository.path,
    branch: bh.branch,
    head: bh.head,
    clean: false,
    unread: true,
  };
}

const STATUS_PARALLEL = 4;

function isSafeSubmoduleRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function isInsideRealRoot(realRoot: string, candidate: string): boolean {
  const rel = NodePath.relative(realRoot, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

/**
 * Discovers initialized Git submodules (`160000` gitlinks in the index) missed by the bounded
 * folder walk (e.g. under `vendor/`, deeper than 3 levels, or nested inside another submodule).
 * Because `safeReadOnlyGit` passes `--ignore-submodules=dirty` to prevent parent `git status`
 * from executing submodule filters, enumerating gitlinks here ensures dirty submodule worktrees
 * are still scanned safely under `safeReadOnlyGit` (or marked `limited` when capped/unreadable).
 */
async function discoverMissedSubmodulePaths(
  git: SyncGit,
  realFolder: string,
  initialPaths: ReadonlyArray<string>,
  expired: () => boolean,
): Promise<{
  readonly paths: ReadonlyArray<string>;
  readonly limited: boolean;
}> {
  const seen = new Set<string>(initialPaths);
  const queue: Array<string> = [...initialPaths];
  let limited = false;

  while (queue.length > 0) {
    if (expired()) {
      limited = true;
      break;
    }
    const rel = queue.shift()!;
    const cwd = rel === "." ? realFolder : NodePath.join(realFolder, ...rel.split("/"));
    const ls = await git(cwd, ["ls-files", "--stage", "-z"], { allowFailure: true }).catch(
      () => null,
    );
    if (!ls || ls.code !== 0 || ls.invalidUtf8 === true) {
      limited = true;
      continue;
    }
    for (const entry of ls.stdout.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const subRel = entry.slice(tab + 1);
      if (!isSafeSubmoduleRelativePath(subRel)) {
        limited = true;
        continue;
      }
      const fullRel = rel === "." ? subRel : `${rel}/${subRel}`;
      if (seen.has(fullRel)) continue;

      const subFull = NodePath.join(realFolder, ...fullRel.split("/"));
      const hasGit = await NodeFSP.lstat(NodePath.join(subFull, ".git")).then(
        () => true,
        () => false,
      );
      // Uninitialized submodule has no local checkout or uncommitted work.
      if (!hasGit) continue;

      const realSub = await NodeFSP.realpath(subFull).catch(() => null);
      if (realSub === null || realSub !== subFull || !isInsideRealRoot(realFolder, realSub)) {
        limited = true;
        continue;
      }

      if (seen.size >= PROJECT_SYNC_MAX_REPOSITORIES) {
        limited = true;
        break;
      }
      seen.add(fullRel);
      queue.push(fullRel);
    }
  }

  const nested = Array.from(seen)
    .filter((p) => p !== ".")
    .toSorted();
  return {
    paths: [".", ...nested],
    limited,
  };
}

function withDeadlineGit(git: SyncGit, deadlineMs: number | undefined, now: () => number): SyncGit {
  if (deadlineMs === undefined) return git;
  return (cwd, args, options) => {
    const remaining = deadlineMs - now();
    if (remaining <= 0) {
      return Promise.reject(new Error("Project copy check time limit reached."));
    }
    const clampedTimeout = Math.max(250, Math.min(options?.timeoutMs ?? 2_000, remaining));
    return git(cwd, args, { ...options, timeoutMs: clampedTimeout });
  };
}

export async function readFolderRepositoryStatuses(
  git: SyncGit,
  folder: string,
  budget?: { readonly deadlineMs: number; readonly now: () => number },
): Promise<{
  readonly repositories: ReadonlyArray<ProjectSyncRepositoryStatus>;
  readonly scanLimited: boolean;
  readonly timedOut: boolean;
}> {
  const expired = () => budget !== undefined && budget.now() >= budget.deadlineMs;
  if (expired()) {
    return {
      repositories: [{ path: ".", branch: null, head: null, clean: false, unread: true }],
      scanLimited: true,
      timedOut: true,
    };
  }
  const statusGit = budget ? withDeadlineGit(git, budget.deadlineMs, budget.now) : git;
  const scanned = await scanProjectRepositories(folder).catch(() => ({
    paths: ["."],
    scanLimited: true,
    cloneStaging: [],
  }));
  if (expired()) {
    return {
      repositories: scanned.paths.map((path) => ({
        path,
        branch: null,
        head: null,
        clean: false,
        unread: true,
      })),
      scanLimited: true,
      timedOut: true,
    };
  }
  const realFolder = await NodeFSP.realpath(folder).catch(() => null);
  const subScan =
    realFolder !== null
      ? await discoverMissedSubmodulePaths(statusGit, realFolder, scanned.paths, expired)
      : { paths: scanned.paths, limited: true };
  if (expired()) {
    return {
      repositories: subScan.paths.map((path) => ({
        path,
        branch: null,
        head: null,
        clean: false,
        unread: true,
      })),
      scanLimited: true,
      timedOut: true,
    };
  }
  const repos = await syncRepositories(statusGit, folder, subScan.paths).catch(() => [
    { path: ".", cwd: folder, unread: true as const },
  ]);
  const statuses: Array<ProjectSyncRepositoryStatus> = new Array(repos.length);
  let next = 0;
  let timedOut = expired();
  const worker = async () => {
    while (next < repos.length) {
      const index = next++;
      const repo = repos[index]!;
      if (expired()) {
        timedOut = true;
        statuses[index] = { path: repo.path, branch: null, head: null, clean: false, unread: true };
        continue;
      }
      statuses[index] = await readSafeRepositoryStatus(statusGit, repo);
      if (expired()) timedOut = true;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STATUS_PARALLEL, Math.max(1, repos.length)) }, worker),
  );
  return {
    repositories: statuses,
    scanLimited: scanned.scanLimited || subScan.limited || timedOut,
    timedOut,
  };
}

export async function computeIdentityRevision(input: {
  readonly canonicalPath: string;
  readonly repositoryKey: string | null;
  readonly projectRelativePath: string | null;
  readonly isLinkedWorktree: boolean;
}): Promise<string> {
  const stat = await NodeFSP.lstat(input.canonicalPath).catch(() => null);
  const payload = JSON.stringify({
    path: input.canonicalPath,
    dev: stat?.dev ?? null,
    ino: stat?.ino ?? null,
    repositoryKey: input.repositoryKey,
    projectRelativePath: input.projectRelativePath,
    isLinkedWorktree: input.isLinkedWorktree,
  });
  return NodeCrypto.createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

export async function computeCandidateRevision(input: {
  readonly canonicalPath: string;
  readonly repositoryKey: string | null;
  readonly projectRelativePath: string | null;
  readonly isLinkedWorktree: boolean;
  readonly scanLimited: boolean;
  readonly repositories: ReadonlyArray<ProjectSyncRepositoryStatus>;
}): Promise<string> {
  const stat = await NodeFSP.lstat(input.canonicalPath).catch(() => null);
  const identityPayload = JSON.stringify({
    path: input.canonicalPath,
    dev: stat?.dev ?? null,
    ino: stat?.ino ?? null,
    repositoryKey: input.repositoryKey,
    projectRelativePath: input.projectRelativePath,
    isLinkedWorktree: input.isLinkedWorktree,
    scanLimited: input.scanLimited,
    repositories: input.repositories.map((repo) => ({
      path: repo.path,
      branch: repo.branch,
      head: repo.head,
      clean: repo.clean,
      unread: repo.unread ?? false,
      uncommitted: repo.uncommitted ?? null,
      upstream: repo.upstream ?? null,
      ahead: repo.ahead ?? null,
      behind: repo.behind ?? null,
    })),
  });
  return NodeCrypto.createHash("sha256").update(identityPayload).digest("hex").slice(0, 32);
}
