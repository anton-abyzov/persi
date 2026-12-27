/**
 * Pure session discovery cache, durable pending adoption receipts, error classification,
 * destination state derivation, and repository comparison helpers (1543).
 *
 * Kept free of RPC runtime imports so UI components and tests that read/invalidate state
 * never pull in connectionAtomRuntime or client-runtime side effects.
 *
 * @module projectCopiesState
 */
import type {
  EnvironmentId,
  ProjectCopiesDiscoverResult,
  ProjectCopiesErrorCode,
  ProjectCopiesLimitReason,
  ProjectCopyCandidate,
  ProjectCopySuggestedPathState,
  ProjectId,
} from "@specweave-studio/contracts";
import type { ExistingCopy } from "@specweave-studio/shared/existingCopy";
import { useSyncExternalStore } from "react";

import type { MachineCopy } from "./addToMachine";
import {
  machineSyncFact,
  machineUncommitted,
  uncommittedFilesText,
  type MachineRowText,
  type MachineSyncFact,
  type MachineSyncStatus,
} from "./machineRowState";

// ---------------------------------------------------------------------------
// Sync status invalidation bridge (registered by projectSync when loaded)
// ---------------------------------------------------------------------------

type SyncCacheInvalidator = (keys: ReadonlyArray<string>) => void;
const syncCacheInvalidators = new Set<SyncCacheInvalidator>();

export function registerProjectSyncCacheInvalidator(fn: SyncCacheInvalidator): void {
  syncCacheInvalidators.add(fn);
}

const syncKeyFor = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `${environmentId}:${projectId}`;

// ---------------------------------------------------------------------------
// Session discovery cache (read passively by the machine menu; never scans on open)
// ---------------------------------------------------------------------------

export interface CachedProjectCopiesDiscovery {
  readonly result: ProjectCopiesDiscoverResult;
  readonly checkedAt: number;
  readonly suggestedPath?: string;
  readonly browseRoot?: string;
}

export const projectCopiesDiscoveryKey = (
  sourceEnvironmentId: EnvironmentId,
  sourceProjectId: ProjectId,
  destinationEnvironmentId: EnvironmentId,
) => `${sourceEnvironmentId}:${sourceProjectId}->${destinationEnvironmentId}`;

const discoveryCache = new Map<string, CachedProjectCopiesDiscovery>();
const cacheListeners = new Set<() => void>();
let cacheVersion = 0;

const notifyCache = () => {
  cacheVersion += 1;
  for (const listener of cacheListeners) listener();
};

export const readProjectCopiesDiscovery = (key: string): CachedProjectCopiesDiscovery | undefined =>
  discoveryCache.get(key);

export function writeProjectCopiesDiscovery(
  key: string,
  entry: CachedProjectCopiesDiscovery,
): void {
  discoveryCache.set(key, entry);
  notifyCache();
}

/**
 * Returns a cached unregistered copy found on `destinationEnvironmentId` during an explicit
 * Add/Browse check in this session. Never triggers a disk scan.
 */
export function cachedUnregisteredCopyForMachine(
  source: { readonly environmentId: EnvironmentId; readonly id: ProjectId },
  destinationEnvironmentId: EnvironmentId,
): ProjectCopyCandidate | null {
  const entry = discoveryCache.get(
    projectCopiesDiscoveryKey(source.environmentId, source.id, destinationEnvironmentId),
  );
  if (!entry) return null;
  return (
    entry.result.candidates.find((candidate) => candidate.registration === "unregistered") ?? null
  );
}

/**
 * Drops cached discovery results for affected machines/projects after clone, copy, adopt,
 * link or sync completes (AC-10).
 */
export function forgetProjectCopiesDiscovery(filter?: {
  readonly environmentId?: EnvironmentId;
  readonly sourceKey?: string;
}): void {
  let dropped = false;
  if (!filter) {
    if (discoveryCache.size > 0) {
      discoveryCache.clear();
      dropped = true;
    }
  } else {
    for (const key of [...discoveryCache.keys()]) {
      const [sourcePart, destPart] = key.split("->");
      const sourceEnv = sourcePart?.split(":")[0];
      const matchEnv =
        filter.environmentId !== undefined &&
        (destPart === filter.environmentId || sourceEnv === filter.environmentId);
      const matchSource = filter.sourceKey !== undefined && sourcePart === filter.sourceKey;
      if (matchEnv || matchSource) {
        discoveryCache.delete(key);
        dropped = true;
      }
    }
  }
  if (dropped) notifyCache();
}

