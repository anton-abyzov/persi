import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RepositoryIdentity } from "./environment.ts";
import { PROJECT_SYNC_MAX_REPOSITORIES, ProjectSyncRepositoryStatus } from "./projectSync.ts";

/**
 * Bounded read-only discovery of existing project copies on a destination
 * machine, plus guarded link-only adoption of an unregistered folder (1543).
 * Discovery never clones, fetches, transfers files, writes disk or registers
 * a project. Adoption requires a short-lived destination-issued handle bound
 * to caller, environment, canonical path, source identity and revision.
 */
const bounded = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const operationId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
);

export const PROJECT_COPIES_MAX_DEPTH = 3;
export const PROJECT_COPIES_MAX_ENTRIES = 5_000;
export const PROJECT_COPIES_MAX_MS = 5_000;
export const PROJECT_COPIES_MAX_CANDIDATES = 32;

export const ProjectCopiesDiscoverInput = Schema.Struct({
  /** Credential-free source repository identity, when the source project is in Git. */
  sourceRepositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  /** Location of the source project inside its repository ("" for root); null when unknown. */
  sourceProjectRelativePath: Schema.optional(Schema.NullOr(bounded(1024))),
  /** Logical project ID of the source project, when already linked across machines. */
  sourceLogicalProjectId: Schema.optional(Schema.NullOr(bounded(255))),
  /** Known project ID on the destination machine, when already linked or saved. */
  linkedProjectId: Schema.optional(Schema.NullOr(ProjectId)),
  /** Suggested destination path (may start with `~`); inspected directly without mutating disk. */
  suggestedPath: Schema.optional(Schema.NullOr(bounded(2048))),
  /** Optional explicit root picked with Browse on the destination machine. */
  browseRoot: Schema.optional(Schema.NullOr(bounded(2048))),
});
export type ProjectCopiesDiscoverInput = typeof ProjectCopiesDiscoverInput.Type;

export const ProjectCopyRegistrationState = Schema.Literals([
  "linked",
  "registered-unlinked",
  "unregistered",
]);
export type ProjectCopyRegistrationState = typeof ProjectCopyRegistrationState.Type;

export const ProjectCopyConfidence = Schema.Literals(["linked", "exact", "manual"]);
export type ProjectCopyConfidence = typeof ProjectCopyConfidence.Type;

export const ProjectCopyCandidate = Schema.Struct({
  /** Real canonical path on the destination machine. */
  canonicalPath: bounded(2048),
  registration: ProjectCopyRegistrationState,
  /** Registered project ID on the destination, when registered. */
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  /** Registered project title on the destination, when registered. */
  projectTitle: Schema.optional(Schema.NullOr(bounded(255))),
  /** Logical project ID the destination project already belongs to, when any. */
  logicalProjectId: Schema.optional(Schema.NullOr(bounded(255))),
  /** Credential-free canonical host/repository identity; null for non-Git or local-only repos. */
  repositoryKey: Schema.NullOr(bounded(1024)),
  /** Project-relative path inside the repository ("" at root); null when unknown. */
  projectRelativePath: Schema.NullOr(bounded(1024)),
  confidence: ProjectCopyConfidence,
  /** True when the candidate checkout is a Git linked worktree (requires explicit review). */
  isLinkedWorktree: Schema.Boolean,
  /** ISO timestamp when this candidate was inspected on the destination. */
  checkedAt: bounded(64),
  /** Opaque revision fingerprint checked again on adopt to detect drift. */
  revision: bounded(256),
  /** Repository statuses read through ProjectSync's shared local Git reader. */
  repositories: Schema.Array(ProjectSyncRepositoryStatus).check(
    Schema.isMaxLength(PROJECT_SYNC_MAX_REPOSITORIES),
  ),
  /** True when the nested repository scan hit its bounds or could not finish. */
  scanLimited: Schema.Boolean,
  /**
   * Short-lived destination-issued handle for adopting an unregistered candidate.
   * Absent for registered candidates.
   */
  inspectionHandle: Schema.optional(Schema.NullOr(bounded(256))),
});
export type ProjectCopyCandidate = typeof ProjectCopyCandidate.Type;

