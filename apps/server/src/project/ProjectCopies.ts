// @effect-diagnostics nodeBuiltinImport:off - bounded directory walk needs Dirent, lstat and realpath without following symlinks
/**
 * Bounded read-only discovery of existing project copies on this machine, plus
 * guarded link-only adoption of an unregistered folder (1543).
 *
 * Discovery reads registered projects, the suggested destination path and
 * bounded project roots without cloning, fetching, writing disk or registering
 * projects. Every Git read uses `offlineGit` (`GIT_ALLOW_PROTOCOL=""` and
 * `protocol.allow=never`), so no network Git command can run.
 *
 * Adoption requires a short-lived destination-issued handle bound to caller,
 * environment, authorized root, canonical path, repository identity,
 * project-relative path and comparison revision. Concurrent adoptions serialize
 * per canonical path and persist a durable receipt keyed by `operationId` so
 * retries are idempotent across restarts while intervening registrations return to review.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  type EnvironmentId,
  PROJECT_COPIES_MAX_CANDIDATES,
  PROJECT_COPIES_MAX_DEPTH,
  PROJECT_COPIES_MAX_ENTRIES,
  PROJECT_COPIES_MAX_MS,
  type ProjectCopiesAdoptInput,
  type ProjectCopiesAdoptResult,
  type ProjectCopiesDiscoverInput,
  type ProjectCopiesDiscoverResult,
  ProjectCopiesError,
  type ProjectCopiesLimitReason,
  type ProjectCopyCandidate,
  type ProjectCopySuggestedPathState,
  ProjectId,
  type ProjectSyncRepositoryStatus,
  type RepositoryIdentity,
  repositoryRelativePathOf,
} from "@specweave-studio/contracts";
import { repositoryKeyOf, sameRepositoryPlace } from "@specweave-studio/shared/existingCopy";
import { normalizeGitRemoteUrl } from "@specweave-studio/shared/git";
import * as KeyedLock from "@specweave-studio/shared/KeyedLock";
import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { namedLikeCloneStaging } from "../fleet/cloneStaging.ts";
import { runGit } from "../fleet/folderTransfer/git.ts";
import { canonicalOrigin, safeRelativePath } from "../fleet/handoffGitTypes.ts";
import { isLocalAddress, readRepositoryStatus } from "../fleet/projectSyncFacts.ts";
import { offlineGit, type SyncGit } from "../fleet/projectSyncGit.ts";
import { syncRepositories } from "../fleet/ProjectSync.ts";
import { scanProjectRepositories } from "../fleet/projectSyncScan.ts";
import * as WorkspaceSensitivePaths from "../workspace/WorkspaceSensitivePaths.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import { originUrlFromConfig } from "./projectFingerprint.ts";
import * as ProjectService from "./ProjectService.ts";
import { projectMutationAs, type ProjectCallSession } from "./ProjectSessionCalls.ts";
import { isScratchWorkspaceRoot } from "./scratchProject.ts";

/** Directories skipped during bounded project-root discovery. */
const SKIPPED_DIRS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "Pods",
  "bower_components",
  "__pycache__",
  "DerivedData",
]);

const HANDLE_TTL_MS = 10 * 60_000;
const MAX_HANDLES = 512;
const MAX_RECEIPTS = 500;
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STATUS_PARALLEL = 4;

export interface ProjectCopiesCaller {
  /** Opaque caller binding derived from the authenticated session; never from client input. */
  readonly callerKey: string;
}

export interface ProjectCopiesAdoptCaller extends ProjectCopiesCaller {
  readonly session: ProjectCallSession;
  readonly temporarySessionIdOf: (sessionId: string) => Effect.Effect<string | undefined>;
  readonly folderOwnerUntrusted: (folder: string) => Effect.Effect<boolean>;
}

export interface ProjectCopiesLimits {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxMs?: number;
  readonly maxCandidates?: number;
  readonly handleTtlMs?: number;
}

export interface ProjectCopiesOptions {
  readonly git?: SyncGit;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly limits?: ProjectCopiesLimits;
  /** Override search roots in tests to isolate from the developer's home directory. */
  readonly searchRoots?: ReadonlyArray<string>;
  readonly receiptsPath?: string;
}

interface InspectionHandleRecord {
  readonly handle: string;
  readonly callerKey: string;
  readonly environmentId: EnvironmentId;
  readonly authorizedRoot: string;
  readonly canonicalPath: string;
  readonly repoRoot: string;
  readonly repositoryKey: string;
  readonly projectRelativePath: string;
  readonly isLinkedWorktree: boolean;
  readonly revision: string;
  readonly expiresAt: number;
}

interface AdoptionReceiptRecord {
  readonly callerKey: string;
  readonly environmentId: string;
  readonly canonicalPath: string;
  readonly projectId: string;
  readonly revision: string;
  readonly createdAt: string;
}

interface PersistedReceiptsFile {
  readonly version: 1;
  readonly receipts: Record<string, AdoptionReceiptRecord>;
}

interface GitCheckoutInfo {
  readonly repoRoot: string;
  readonly commonDir: string;
  readonly repositoryKey: string | null;
  readonly isLinkedWorktree: boolean;
}

/**
 * Credential-free canonical remote identity suitable for matching across machines.
 * Rejects local paths, `file://` URLs, loopback hosts and malformed values.
 */
export function portableRepositoryKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const normalized = normalizeGitRemoteUrl(trimmed);
  if (!normalized || normalized.startsWith("file://") || normalized.startsWith("/")) return null;
  if (/^[a-zA-Z]:[\\/]/u.test(normalized)) return null;
  const canonical = canonicalOrigin(trimmed);
  if (canonical !== null && isLocalAddress(canonical)) return null;
  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  const host = parts[0]!;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^(127|0)(\.\d{1,3}){3}$/u.test(host) ||
    !host.includes(".")
  ) {
    return null;
  }
  return normalized;
}

/** Canonical remote key from a source `RepositoryIdentity`, reusing `existingCopy.repositoryKeyOf`. */
export function sourceRepositoryKeyOf(
  identity: RepositoryIdentity | null | undefined,
): string | null {
  if (!identity) return null;
  const key = repositoryKeyOf({ repositoryIdentity: identity });
  if (!key) return null;
  return portableRepositoryKey(key);
}

