/**
 * Where a project goes on another machine, and whether that machine already has it.
 * The copy linked to this project first, then a project of the same repository at the same
 * place inside it, used only when exactly one matches. Never by folder or project name
 * alone. "Same repository and place" is decided here for the app and the server:
 * `sameRepositoryPlaceKey` and `sameRepositoryPlace` are that one rule. A project of the
 * repository whose place in it is unknown may be a copy (`mayBeSameRepositoryPlace`): the
 * person is asked, and it is never read as no copy.
 *
 * @module existingCopy
 */
import {
  repositoryGroupingKeyOf,
  repositoryRelativePathOf,
  type RepositoryIdentity,
} from "@specweave-studio/contracts";

/** What the detection reads of a project on either machine. */
export interface CopyCandidate {
  readonly id: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly workspaceSettings?:
    | {
        readonly logicalProject?: { readonly id: string } | null | undefined;
      }
    | null
    | undefined;
}

export type ExistingCopy<T> =
  /** Linked to this project, or saved as its copy there. */
  | { readonly kind: "linked"; readonly copy: T }
  /** Not linked: the one project there of the same repository at the same place in it. */
  | { readonly kind: "same-repository"; readonly copy: T }
  /** Several match, or one whose place in the repository is unknown; the person picks. */
  | { readonly kind: "several"; readonly copies: readonly T[] }
  | { readonly kind: "none" };

/** What the repository comparison reads. A project with no folder is at no known place. */
export interface RepositoryPlaced {
  readonly workspaceRoot: string | null;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

/** The repository a project belongs to, compared without case; null when unknown. */
export const repositoryKeyOf = (
  project: Pick<RepositoryPlaced, "repositoryIdentity">,
): string | null =>
  project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity).toLowerCase()
    : null;

/** Where the project folder sits inside its repository: "" at the root, null when unknown. */
export const repositoryPlaceOf = (project: RepositoryPlaced): string | null =>
  typeof project.workspaceRoot === "string"
    ? repositoryRelativePathOf(project.workspaceRoot, project.repositoryIdentity?.rootPath)
    : null;

/**
 * One key for a repository and a place inside it, for grouping: two projects are the same
 * repository and place exactly when their keys are equal. The place counts because
 * apps/web and apps/api in one monorepo are different work, and it is compared exactly.
 * Null when either part is unknown: a record without its repository root could be a
 * subfolder, so it is never certain to be the same copy as anything.
 */
export function sameRepositoryPlaceKey(project: RepositoryPlaced): string | null {
  const key = repositoryKeyOf(project);
  const place = repositoryPlaceOf(project);
  return key === null || place === null ? null : `${key}\u0000${place}`;
}

/** The same repository at the same place inside it, both of them known. */
export function sameRepositoryPlace(
  source: RepositoryPlaced,
  candidate: RepositoryPlaced,
): boolean {
  const key = sameRepositoryPlaceKey(source);
  return key !== null && sameRepositoryPlaceKey(candidate) === key;
}

/**
 * The same repository and place, or a candidate of that repository whose own place in it
 * is unknown. The second is only possible: ask before using it, and never add a copy
 * beside it as if there were none.
 */
export const mayBeSameRepositoryPlace = (
  source: RepositoryPlaced,
  candidate: RepositoryPlaced,
): boolean =>
  sameRepositoryPlace(source, candidate) ||
  (sameRepositoryPlaceKey(source) !== null &&
    repositoryPlaceOf(candidate) === null &&
    repositoryKeyOf(candidate) === repositoryKeyOf(source));

/**
 * The copy of `source` among `candidates` (the projects on one destination machine).
 * `linkedId` is the project id there that `source` already names (a logical member or a
 * saved worker project), when it names one.
 */
export function existingCopyOn<T extends CopyCandidate>(input: {
  readonly source: CopyCandidate;
  readonly candidates: readonly T[];
  readonly linkedId?: string | null | undefined;
}): ExistingCopy<T> {
  const logical = input.source.workspaceSettings?.logicalProject?.id ?? null;
  const linked = input.candidates.filter(
    (candidate) =>
      (input.linkedId != null && candidate.id === input.linkedId) ||
      (logical !== null && candidate.workspaceSettings?.logicalProject?.id === logical),
  );
  if (linked.length === 1) return { kind: "linked", copy: linked[0]! };
  if (linked.length > 1) return { kind: "several", copies: linked };
  const same = input.candidates.filter((candidate) =>
    mayBeSameRepositoryPlace(input.source, candidate),
  );
  if (same.length === 1 && sameRepositoryPlace(input.source, same[0]!))
    return { kind: "same-repository", copy: same[0]! };
  if (same.length > 0) return { kind: "several", copies: same };
  return { kind: "none" };
}

const HOME_PREFIX =
  /^(?:\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=$|[\\/])/u;

/** The source folder's own name. */
export function folderNameOf(sourceRoot: string): string {
  return (
    sourceRoot
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .findLast(Boolean) ?? "project"
  );
}

/**
 * Where a project goes on a machine without a copy. With that machine's projects folder
 * (`suggestedProjectsRoot`), the source folder's name inside it. Without one (an older
 * machine), the same place relative to home; outside home, its name under home.
 * The folder must still be inspected there before anything is written to it.
 */
export function defaultDestinationFolder(
  sourceRoot: string,
  projectsRoot?: string | null | undefined,
): string {
  const trimmed = sourceRoot.replace(/[\\/]+$/u, "");
  if (projectsRoot) {
    const root = projectsRoot.replace(/[\\/]+$/u, "");
    const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
    return `${root}${separator}${folderNameOf(trimmed)}`;
  }
  if (trimmed === "~" || trimmed.startsWith("~/")) return trimmed;
  const home = HOME_PREFIX.exec(trimmed);
  if (home) {
    const rest = trimmed.slice(home[0].length).replaceAll("\\", "/").replace(/^\/+/u, "");
    if (rest) return `~/${rest}`;
  }
  return `~/${folderNameOf(trimmed)}`;
}

/** `<path>-2`, or the next number when the path already ends in one. */
export function alternateFolder(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const numbered = /^(.*)-(\d+)$/u.exec(trimmed);
  return numbered ? `${numbered[1]}-${Number(numbered[2]) + 1}` : `${trimmed}-2`;
}