export const ProjectCopySuggestedPathStatus = Schema.Literals([
  "missing",
  "empty",
  "matched",
  "occupied-unrelated",
  "registered-unrelated",
  "unsafe",
  "unreadable",
]);
export type ProjectCopySuggestedPathStatus = typeof ProjectCopySuggestedPathStatus.Type;

export const ProjectCopySuggestedPathState = Schema.Struct({
  path: bounded(2048),
  status: ProjectCopySuggestedPathStatus,
  occupiedProjectId: Schema.optional(Schema.NullOr(ProjectId)),
  occupiedProjectTitle: Schema.optional(Schema.NullOr(bounded(255))),
  occupiedRepositoryKey: Schema.optional(Schema.NullOr(bounded(1024))),
  reason: Schema.optional(Schema.NullOr(bounded(500))),
});
export type ProjectCopySuggestedPathState = typeof ProjectCopySuggestedPathState.Type;

export const ProjectCopiesLimitReason = Schema.Literals(["entries", "time", "depth", "candidates"]);
export type ProjectCopiesLimitReason = typeof ProjectCopiesLimitReason.Type;

export const ProjectCopiesDiscoverResult = Schema.Struct({
  candidates: Schema.Array(ProjectCopyCandidate).check(
    Schema.isMaxLength(PROJECT_COPIES_MAX_CANDIDATES),
  ),
  suggestedPath: Schema.NullOr(ProjectCopySuggestedPathState),
  checkedRoots: Schema.Array(bounded(2048)).check(Schema.isMaxLength(16)),
  complete: Schema.Boolean,
  limitedBy: Schema.NullOr(ProjectCopiesLimitReason),
  entriesChecked: NonNegativeInt,
  readMs: NonNegativeInt,
  checkedAt: bounded(64),
  /** False when the source lacks a canonical remote identity (automatic match disabled). */
  identitySupported: Schema.Boolean,
});
export type ProjectCopiesDiscoverResult = typeof ProjectCopiesDiscoverResult.Type;

export const ProjectCopiesAdoptInput = Schema.Struct({
  operationId,
  inspectionHandle: bounded(256),
  title: TrimmedNonEmptyString,
  expectedRevision: Schema.optional(bounded(256)),
});
export type ProjectCopiesAdoptInput = typeof ProjectCopiesAdoptInput.Type;

export const ProjectCopiesAdoptResult = Schema.Struct({
  projectId: ProjectId,
  canonicalPath: bounded(2048),
  created: Schema.Boolean,
  idempotentRetry: Schema.Boolean,
  revision: bounded(256),
});
export type ProjectCopiesAdoptResult = typeof ProjectCopiesAdoptResult.Type;

export const ProjectCopiesErrorCode = Schema.Literals([
  "handle-invalid",
  "handle-expired",
  "drifted",
  "already-registered",
  "identity-changed",
  "unsafe-path",
  "missing-folder",
  "invalid-input",
  "failed",
]);
export type ProjectCopiesErrorCode = typeof ProjectCopiesErrorCode.Type;

export class ProjectCopiesError extends Schema.TaggedError<ProjectCopiesError>()(
  "ProjectCopiesError",
  {
    code: ProjectCopiesErrorCode,
    reason: bounded(2000),
    existingProjectId: Schema.optional(ProjectId),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const PROJECT_COPIES_RPC_METHODS = {
  projectCopiesDiscover: "projectCopies.discover",
  projectCopiesAdopt: "projectCopies.adopt",
} as const;

const M = PROJECT_COPIES_RPC_METHODS;
const error = Schema.Union([ProjectCopiesError, EnvironmentAuthorizationError]);

/** Project copy discovery and adoption calls, registered as their own group (`WsProjectCopiesRpcGroup`). */
export const projectCopiesRpcs = [
  Rpc.make(M.projectCopiesDiscover, {
    payload: ProjectCopiesDiscoverInput,
    success: ProjectCopiesDiscoverResult,
    error,
  }),
  Rpc.make(M.projectCopiesAdopt, {
    payload: ProjectCopiesAdoptInput,
    success: ProjectCopiesAdoptResult,
    error,
  }),
] as const;