/**
 * Normalizes a project-relative location inside a repository (`""` for root, null when invalid).
 * Note: an explicit `null` input means the source's relative place is unknown (handled by callers
 * as `identitySupported = false`, never coerced to repository root `""`).
 */
export function normalizeProjectRelativePath(value: string | undefined): string | null {
  if (value === undefined) return "";
  const trimmed = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/gu, "");
  if (trimmed === "" || trimmed === ".") return "";
  return safeRelativePath(trimmed) ? trimmed : null;
}

function expandHome(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function isSameOrChildPath(parent: string, target: string): boolean {
  const rel = NodePath.relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function hasForbiddenGitOrStagingSegment(targetPath: string): boolean {
  const segments = targetPath.split(/[\\/]+/u).filter((part) => part.length > 0);
  return segments.some((segment) => segment === ".git" || namedLikeCloneStaging(segment));
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  return NodeFSP.realpath(targetPath).catch(() => null);
}

/**
 * Verifies every path segment from `ancestor` down to `target` is a real directory
 * (no symlink escape) and returns the canonical path.
 */
async function resolveNoSymlinkPath(
  ancestor: string,
  relativeSegments: ReadonlyArray<string>,
): Promise<string | null> {
  const realAncestor = await safeRealpath(ancestor);
  if (realAncestor === null) return null;
  let current = realAncestor;
  for (const segment of relativeSegments) {
    if (!segment || segment === "." || segment === ".." || segment === ".git") return null;
    const next = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(next).catch(() => null);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return null;
    current = next;
  }
  const realFinal = await safeRealpath(current);
  if (realFinal !== current || !isSameOrChildPath(realAncestor, realFinal)) return null;
  return realFinal;
}

async function readGitCheckoutAt(repoDir: string): Promise<GitCheckoutInfo | null> {
  const repoStat = await NodeFSP.lstat(repoDir).catch(() => null);
  if (repoStat === null || repoStat.isSymbolicLink() || !repoStat.isDirectory()) return null;
  const realRepoDir = await safeRealpath(repoDir);
  if (realRepoDir === null) return null;

  const dotGit = NodePath.join(realRepoDir, ".git");
  const stat = await NodeFSP.lstat(dotGit).catch(() => null);
  if (stat === null || stat.isSymbolicLink()) return null;
  let commonDir: string | null = null;
  let isLinkedWorktree = false;
  if (stat.isDirectory()) {
    const realDotGit = await safeRealpath(dotGit);
    if (realDotGit !== dotGit) return null;
    commonDir = realDotGit;
  } else if (stat.isFile()) {
    const raw = await NodeFSP.readFile(dotGit, "utf8").catch(() => null);
    const pointer = raw ? /^gitdir:\s*(.+)\s*$/mu.exec(raw)?.[1]?.trim() : undefined;
    if (!pointer) return null;
    const gitDir = NodePath.resolve(realRepoDir, pointer);
    const gitDirStat = await NodeFSP.lstat(gitDir).catch(() => null);
    if (gitDirStat === null || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      return null;
    }
    const gitDirReal = await safeRealpath(gitDir);
    if (gitDirReal === null) return null;
    // Reject `.git` files without `commondir` (e.g. Git submodules pointing into `.git/modules/...`)
    // so submodule internals are never mistaken for standalone checkouts.
    const commonRaw = await NodeFSP.readFile(NodePath.join(gitDirReal, "commondir"), "utf8").catch(
      () => null,
    );
    const commonRel = commonRaw?.trim();
    if (!commonRel) return null;
    const resolvedCommon = await safeRealpath(NodePath.resolve(gitDirReal, commonRel));
    if (resolvedCommon === null) return null;
    // Linked worktree metadata lives under `<commonDir>/worktrees/<name>` and points back to `<worktree>/.git`.
    if (!isSameOrChildPath(NodePath.join(resolvedCommon, "worktrees"), gitDirReal)) return null;
    const backPointerRaw = await NodeFSP.readFile(
      NodePath.join(gitDirReal, "gitdir"),
      "utf8",
    ).catch(() => null);
    const backPointer = backPointerRaw?.trim();
    if (!backPointer) return null;
    const backTarget = await safeRealpath(NodePath.resolve(gitDirReal, backPointer));
    if (backTarget !== dotGit) return null;
    isLinkedWorktree = true;
    commonDir = resolvedCommon;
  }
  if (commonDir === null) return null;
  const configPath = NodePath.join(commonDir, "config");
  const configStat = await NodeFSP.lstat(configPath).catch(() => null);
  if (configStat === null || configStat.isSymbolicLink() || !configStat.isFile()) return null;
  const configText = await NodeFSP.readFile(configPath, "utf8").catch(() => null);
  const originUrl = configText ? originUrlFromConfig(configText) : null;
  return {
    repoRoot: realRepoDir,
    commonDir,
    repositoryKey: portableRepositoryKey(originUrl),
    isLinkedWorktree,
  };
}

/** Walks up from `folder` to find its enclosing Git checkout, stopping at filesystem root or symlink. */
async function findEnclosingGitCheckout(folder: string): Promise<GitCheckoutInfo | null> {
  let current = folder;
  for (let depth = 0; depth <= 16; depth += 1) {
    const checkout = await readGitCheckoutAt(current);
    if (checkout !== null) return checkout;
    const parent = NodePath.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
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

async function readFolderRepositoryStatuses(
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
  const repos = await syncRepositories(statusGit, folder, scanned.paths).catch(() => [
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
      statuses[index] = await readRepositoryStatus(statusGit, repo);
      if (expired()) timedOut = true;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STATUS_PARALLEL, Math.max(1, repos.length)) }, worker),
  );
  return { repositories: statuses, scanLimited: scanned.scanLimited || timedOut, timedOut };
}

async function computeCandidateRevision(input: {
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

async function readReceiptsFile(filePath: string): Promise<Map<string, AdoptionReceiptRecord>> {
  const raw = await NodeFSP.readFile(filePath, "utf8").catch(() => null);
  if (!raw) return new Map();
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedReceiptsFile>;
    if (parsed.version !== 1 || !parsed.receipts || typeof parsed.receipts !== "object") {
      return new Map();
    }
    const entries = Object.entries(parsed.receipts).filter(
      (entry): entry is [string, AdoptionReceiptRecord] =>
        Boolean(
          entry[1] &&
          typeof entry[1].callerKey === "string" &&
          typeof entry[1].environmentId === "string" &&
          typeof entry[1].canonicalPath === "string" &&
          typeof entry[1].projectId === "string" &&
          typeof entry[1].revision === "string" &&
          typeof entry[1].createdAt === "string",
        ),
    );
    return new Map(entries);
  } catch {
    return new Map();
  }
}

async function writeReceiptsFile(
  filePath: string,
  receipts: ReadonlyMap<string, AdoptionReceiptRecord>,
  nowMs: number,
): Promise<void> {
  const cutoff = nowMs - RECEIPT_TTL_MS;
  const fresh = [...receipts.entries()]
    .filter(([, record]) => {
      const time = Date.parse(record.createdAt);
      return Number.isNaN(time) || time >= cutoff;
    })
    .slice(-MAX_RECEIPTS);
  const payload: PersistedReceiptsFile = {
    version: 1,
    receipts: Object.fromEntries(fresh),
  };
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tempPath, JSON.stringify(payload, null, 2), "utf8");
  await NodeFSP.rename(tempPath, filePath);
}

export class ProjectCopies extends Context.Service<
  ProjectCopies,
  {
    readonly discover: (
      input: ProjectCopiesDiscoverInput,
      caller: ProjectCopiesCaller,
    ) => Effect.Effect<ProjectCopiesDiscoverResult, ProjectCopiesError>;
    readonly adopt: (
      input: ProjectCopiesAdoptInput,
      caller: ProjectCopiesAdoptCaller,
    ) => Effect.Effect<ProjectCopiesAdoptResult, ProjectCopiesError>;
  }
>()("specweave-studio/project/ProjectCopies") {}

const GIT_UNSAFE_CONFIG_REGEX =
  "^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command)|diff\\.external|core\\.(pager|editor|sshCommand|askPass|gitProxy))$";

/** Neutralize repo-local clean/smudge/process filters and diff/core command hooks before read-only Git status. */
function safeReadOnlyGit(base: SyncGit): SyncGit {
  return async (cwd, args, options) => {
    const needsFilterGuard = args.some(
      (arg) => arg === "status" || arg === "diff" || arg === "ls-files",
    );
    if (!needsFilterGuard) return base(cwd, args, options);
    const probe = await base(
      cwd,
      ["config", "--includes", "--name-only", "--get-regexp", GIT_UNSAFE_CONFIG_REGEX],
      options,
    );
    if (probe.code !== 0 && probe.code !== 1) {
      return { code: 1, stdout: "", stderr: "Refused Git status after unreadable config." };
    }
    const extra: Array<string> = [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.pager=cat",
      "-c",
      "diff.external=",
      "-c",
      "core.sshCommand=",
      "-c",
      "core.askPass=",
      "-c",
      "core.gitProxy=",
    ];
    const seen = new Set<string>();
    for (const raw of probe.stdout.split(/\r?\n/u)) {
      const key = raw.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      extra.push("-c", `${key}=${key.toLowerCase().endsWith(".required") ? "false" : ""}`);
    }
    return base(cwd, [...extra, ...args], options);
  };
}

export const make = (options: ProjectCopiesOptions = {}) =>
  Effect.gen(function* () {
    const projectService = yield* ProjectService.ProjectService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const sensitivePaths = yield* WorkspaceSensitivePaths.sensitivePathGuard;

    const git = safeReadOnlyGit(offlineGit(options.git ?? runGit));
    const clock = yield* Clock.Clock;
    const homeDir = options.homeDir ?? NodeOS.homedir();
    const now = options.now ?? (() => clock.currentTimeMillisUnsafe());
    const maxDepth = options.limits?.maxDepth ?? PROJECT_COPIES_MAX_DEPTH;
    const maxEntries = options.limits?.maxEntries ?? PROJECT_COPIES_MAX_ENTRIES;
    const maxMs = options.limits?.maxMs ?? PROJECT_COPIES_MAX_MS;
    const maxCandidates = options.limits?.maxCandidates ?? PROJECT_COPIES_MAX_CANDIDATES;
    const handleTtlMs = options.limits?.handleTtlMs ?? HANDLE_TTL_MS;
    const receiptsPath =
      options.receiptsPath ?? NodePath.join(serverConfig.stateDir, "project-copies-receipts.json");

    const handles = new Map<string, InspectionHandleRecord>();
    const pathLocks = yield* KeyedLock.make<string>();
    const receiptLock = yield* KeyedLock.make<string>();

    const descriptor = yield* serverEnvironment.getDescriptor;
    const environmentId = descriptor.environmentId;
    const caseInsensitiveFs =
      descriptor.platform?.os === "darwin" || descriptor.platform?.os === "windows";
    const scratchRootOption = yield* managedFolders.scratchRoot;
    const scratchRoot = Option.isSome(scratchRootOption)
      ? awaitCanonicalOrResolve(scratchRootOption.value)
      : null;

    function pruneHandles(currentMs: number) {
      for (const [key, record] of handles) {
        if (record.expiresAt <= currentMs) handles.delete(key);
      }
      while (handles.size >= MAX_HANDLES) {
        const oldest = handles.keys().next().value;
        if (oldest === undefined) break;
        handles.delete(oldest);
      }
    }

    function mintHandle(
      record: Omit<InspectionHandleRecord, "handle" | "expiresAt">,
      currentMs: number,
    ): string {
      pruneHandles(currentMs);
      const handle = NodeCrypto.randomBytes(24).toString("base64url");
      handles.set(handle, {
        ...record,
        handle,
        expiresAt: currentMs + handleTtlMs,
      });
      return handle;
    }

    async function isUnsafeFolderPath(candidatePath: string): Promise<string | null> {
      const normalized = NodePath.resolve(candidatePath);
      const parsed = NodePath.parse(normalized);
      if (normalized === parsed.root) {
        return "Filesystem root cannot be adopted as a project folder.";
      }
      const realHome = (await safeRealpath(homeDir)) ?? NodePath.resolve(homeDir);
      if (normalized === realHome || normalized === NodePath.resolve(homeDir)) {
        return "Home directory cannot be adopted as a project folder.";
      }
      if (hasForbiddenGitOrStagingSegment(normalized)) {
        return "Git internal folders and clone staging directories cannot be adopted.";
      }
      const realScratchRoot =
        scratchRoot !== null ? ((await safeRealpath(scratchRoot)) ?? scratchRoot) : null;
      if (
        isScratchWorkspaceRoot(serverConfig.baseDir, normalized) ||
        (realScratchRoot !== null && isSameOrChildPath(realScratchRoot, normalized))
      ) {
        return "Scratch folders cannot be adopted as a project.";
      }
      if (
        sensitivePaths.isDenied(normalized, "read") ||
        sensitivePaths.isDenied(normalized, "write")
      ) {
        return "Protected or sensitive system folders cannot be adopted.";
      }
      return null;
    }

    async function resolveRealDirectory(
      rawPath: string,
      opts?: { readonly allowSymlinkRoot?: boolean },
    ): Promise<{
      readonly canonical: string | null;
      readonly unsafeReason: string | null;
      readonly exists: boolean;
      readonly isSymlinkEscape: boolean;
    }> {
      const expanded = expandHome(rawPath, homeDir);
      const absolute = NodePath.resolve(expanded);
      const stat = await NodeFSP.lstat(absolute).catch(() => null);
      if (stat === null) {
        const unsafeReason = await isUnsafeFolderPath(absolute);
        return { canonical: null, unsafeReason, exists: false, isSymlinkEscape: false };
      }
      if (stat.isSymbolicLink()) {
        if (!opts?.allowSymlinkRoot) {
          return {
            canonical: null,
            unsafeReason: "Symlinked folders are not adopted automatically.",
            exists: true,
            isSymlinkEscape: true,
          };
        }
        const targetStat = await NodeFSP.stat(absolute).catch(() => null);
        if (targetStat === null || !targetStat.isDirectory()) {
          return {
            canonical: null,
            unsafeReason: "Symlinked root does not point to a readable folder.",
            exists: true,
            isSymlinkEscape: true,
          };
        }
      } else if (!stat.isDirectory()) {
        return {
          canonical: null,
          unsafeReason: "This path is a file, not a folder.",
          exists: true,
          isSymlinkEscape: false,
        };
      }
      const canonical = await safeRealpath(absolute);
      if (canonical === null) {
        return {
          canonical: null,
          unsafeReason: "This folder could not be resolved.",
          exists: true,
          isSymlinkEscape: false,
        };
      }
      const unsafeReason =
        (await isUnsafeFolderPath(absolute)) ?? (await isUnsafeFolderPath(canonical));
      if (unsafeReason !== null) {
        return { canonical, unsafeReason, exists: true, isSymlinkEscape: false };
      }
      if (!opts?.allowSymlinkRoot) {
        // Reject symlinks in parent segments only when canonical diverges outside the requested root.
        const absoluteParentReal = await safeRealpath(NodePath.dirname(absolute));
        const expectedCanonical =
          absoluteParentReal !== null
            ? NodePath.join(absoluteParentReal, NodePath.basename(absolute))
            : absolute;
        const matchesExpected = caseInsensitiveFs
          ? canonical.toLowerCase() === expectedCanonical.toLowerCase()
          : canonical === expectedCanonical;
        if (!matchesExpected) {
          return {
            canonical: null,
            unsafeReason: "Symlinked paths cannot be adopted automatically.",
            exists: true,
            isSymlinkEscape: true,
          };
        }
      }
      return { canonical, unsafeReason: null, exists: true, isSymlinkEscape: false };
    }

    const discover: ProjectCopies["Service"]["discover"] = Effect.fn("ProjectCopies.discover")(
      function* (input, caller) {
        const startMs = now();
        const deadlineMs = startMs + maxMs;
        const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(startMs));

        const sourceKey = sourceRepositoryKeyOf(input.sourceRepositoryIdentity);
        // Explicit `null` means the source's place inside its repository is unknown (AC-02):
        // disable automatic repository matching instead of coercing to repository root `""`.
        const sourceRelUnknown = input.sourceProjectRelativePath === null;
        const sourceRelPath = sourceRelUnknown
          ? null
          : normalizeProjectRelativePath(input.sourceProjectRelativePath);
        if (!sourceRelUnknown && sourceRelPath === null) {
          return yield* new ProjectCopiesError({
            code: "invalid-input",
            reason: "The source project path inside its repository is invalid.",
          });
        }
        const identitySupported = sourceKey !== null && sourceRelPath !== null;

        const shells = yield* projectService.listShells().pipe(
          Effect.mapError(
            (cause) =>
              new ProjectCopiesError({
                code: "failed",
                reason: `Could not read registered projects: ${cause.message}`,
              }),
          ),
        );

        const result = yield* Effect.tryPromise({
          try: async (): Promise<ProjectCopiesDiscoverResult> => {
            const candidates: Array<ProjectCopyCandidate> = [];
            const seenCanonical = new Set<string>();
            const registeredByCanonical = new Map<
              string,
              (typeof shells)[number] & { readonly workspaceRoot: string }
            >();
            let limitedBy: ProjectCopiesLimitReason | null = null;
            const budget = { deadlineMs, now };

            // 1. Registered projects on this destination machine.
            for (const shell of shells) {
              if (
                shell.workspaceRoot === null ||
                isPersonalAssistantProject(shell) ||
                isScratchWorkspaceRoot(serverConfig.baseDir, shell.workspaceRoot)
              ) {
                continue;
              }
              const canonical =
                (await safeRealpath(shell.workspaceRoot)) ?? NodePath.resolve(shell.workspaceRoot);
              registeredByCanonical.set(canonical, {
                ...shell,
                workspaceRoot: shell.workspaceRoot,
              });
              if (now() >= deadlineMs) {
                limitedBy = "time";
                continue;
              }

              const isLinked =
                (input.linkedProjectId != null && shell.id === input.linkedProjectId) ||
                (input.sourceLogicalProjectId != null &&
                  shell.workspaceSettings?.logicalProject?.id === input.sourceLogicalProjectId);

              const sourcePlaced =
                input.sourceRepositoryIdentity != null && sourceRelPath !== null
                  ? {
                      workspaceRoot:
                        sourceRelPath === ""
                          ? "/repo"
                          : NodePath.posix.join("/repo", sourceRelPath),
                      repositoryIdentity: {
                        ...input.sourceRepositoryIdentity,
                        rootPath: "/repo",
                      },
                    }
                  : null;

              const isSameRegisteredRepo =
                !isLinked &&
                identitySupported &&
                sourcePlaced !== null &&
                sameRepositoryPlace(sourcePlaced, shell);

              // Fallback: if shell hasn't enriched repositoryIdentity yet, check its Git config on disk.
              let diskMatch = false;
              let diskCheckout: GitCheckoutInfo | null = null;
              if (
                !isLinked &&
                !isSameRegisteredRepo &&
                identitySupported &&
                !shell.repositoryIdentity
              ) {
                diskCheckout = await findEnclosingGitCheckout(canonical);
                if (diskCheckout?.repositoryKey === sourceKey) {
                  const rel = repositoryRelativePathOf(canonical, diskCheckout.repoRoot);
                  if (rel === sourceRelPath) diskMatch = true;
                }
              }

              if (!isLinked && !isSameRegisteredRepo && !diskMatch) continue;
              if (seenCanonical.has(canonical) || candidates.length >= maxCandidates) continue;
              seenCanonical.add(canonical);

              const checkout = diskCheckout ?? (await findEnclosingGitCheckout(canonical));
              const { repositories, scanLimited, timedOut } = await readFolderRepositoryStatuses(
                git,
                canonical,
                budget,
              );
              if (timedOut) limitedBy = "time";
              const candidateRepoKey =
                sourceRepositoryKeyOf(shell.repositoryIdentity) ?? checkout?.repositoryKey ?? null;
              const candidateRelPath =
                checkout !== null
                  ? repositoryRelativePathOf(canonical, checkout.repoRoot)
                  : shell.repositoryIdentity?.rootPath
                    ? repositoryRelativePathOf(
                        shell.workspaceRoot,
                        shell.repositoryIdentity.rootPath,
                      )
                    : null;
              const revision = await computeCandidateRevision({
                canonicalPath: canonical,
                repositoryKey: candidateRepoKey,
                projectRelativePath: candidateRelPath,
                isLinkedWorktree: checkout?.isLinkedWorktree ?? false,
                scanLimited,
                repositories,
              });
              candidates.push({
                canonicalPath: canonical,
                registration: isLinked ? "linked" : "registered-unlinked",
                projectId: shell.id,
                projectTitle: shell.title,
                ...(shell.workspaceSettings?.logicalProject?.id
                  ? { logicalProjectId: shell.workspaceSettings.logicalProject.id }
                  : {}),
                repositoryKey: candidateRepoKey,
                projectRelativePath: candidateRelPath,
                confidence: isLinked ? "linked" : "exact",
                isLinkedWorktree: checkout?.isLinkedWorktree ?? false,
                checkedAt,
                revision,
                repositories,
                scanLimited,
              });
            }

            async function maybeAddUnregisteredCandidate(inputCandidate: {
              readonly authorizedRoot: string;
              readonly repoCheckout: GitCheckoutInfo;
            }): Promise<boolean> {
              if (
                !identitySupported ||
                sourceRelPath === null ||
                inputCandidate.repoCheckout.repositoryKey !== sourceKey
              ) {
                return false;
              }
              if (now() >= deadlineMs) {
                limitedBy = "time";
                return false;
              }
              const targetCanonical =
                sourceRelPath === ""
                  ? inputCandidate.repoCheckout.repoRoot
                  : await resolveNoSymlinkPath(
                      inputCandidate.repoCheckout.repoRoot,
                      sourceRelPath.split("/"),
                    );
              if (targetCanonical === null) return false;
              if (sourceRelPath !== "") {
                const remaining = deadlineMs - now();
                if (remaining <= 0) {
                  limitedBy = "time";
                  return false;
                }
                const tracked = await git(
                  inputCandidate.repoCheckout.repoRoot,
                  ["ls-files", "--", sourceRelPath],
                  { allowFailure: true, timeoutMs: Math.max(250, Math.min(2_000, remaining)) },
                ).catch(() => null);
                if (!tracked || tracked.code !== 0 || tracked.stdout.trim().length === 0) {
                  return false;
                }
              }
              if (seenCanonical.has(targetCanonical)) return true;
              if (registeredByCanonical.has(targetCanonical)) return true;
              if ((await isUnsafeFolderPath(targetCanonical)) !== null) return false;
              if (candidates.length >= maxCandidates) return false;

              seenCanonical.add(targetCanonical);
              const { repositories, scanLimited, timedOut } = await readFolderRepositoryStatuses(
                git,
                targetCanonical,
                budget,
              );
              if (timedOut) limitedBy = "time";
              const revision = await computeCandidateRevision({
                canonicalPath: targetCanonical,
                repositoryKey: inputCandidate.repoCheckout.repositoryKey,
                projectRelativePath: sourceRelPath,
                isLinkedWorktree: inputCandidate.repoCheckout.isLinkedWorktree,
                scanLimited,
                repositories,
              });
              const inspectionHandle = mintHandle(
                {
                  callerKey: caller.callerKey,
                  environmentId,
                  authorizedRoot: inputCandidate.authorizedRoot,
                  canonicalPath: targetCanonical,
                  repoRoot: inputCandidate.repoCheckout.repoRoot,
                  repositoryKey: inputCandidate.repoCheckout.repositoryKey,
                  projectRelativePath: sourceRelPath,
                  isLinkedWorktree: inputCandidate.repoCheckout.isLinkedWorktree,
                  revision,
                },
                now(),
              );
              candidates.push({
                canonicalPath: targetCanonical,
                registration: "unregistered",
                repositoryKey: inputCandidate.repoCheckout.repositoryKey,
                projectRelativePath: sourceRelPath,
                confidence: inputCandidate.repoCheckout.isLinkedWorktree ? "manual" : "exact",
                isLinkedWorktree: inputCandidate.repoCheckout.isLinkedWorktree,
                checkedAt,
                revision,
                repositories,
                scanLimited,
                inspectionHandle,
              });
              return true;
            }

            // 2. Inspect suggested exact path directly (read-only).
            let suggestedPathState: ProjectCopySuggestedPathState | null = null;
            if (input.suggestedPath && input.suggestedPath.trim().length > 0) {
              if (now() >= deadlineMs) {
                limitedBy = "time";
              } else {
                const resolvedSuggested = NodePath.resolve(
                  expandHome(input.suggestedPath, homeDir),
                );
                const inspected = await resolveRealDirectory(resolvedSuggested);
                if (!inspected.exists) {
                  suggestedPathState = inspected.unsafeReason
                    ? { path: resolvedSuggested, status: "unsafe", reason: inspected.unsafeReason }
                    : { path: resolvedSuggested, status: "missing" };
                } else if (inspected.unsafeReason !== null || inspected.canonical === null) {
                  suggestedPathState = {
                    path: resolvedSuggested,
                    status: "unsafe",
                    reason: inspected.unsafeReason ?? "Folder cannot be used.",
                  };
                } else if (seenCanonical.has(inspected.canonical)) {
                  suggestedPathState = { path: inspected.canonical, status: "matched" };
                } else if (registeredByCanonical.has(inspected.canonical)) {
                  const other = registeredByCanonical.get(inspected.canonical)!;
                  suggestedPathState = {
                    path: inspected.canonical,
                    status: "registered-unrelated",
                    occupiedProjectId: other.id,
                    occupiedProjectTitle: other.title,
                  };
                } else {
                  const entries = await NodeFSP.readdir(inspected.canonical).catch(() => null);
                  if (entries === null) {
                    suggestedPathState = {
                      path: inspected.canonical,
                      status: "unreadable",
                      reason: "Folder could not be read.",
                    };
                  } else if (entries.length === 0) {
                    suggestedPathState = { path: inspected.canonical, status: "empty" };
                  } else {
                    const checkout = await findEnclosingGitCheckout(inspected.canonical);
                    const rel =
                      checkout !== null
                        ? repositoryRelativePathOf(inspected.canonical, checkout.repoRoot)
                        : null;
                    if (
                      identitySupported &&
                      checkout !== null &&
                      checkout.repositoryKey === sourceKey &&
                      rel === sourceRelPath &&
                      (await maybeAddUnregisteredCandidate({
                        authorizedRoot: inspected.canonical,
                        repoCheckout: checkout,
                      }))
                    ) {
                      suggestedPathState = { path: inspected.canonical, status: "matched" };
                    } else {
                      suggestedPathState = {
                        path: inspected.canonical,
                        status: "occupied-unrelated",
                        ...(checkout?.repositoryKey
                          ? { occupiedRepositoryKey: checkout.repositoryKey }
                          : {}),
                      };
                    }
                  }
                }
              }
            }

            // 3. Bounded project-root search (only when source has a canonical remote identity).
            const checkedRoots: Array<string> = [];
            let entriesChecked = 0;
            let hitDepthLimit = false;

            const rawRoots: Array<string> = [];
            if (input.browseRoot && input.browseRoot.trim().length > 0) {
              rawRoots.push(expandHome(input.browseRoot, homeDir));
            }
            if (options.searchRoots) {
              rawRoots.push(...options.searchRoots);
            } else {
              if (managedFolders.suggestedProjectsRoot) {
                rawRoots.push(managedFolders.suggestedProjectsRoot);
              }
              if (managedFolders.namedProjectsRoot) {
                rawRoots.push(managedFolders.namedProjectsRoot);
              }
              rawRoots.push(NodePath.join(homeDir, "Projects"));
            }

            const dedupedRoots: Array<string> = [];
            const seenRoots = new Set<string>();
            let hadIncompleteSearch = false;
            for (const rawRoot of rawRoots) {
              const resolved = await resolveRealDirectory(rawRoot, { allowSymlinkRoot: true });
              if (resolved.canonical === null || resolved.unsafeReason !== null) {
                if (resolved.exists) hadIncompleteSearch = true;
                continue;
              }
              if (seenRoots.has(resolved.canonical)) continue;
              seenRoots.add(resolved.canonical);
              dedupedRoots.push(resolved.canonical);
            }

            if (identitySupported && limitedBy === null) {
              for (const root of dedupedRoots) {
                if (limitedBy !== null) break;
                if (now() >= deadlineMs) {
                  limitedBy = "time";
                  break;
                }
                checkedRoots.push(root);

                // Check if the root itself (e.g. an explicitly browsed folder) is a matching checkout.
                const rootCheckout = await readGitCheckoutAt(root);
                if (rootCheckout !== null) {
                  if (rootCheckout.repositoryKey === sourceKey) {
                    await maybeAddUnregisteredCandidate({
                      authorizedRoot: root,
                      repoCheckout: rootCheckout,
                    });
                  }
                  continue;
                }

                const queue: Array<{ readonly dir: string; readonly depth: number }> = [
                  { dir: root, depth: 0 },
                ];
                while (queue.length > 0) {
                  if (now() >= deadlineMs) {
                    limitedBy = "time";
                    break;
                  }
                  if (entriesChecked >= maxEntries) {
                    limitedBy = "entries";
                    break;
                  }
                  if (candidates.length >= maxCandidates) {
                    limitedBy = "candidates";
                    break;
                  }
                  const current = queue.shift()!;
                  const children = await NodeFSP.readdir(current.dir, {
                    withFileTypes: true,
                  }).catch(() => null);
                  if (children === null) {
                    hadIncompleteSearch = true;
                    continue;
                  }

                  for (const entry of children) {
                    entriesChecked += 1;
                    if (entriesChecked > maxEntries) {
                      limitedBy = "entries";
                      break;
                    }
                    if (now() >= deadlineMs) {
                      limitedBy = "time";
                      break;
                    }
                    // Skip symlinks, non-directories, dot dirs, dependency/cache dirs.
                    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
                    if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;

                    const childPath = NodePath.join(current.dir, entry.name);
                    if (sensitivePaths.isDenied(childPath, "read")) continue;

                    const childCheckout = await readGitCheckoutAt(childPath);
                    if (childCheckout !== null) {
                      // Never descend into a discovered repository looking for separate copies.
                      if (childCheckout.repositoryKey === sourceKey) {
                        await maybeAddUnregisteredCandidate({
                          authorizedRoot: root,
                          repoCheckout: childCheckout,
                        });
                        if (candidates.length >= maxCandidates) {
                          limitedBy = "candidates";
                          break;
                        }
                      }
                      continue;
                    }

                    const nextDepth = current.depth + 1;
                    if (nextDepth < maxDepth) {
                      queue.push({ dir: childPath, depth: nextDepth });
                    } else {
                      const deeper = await NodeFSP.readdir(childPath, {
                        withFileTypes: true,
                      }).catch(() => null);
                      if (deeper === null) {
                        hadIncompleteSearch = true;
                      } else if (
                        deeper.some(
                          (sub) =>
                            !sub.isSymbolicLink() &&
                            sub.isDirectory() &&
                            !sub.name.startsWith(".") &&
                            !SKIPPED_DIRS.has(sub.name),
                        )
                      ) {
                        hitDepthLimit = true;
                      }
                    }
                  }
                }
              }
            }

            if (limitedBy === null && hitDepthLimit) {
              limitedBy = "depth";
            }

            const readMs = Math.max(0, Math.round(now() - startMs));
            return {
              candidates,
              suggestedPath: suggestedPathState,
              checkedRoots,
              complete: identitySupported && limitedBy === null && !hadIncompleteSearch,
              limitedBy,
              entriesChecked,
              readMs,
              checkedAt,
              identitySupported,
            };
          },
          catch: (cause) =>
            new ProjectCopiesError({
              code: "failed",
              reason:
                cause instanceof Error
                  ? cause.message
                  : "Failed to check existing copies on this machine.",
            }),
        });

        return result;
      },
    );

    const readReceipt = (operationId: string) =>
      receiptLock.withLock(
        receiptsPath,
        Effect.tryPromise({
          try: async () => {
            const map = await readReceiptsFile(receiptsPath);
            return map.get(operationId) ?? null;
          },
          catch: () =>
            new ProjectCopiesError({
              code: "failed",
              reason: "Could not read adoption receipts.",
            }),
        }),
      );

    const verifyReceiptRecovery = (receipt: AdoptionReceiptRecord) =>
      Effect.gen(function* () {
        const liveProject = yield* projectService.getById(ProjectId.make(receipt.projectId)).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectCopiesError({
                code: "failed",
                reason: `Could not verify existing registration: ${cause.message}`,
              }),
          ),
        );
        if (Option.isSome(liveProject) && liveProject.value.workspaceRoot !== null) {
          const liveCanonical = yield* Effect.promise(
            async () =>
              (await safeRealpath(liveProject.value.workspaceRoot!)) ??
              NodePath.resolve(liveProject.value.workspaceRoot!),
          );
          if (liveCanonical === receipt.canonicalPath) {
            return {
              projectId: liveProject.value.id,
              canonicalPath: receipt.canonicalPath,
              created: false,
              idempotentRetry: true,
              revision: receipt.revision,
            } satisfies ProjectCopiesAdoptResult;
          }
        }
        return null;
      });

    const adopt: ProjectCopies["Service"]["adopt"] = Effect.fn("ProjectCopies.adopt")(
      function* (input, caller) {
        const currentMs = now();
        const record = handles.get(input.inspectionHandle);

        // 0. Check durable operation receipt before failing on missing/expired in-memory handle:
        // allows the same authenticated caller to recover cleanly across restarts or lost responses (AC-10).
        const preReceipt = yield* readReceipt(input.operationId);
        if (
          preReceipt !== null &&
          preReceipt.callerKey === caller.callerKey &&
          preReceipt.environmentId === environmentId &&
          (!record || record.canonicalPath === preReceipt.canonicalPath)
        ) {
          const recovered = yield* pathLocks.withLock(
            preReceipt.canonicalPath,
            verifyReceiptRecovery(preReceipt),
          );
          if (recovered !== null) return recovered;
        }

        if (!record) {
          return yield* new ProjectCopiesError({
            code: "handle-invalid",
            reason: "The folder check is no longer valid. Check again before adding.",
          });
        }
        if (record.callerKey !== caller.callerKey || record.environmentId !== environmentId) {
          return yield* new ProjectCopiesError({
            code: "handle-invalid",
            reason: "This folder check belongs to another session. Check again before adding.",
          });
        }
        if (record.expiresAt <= currentMs) {
          handles.delete(input.inspectionHandle);
          return yield* new ProjectCopiesError({
            code: "handle-expired",
            reason: "The folder check expired. Check again before using this folder.",
          });
        }

        return yield* pathLocks.withLock(
          record.canonicalPath,
          Effect.gen(function* () {
            // 1. Re-check durable receipt inside the per-path lock for concurrent duplicate callers.
            const existingReceipt = yield* readReceipt(input.operationId);
            if (
              existingReceipt !== null &&
              existingReceipt.callerKey === caller.callerKey &&
              existingReceipt.environmentId === environmentId &&
              existingReceipt.canonicalPath === record.canonicalPath
            ) {
              const recovered = yield* verifyReceiptRecovery(existingReceipt);
              if (recovered !== null) return recovered;
            }

            // 2. Revalidate authorized root, canonical path containment, symlinks, and unsafe roots (AC-09).
            const rootCheck = yield* Effect.promise(() =>
              resolveRealDirectory(record.authorizedRoot),
            );
            const pathCheck = yield* Effect.promise(() =>
              resolveRealDirectory(record.canonicalPath),
            );
            if (!pathCheck.exists) {
              return yield* new ProjectCopiesError({
                code: "missing-folder",
                reason: "This folder no longer exists on the machine. Check again.",
              });
            }
            if (
              !rootCheck.exists ||
              rootCheck.unsafeReason !== null ||
              rootCheck.isSymlinkEscape ||
              rootCheck.canonical !== record.authorizedRoot ||
              pathCheck.unsafeReason !== null ||
              pathCheck.isSymlinkEscape ||
              pathCheck.canonical !== record.canonicalPath ||
              !isSameOrChildPath(record.authorizedRoot, pathCheck.canonical)
            ) {
              return yield* new ProjectCopiesError({
                code: "unsafe-path",
                reason:
                  pathCheck.unsafeReason ??
                  rootCheck.unsafeReason ??
                  "This folder changed or points through a symlink and cannot be adopted.",
              });
            }
            if (record.canonicalPath !== record.authorizedRoot) {
              const relFromRoot = NodePath.relative(record.authorizedRoot, record.canonicalPath);
              const verifiedFromRoot = yield* Effect.promise(() =>
                resolveNoSymlinkPath(
                  record.authorizedRoot,
                  relFromRoot.split(NodePath.sep).filter((part) => part.length > 0),
                ),
              );
              if (verifiedFromRoot !== record.canonicalPath) {
                return yield* new ProjectCopiesError({
                  code: "unsafe-path",
                  reason: "This folder points through a symlink and cannot be adopted.",
                });
              }
            }

            // Distinguish an intervening registration from our own idempotent retry (AC-09).
            const liveShells = yield* projectService.listShells().pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCopiesError({
                    code: "failed",
                    reason: `Could not read registered projects: ${cause.message}`,
                  }),
              ),
            );
            for (const shell of liveShells) {
              if (shell.workspaceRoot === null) continue;
              const shellCanonical = yield* Effect.promise(
                async () =>
                  (await safeRealpath(shell.workspaceRoot!)) ??
                  NodePath.resolve(shell.workspaceRoot!),
              );
              if (shellCanonical === record.canonicalPath) {
                return yield* new ProjectCopiesError({
                  code: "already-registered",
                  existingProjectId: shell.id,
                  reason:
                    "This folder was registered as a project after it was checked. Review and link it instead.",
                });
              }
            }

            // 3. Revalidate repository identity, relative path, and comparison revision (AC-09).
            const revalidated = yield* Effect.promise(async () => {
              const repoCheckout = await readGitCheckoutAt(record.repoRoot);
              if (
                repoCheckout === null ||
                repoCheckout.repositoryKey !== record.repositoryKey ||
                repoCheckout.isLinkedWorktree !== record.isLinkedWorktree
              ) {
                return { kind: "identity-changed" as const };
              }
              const verifiedTarget =
                record.projectRelativePath === ""
                  ? repoCheckout.repoRoot
                  : await resolveNoSymlinkPath(
                      repoCheckout.repoRoot,
                      record.projectRelativePath.split("/"),
                    );
              if (verifiedTarget !== record.canonicalPath) {
                return { kind: "identity-changed" as const };
              }
              const { repositories, scanLimited } = await readFolderRepositoryStatuses(
                git,
                record.canonicalPath,
              );
              const currentRevision = await computeCandidateRevision({
                canonicalPath: record.canonicalPath,
                repositoryKey: repoCheckout.repositoryKey,
                projectRelativePath: record.projectRelativePath,
                isLinkedWorktree: repoCheckout.isLinkedWorktree,
                scanLimited,
                repositories,
              });
              const expected = input.expectedRevision ?? record.revision;
              if (currentRevision !== expected) {
                return { kind: "drifted" as const, currentRevision };
              }
              return { kind: "ok" as const, currentRevision };
            });

            if (revalidated.kind === "identity-changed") {
              return yield* new ProjectCopiesError({
                code: "identity-changed",
                reason:
                  "This folder's repository or location changed since it was checked. Review again before linking.",
              });
            }
            if (revalidated.kind === "drifted") {
              return yield* new ProjectCopiesError({
                code: "drifted",
                reason:
                  "This folder changed since it was checked. Review the updated status before using it.",
              });
            }

            // 4. Register through projectMutationAs to preserve judged-caller checkout trust.
            const createdProjectId = ProjectId.make(NodeCrypto.randomUUID());
            const createMutation = {
              type: "project.create" as const,
              commandId: CommandId.make(NodeCrypto.randomUUID()),
              projectId: createdProjectId,
              title: input.title,
              workspaceRoot: record.canonicalPath,
              createWorkspaceRootIfMissing: false,
            };
            const createOp = yield* projectMutationAs(
              {
                ...projectService,
                folderOwnerUntrusted: caller.folderOwnerUntrusted,
              },
              caller.session,
              createMutation,
              caller.temporarySessionIdOf,
            );
            const created = yield* createOp.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCopiesError({
                    code: "failed",
                    reason:
                      cause instanceof Error ? cause.message : "Could not register this folder.",
                  }),
              ),
            );

            const registeredProjectId =
              created && typeof created === "object" && "id" in created
                ? (created.id as ProjectId)
                : createdProjectId;

            // 5. Persist durable operation receipt bound to caller + environment before returning.
            yield* receiptLock.withLock(
              receiptsPath,
              Effect.tryPromise({
                try: async () => {
                  const map = await readReceiptsFile(receiptsPath);
                  map.set(input.operationId, {
                    callerKey: caller.callerKey,
                    environmentId,
                    canonicalPath: record.canonicalPath,
                    projectId: registeredProjectId,
                    revision: revalidated.currentRevision,
                    createdAt: DateTime.formatIso(DateTime.makeUnsafe(now())),
                  });
                  await writeReceiptsFile(receiptsPath, map, now());
                },
                catch: (cause) =>
                  new ProjectCopiesError({
                    code: "failed",
                    reason:
                      cause instanceof Error
                        ? cause.message
                        : "Registered project, but failed to save operation receipt.",
                  }),
              }),
            );

            return {
              projectId: registeredProjectId,
              canonicalPath: record.canonicalPath,
              created: true,
              idempotentRetry: false,
              revision: revalidated.currentRevision,
            };
          }),
        );
      },
    );

    return ProjectCopies.of({ discover, adopt });
  });

function awaitCanonicalOrResolve(folder: string): string {
  return NodePath.resolve(folder);
}

export const layer = Layer.effect(ProjectCopies, make());
