import * as Schema from "effect/Schema";

import {
  MOD_APPROVE_REQUEST_PREFIX,
  baseCardRequestId,
  isModApprovalCard,
} from "./cardAnswerProvenance.ts";
import { MOD_NAME_PATTERN, ModName, ModProjectOrigin } from "./mods.ts";

/**
 * A mod an agent proposed from chat (`mod_propose`). The proposal writes the
 * mod's folder as pending and shows one card in the asking thread. Only a
 * person's Approve on that card approves it, and only at the hash in the
 * card's id.
 */

export { MOD_APPROVE_REQUEST_PREFIX };

/** The one question on a mod approval card. */
export const MOD_APPROVE_QUESTION_ID = "approval";
export const MOD_APPROVE_LABEL = "Approve";
export { MOD_APPROVE_DECLINE } from "./cardAnswerProvenance.ts";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const NONCE_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;

/** A project id as one segment of a card id: letters, digits, `-` and `_` only. */
const PROJECT_SEGMENT_PREFIX = "p.";
const PROJECT_SEGMENT_PATTERN = /^p\.[A-Za-z0-9_-]{1,400}$/u;

const encodeProjectSegment = (projectId: string): string => {
  const bytes = new TextEncoder().encode(projectId);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `${PROJECT_SEGMENT_PREFIX}${btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")}`;
};

const decodeProjectSegment = (segment: string): string | null => {
  if (!PROJECT_SEGMENT_PATTERN.test(segment)) return null;
  try {
    const text = segment
      .slice(PROJECT_SEGMENT_PREFIX.length)
      .replace(/-/gu, "+")
      .replace(/_/gu, "/");
    const binary = atob(text);
    const projectId = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (char) => char.charCodeAt(0)),
    );
    // Only the one spelling this module writes is a card id.
    return projectId.length > 0 && encodeProjectSegment(projectId) === segment ? projectId : null;
  } catch {
    return null;
  }
};

/**
 * `mod-approve:<name>:<sha256>:<nonce>`, and `…:<nonce>:p.<project>` for a
 * mod shared through a project. Request ids are unique on a machine, so the
 * nonce lets the same contents be proposed again, or from another thread.
 * The name, the hash and the origin are what an approval is for: a card for
 * a project's mod never approves the machine's mod of that name, or another
 * project's.
 */
export const modApproveRequestId = (
  name: string,
  sha256: string,
  nonce: string,
  projectId?: string,
): string =>
  `${MOD_APPROVE_REQUEST_PREFIX}${name}:${sha256}:${nonce}${projectId === undefined ? "" : `:${encodeProjectSegment(projectId)}`}`;

/** The start every card for these exact contents shares. */
export const modApproveRequestFamily = (name: string, sha256: string): string =>
  `${MOD_APPROVE_REQUEST_PREFIX}${name}:${sha256}`;

/** The mod, its origin and the exact contents a card asks about, or null for any other id. */
export function parseModApproveRequestId(requestId: string): {
  readonly name: string;
  readonly sha256: string;
  /** Set for a mod shared through a project; absent for the machine's own. */
  readonly projectId?: string;
} | null {
  if (!isModApprovalCard(requestId)) return null;
  const [name, sha256, nonce, project, ...rest] = baseCardRequestId(requestId)
    .slice(MOD_APPROVE_REQUEST_PREFIX.length)
    .split(":");
  if (name === undefined || sha256 === undefined || rest.length > 0) return null;
  if (!MOD_NAME_PATTERN.test(name) || !SHA256_PATTERN.test(sha256)) return null;
  if (nonce !== undefined && !NONCE_PATTERN.test(nonce)) return null;
  if (project === undefined) return { name, sha256 };
  const projectId = decodeProjectSegment(project);
  return projectId === null ? null : { name, sha256, projectId };
}

/**
 * Each permission in plain words, for the approval card and its question
 * text. A permission this list does not know is shown by its own name, so a
 * card never hides one.
 */
const MOD_PERMISSION_WORDS: Readonly<Record<string, string>> = {
  "threads:read": "See session titles, project names and status on this machine (never messages)",
  "threads:open": "Open a session, only right after you use the mod",
  "specweave:read":
    "See SpecWeave increment titles, acceptance criteria, task titles and progress in this machine's projects (never files, paths or who claimed a task)",
  "usage:read":
    "See each provider's kind (Claude, Codex), used percent, reset time and whether it is signed in (never the name you gave it, the account, plan or tokens)",
  "git:read":
    "See the branch names and pull request titles of every project on this machine, with ahead and behind counts, number of changed files and pull request state (never files, paths or diffs)",
  "artifacts:read":
    "See the names and kinds of what the open session produced (never paths, addresses, contents or messages; the session's title only with access to session titles)",
};

export const modPermissionWords = (permission: string): string =>
  MOD_PERMISSION_WORDS[permission] ?? permission;

export const ModsReadInput = Schema.Struct({
  name: ModName,
  /** The project that shares the mod. Without it the machine's own folder is read. */
  projectId: Schema.optionalKey(Schema.String),
});
export type ModsReadInput = typeof ModsReadInput.Type;

/**
 * A mod's files for review before approval, all read at one moment. The hash
 * says which contents the rest describes: a reviewer shows the description,
 * permissions and source only under the hash they were read at.
 */
export const ModsReadResult = Schema.Struct({
  name: Schema.String,
  /** Set when the files were read from a project's `.specweave/mods/`. */
  project: Schema.optionalKey(ModProjectOrigin),
  sha256: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  /** As the manifest lists them; a client shows each one, known to it or not. */
  permissions: Schema.Array(Schema.String),
  source: Schema.NullOr(Schema.String),
  problems: Schema.Array(Schema.String),
});
export type ModsReadResult = typeof ModsReadResult.Type;

/** How many times this machine's mods changed since its service started. */
export const ModsChangeCount = Schema.Number;
export type ModsChangeCount = typeof ModsChangeCount.Type;

/** Where a proposed mod is saved: this machine, or shared in the project's repository. */
export const ModProposalScope = Schema.Literals(["machine", "project"]);
export type ModProposalScope = typeof ModProposalScope.Type;