export function resetProjectCopiesDiscoveryForTest(): void {
  discoveryCache.clear();
  notifyCache();
}

const subscribeCache = (listener: () => void) => {
  cacheListeners.add(listener);
  return () => cacheListeners.delete(listener);
};

export function useProjectCopiesDiscovery(
  key: string | null,
): CachedProjectCopiesDiscovery | undefined {
  useSyncExternalStore(
    subscribeCache,
    () => cacheVersion,
    () => cacheVersion,
  );
  return key === null ? undefined : discoveryCache.get(key);
}

export function useProjectCopiesDiscoveries(): (
  key: string,
) => CachedProjectCopiesDiscovery | undefined {
  useSyncExternalStore(
    subscribeCache,
    () => cacheVersion,
    () => cacheVersion,
  );
  return readProjectCopiesDiscovery;
}

/** Invalidates both discovery and Sync status caches for the affected machines/projects. */
export function invalidateProjectCopyCaches(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceProjectId: ProjectId;
  readonly destinationEnvironmentId: EnvironmentId;
  readonly destinationProjectId?: ProjectId | null;
}): void {
  forgetProjectCopiesDiscovery({
    sourceKey: `${input.sourceEnvironmentId}:${input.sourceProjectId}`,
    environmentId: input.destinationEnvironmentId,
  });
  const syncKeys = [syncKeyFor(input.sourceEnvironmentId, input.sourceProjectId)];
  if (input.destinationProjectId) {
    syncKeys.push(syncKeyFor(input.destinationEnvironmentId, input.destinationProjectId));
  }
  for (const invalidate of syncCacheInvalidators) invalidate(syncKeys);
}

// ---------------------------------------------------------------------------
// Durable pending adoption receipts (localStorage) for reload recovery
// ---------------------------------------------------------------------------

/**
 * Saved right after `projectCopies.adopt` registers an existing folder on the destination
 * and before linking finishes. If the tab closes or reloads mid-link, `AddToMachineJobRunner`
 * finishes the link against the exact `destination.projectId` using the same `operationId`
 * without creating duplicate registrations or copying files (AC-09, AC-10).
 */
export interface PendingCopyAdoption {
  readonly version: 1;
  readonly operationId: string;
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  };
  readonly destination: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly canonicalPath: string;
  };
  readonly createdAt: string;
}

export const PENDING_COPY_ADOPTIONS_EVENT = "studio:project-copy-adoptions-changed";
const PENDING_ADOPTION_PREFIX = "studio:project-copy-adopt:v1:";

const pendingAdoptionKey = (operationId: string) => `${PENDING_ADOPTION_PREFIX}${operationId}`;

function parsePendingAdoption(value: string | null): PendingCopyAdoption | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as PendingCopyAdoption;
    return parsed?.version === 1 &&
      typeof parsed.operationId === "string" &&
      typeof parsed.source?.environmentId === "string" &&
      typeof parsed.source?.projectId === "string" &&
      typeof parsed.destination?.environmentId === "string" &&
      typeof parsed.destination?.projectId === "string" &&
      typeof parsed.destination?.canonicalPath === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function notifyPendingCopyAdoptions(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(PENDING_COPY_ADOPTIONS_EVENT));
}

export function writePendingCopyAdoption(entry: PendingCopyAdoption): void {
  try {
    localStorage.setItem(pendingAdoptionKey(entry.operationId), JSON.stringify(entry));
    notifyPendingCopyAdoptions();
  } catch {
    /* Storage unavailable: the active dialog still retries inline. */
  }
}

export function readPendingCopyAdoption(operationId: string): PendingCopyAdoption | null {
  try {
    return parsePendingAdoption(localStorage.getItem(pendingAdoptionKey(operationId)));
  } catch {
    return null;
  }
}

export function clearPendingCopyAdoption(operationId: string): void {
  try {
    localStorage.removeItem(pendingAdoptionKey(operationId));
    notifyPendingCopyAdoptions();
  } catch {
    /* Nothing stored. */
  }
}

export function listPendingCopyAdoptions(): PendingCopyAdoption[] {
  const entries: PendingCopyAdoption[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PENDING_ADOPTION_PREFIX)) continue;
      const entry = parsePendingAdoption(localStorage.getItem(key));
      if (entry) entries.push(entry);
    }
  } catch {
    /* Without storage there are no pending adoptions to recover. */
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Error classification and unified destination state derivation
// ---------------------------------------------------------------------------

export type ProjectCopiesUnavailableReason = "offline" | "denied" | "needs-update" | "failed";

export interface ProjectCopiesUnavailableError {
  readonly kind: ProjectCopiesUnavailableReason;
  readonly message: string;
}

export function projectCopiesErrorCode(cause: unknown): ProjectCopiesErrorCode | null {
  if (typeof cause !== "object" || cause === null) return null;
  if ("_tag" in cause && cause._tag === "ProjectCopiesError" && "code" in cause) {
    return typeof cause.code === "string" ? (cause.code as ProjectCopiesErrorCode) : null;
  }
  return null;
}

export function projectCopiesExistingProjectId(cause: unknown): ProjectId | null {
  if (typeof cause !== "object" || cause === null) return null;
  if ("existingProjectId" in cause && typeof cause.existingProjectId === "string") {
    return cause.existingProjectId as ProjectId;
  }
  return null;
}

export function classifyProjectCopiesError(
  cause: unknown,
  destName: string,
): ProjectCopiesUnavailableError {
  const raw =
    cause instanceof Error
      ? cause.message
      : typeof cause === "object" &&
          cause !== null &&
          "reason" in cause &&
          typeof cause.reason === "string"
        ? cause.reason
        : typeof cause === "object" &&
            cause !== null &&
            "message" in cause &&
            typeof cause.message === "string"
          ? cause.message
          : typeof cause === "string"
            ? cause
            : "";
  const tag =
    typeof cause === "object" && cause !== null && "_tag" in cause && typeof cause._tag === "string"
      ? cause._tag
      : "";
  if (
    tag === "EnvironmentRpcUnavailableError" ||
    /not connected|offline|connection closed|unavailable/iu.test(raw)
  ) {
    return {
      kind: "offline",
      message: `${destName} is offline or disconnected. Connect it, then try again.`,
    };
  }
  if (
    tag === "EnvironmentAuthorizationError" ||
    /permission|unauthorized|forbidden|scope|denied|access/iu.test(raw)
  ) {
    return {
      kind: "denied",
      message: raw || `This window does not have permission to inspect folders on ${destName}.`,
    };
  }
  if (/unknown request tag|not implemented|unknown method/iu.test(raw)) {
    return {
      kind: "needs-update",
      message: `Update Persi on ${destName} to check for existing folders.`,
    };
  }
  return {
    kind: "failed",
    message: raw || `Could not check ${destName} for existing copies.`,
  };
}

export type DestinationCopyState =
  | {
      readonly kind: "unavailable";
      readonly reason: ProjectCopiesUnavailableReason;
      readonly message: string;
    }
  | { readonly kind: "checking" }
  | {
      readonly kind: "linked";
      readonly copies: readonly MachineCopy[];
      readonly candidates: readonly ProjectCopyCandidate[];
      readonly result: ProjectCopiesDiscoverResult | null;
    }
  | {
      readonly kind: "registered-unlinked";
      readonly copies: readonly MachineCopy[];
      readonly candidates: readonly ProjectCopyCandidate[];
      readonly result: ProjectCopiesDiscoverResult | null;
    }
  | {
      readonly kind: "unregistered";
      readonly candidate: ProjectCopyCandidate;
      readonly result: ProjectCopiesDiscoverResult;
    }
  | {
      readonly kind: "several";
      readonly candidates: readonly ProjectCopyCandidate[];
      readonly result: ProjectCopiesDiscoverResult;
    }
  | {
      readonly kind: "occupied";
      readonly suggestedPath: ProjectCopySuggestedPathState;
      readonly result: ProjectCopiesDiscoverResult;
    }
  | {
      readonly kind: "none";
      readonly result: ProjectCopiesDiscoverResult | null;
    };

/**
 * Single pure rule deciding what Add / Settings / machine flows show for one destination.
 * Offline, denied, checking, needs-update and failed states never collapse to "none".
 */
export function deriveDestinationCopyState(input: {
  readonly connected: boolean;
  readonly destName: string;
  readonly discoverySupported: boolean;
  readonly discoveryState: "idle" | "checking" | "ready" | "error";
  readonly discoveryError: ProjectCopiesUnavailableError | null;
  readonly discoveryResult: ProjectCopiesDiscoverResult | null;
  readonly registeredCopies: ExistingCopy<MachineCopy>;
  readonly sourceLogicalProjectId: string | null;
}): DestinationCopyState {
  if (!input.connected) {
    return {
      kind: "unavailable",
      reason: "offline",
      message: `${input.destName} is not connected. Connect it, then try again.`,
    };
  }

  const copies: readonly MachineCopy[] =
    input.registeredCopies.kind === "none"
      ? []
      : input.registeredCopies.kind === "several"
        ? input.registeredCopies.copies
        : [input.registeredCopies.copy];

  const isLinkedCopy = (copy: MachineCopy) =>
    input.sourceLogicalProjectId !== null &&
    copy.workspaceSettings?.logicalProject?.id === input.sourceLogicalProjectId;

  if (input.discoverySupported && input.discoveryState === "checking") {
    return { kind: "checking" };
  }

  if (input.discoverySupported && input.discoveryState === "error") {
    const err = input.discoveryError ?? {
      kind: "failed" as const,
      message: `Could not check ${input.destName} for existing copies.`,
    };
    return {
      kind: "unavailable",
      reason: err.kind,
      message: err.message,
    };
  }

  const candidates = input.discoveryResult?.candidates ?? [];
  const linkedCopies = copies.filter(isLinkedCopy);
  const linkedCandidates = candidates.filter((candidate) => candidate.registration === "linked");
  if (linkedCopies.length > 0 || linkedCandidates.length > 0) {
    return {
      kind: "linked",
      copies: linkedCopies.length > 0 ? linkedCopies : copies,
      candidates: linkedCandidates,
      result: input.discoveryResult,
    };
  }

  const unlinkedRegisteredCandidates = candidates.filter(
    (candidate) => candidate.registration === "registered-unlinked",
  );
  if (copies.length > 0 || unlinkedRegisteredCandidates.length > 0) {
    return {
      kind: "registered-unlinked",
      copies,
      candidates: unlinkedRegisteredCandidates,
      result: input.discoveryResult,
    };
  }

  if (input.discoveryResult) {
    const unregistered = candidates.filter(
      (candidate) => candidate.registration === "unregistered",
    );
    if (
      unregistered.length === 1 &&
      unregistered[0]!.confidence === "exact" &&
      !unregistered[0]!.isLinkedWorktree &&
      Boolean(unregistered[0]!.inspectionHandle)
    ) {
      return {
        kind: "unregistered",
        candidate: unregistered[0]!,
        result: input.discoveryResult,
      };
    }
    if (unregistered.length > 0) {
      return {
        kind: "several",
        candidates: unregistered,
        result: input.discoveryResult,
      };
    }
    const suggested = input.discoveryResult.suggestedPath;
    if (
      suggested &&
      (suggested.status === "occupied-unrelated" ||
        suggested.status === "registered-unrelated" ||
        suggested.status === "unsafe" ||
        suggested.status === "unreadable")
    ) {
      return {
        kind: "occupied",
        suggestedPath: suggested,
        result: input.discoveryResult,
      };
    }
  }

  return {
    kind: "none",
    result: input.discoveryResult,
  };
}

// ---------------------------------------------------------------------------
// Repository comparison wording (reuses 1435/2002 machineRowState rules)
// ---------------------------------------------------------------------------

export interface CopyComparisonSummary {
  readonly fact: MachineSyncFact;
  /** Always shown until local files & secrets are separately compared (AC-05). */
  readonly localFilesNote: MachineRowText;
}

/**
 * Compares a discovered destination candidate against the source machine's last Git status
 * using 1435's `machineSyncFact`. Partial coverage or unread repos never claim everything
 * matches, and equal commits always pair with "Local files and secrets not checked".
 */
export function compareCopyWithSource(input: {
  readonly sourceStatus: MachineSyncStatus | null;
  readonly candidate: Pick<ProjectCopyCandidate, "repositories" | "scanLimited">;
  readonly sourceName: string;
  readonly destName: string;
}): CopyComparisonSummary {
  const localFilesNote: MachineRowText = { text: "Local files and secrets not checked" };
  const other: MachineSyncStatus = {
    repositories: input.candidate.repositories,
    scanLimited: input.candidate.scanLimited,
  };

  if (input.sourceStatus) {
    return {
      fact: machineSyncFact({
        shown: input.sourceStatus,
        other,
        shownName: input.sourceName,
        otherName: input.destName,
      }),
      localFilesNote,
    };
  }

  // Without the source's status we never claim sameness, only report what the destination read.
  if (other.repositories.some((repo) => repo.unread === true)) {
    return {
      fact: { tone: "unknown", text: "Could not compare: a repository could not be read" },
      localFilesNote,
    };
  }
  if (other.scanLimited) {
    return {
      fact: { tone: "limited", text: "Only the project folder was checked" },
      localFilesNote,
    };
  }
  const uncommitted = machineUncommitted(other);
  if (uncommitted) {
    return {
      fact: { tone: "differs", ...uncommittedFilesText(uncommitted.count) },
      localFilesNote,
    };
  }
  return {
    fact: { tone: "unknown", text: "Not checked yet" },
    localFilesNote,
  };
}

/** Human-readable description of why a bounded destination search stopped early (AC-01, AC-08). */
/** Passive picker label derived from an existing session discovery entry; never scans disk. */
export function cachedCopyFoundLabelKey(
  entry: CachedProjectCopiesDiscovery | undefined,
): "Folder found" | "Folders found" | null {
  if (!entry) return null;
  const count = entry.result.candidates.filter(
    (candidate) => candidate.registration === "unregistered",
  ).length;
  if (count === 1) return "Folder found";
  if (count > 1) return "Folders found";
  return null;
}

/** Localizable message for `projectCopies.adopt` errors (AC-09, i18n). */
export function projectCopiesAdoptErrorText(cause: unknown, destName: string): MachineRowText {
  const code = projectCopiesErrorCode(cause);
  switch (code) {
    case "drifted":
      return { text: "This folder changed since it was checked." };
    case "identity-changed":
      return { text: "That folder now belongs to a different repository." };
    case "handle-expired":
    case "handle-invalid":
      return { text: "The folder check expired. Check again before linking." };
    case "missing-folder":
      return { text: "That folder is no longer on {machine}.", values: { machine: destName } };
    case "already-registered":
      return {
        text: "That folder is already registered on {machine}.",
        values: { machine: destName },
      };
    case "unsafe-path":
      return { text: "That folder cannot be used from here." };
    case "invalid-input":
      return {
        text: "Could not register that folder on {machine}.",
        values: { machine: destName },
      };
    default: {
      const classified = classifyProjectCopiesError(cause, destName);
      if (classified.kind === "offline") {
        return {
          text: "{machine} is not connected. Connect it, then try again.",
          values: { machine: destName },
        };
      }
      if (classified.kind === "denied") {
        return {
          text: "This window does not have permission to inspect folders on {machine}.",
          values: { machine: destName },
        };
      }
      if (classified.kind === "needs-update") {
        return {
          text: "Update Persi on {machine} to check for existing folders.",
          values: { machine: destName },
        };
      }
      return {
        text: "Could not register that folder on {machine}.",
        values: { machine: destName },
      };
    }
  }
}

export function discoveryLimitNote(reason: ProjectCopiesLimitReason | null): MachineRowText | null {
  switch (reason) {
    case "entries":
      return { text: "Stopped after checking the folder entry limit." };
    case "time":
      return { text: "Stopped after checking the time limit." };
    case "depth":
      return { text: "Stopped at the maximum folder depth." };
    case "candidates":
      return { text: "Stopped after finding the maximum number of matching folders." };
    case null:
      return null;
  }
}
