import { Rpc } from "effect/rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";

/**
 * The repository's own instruction file (`AGENTS.md`, or `CLAUDE.md`), read and
 * written on the project's machine. Unlike project instructions, which the app
 * stores and adds itself, this is a file every tool that opens the folder reads.
 */

/** Larger files are shown as not editable and never written. */
export const INSTRUCTION_FILE_MAX_BYTES = 512 * 1024;
export const INSTRUCTION_RULE_MAX_LENGTH = 200;
export const INSTRUCTION_DRAFT_MAX_RULES = 6;
/** How many drafted rules keep their source beside them. */
export const INSTRUCTION_RULE_SOURCES_MAX = 50;

export const InstructionFileName = Schema.Literals(["AGENTS.md", "CLAUDE.md"]);
export type InstructionFileName = typeof InstructionFileName.Type;

/** Why this file is the one edited. */
export const InstructionFileReason = Schema.Literals([
  "agents_exists",
  "none_exists",
  "claude_only",
  "claude_imports_agents",
]);
export type InstructionFileReason = typeof InstructionFileReason.Type;

/** Why the file cannot be edited here. */
export const InstructionFileLock = Schema.Literals([
  "link_outside",
  "too_large",
  "not_text",
  "unreadable",
]);
export type InstructionFileLock = typeof InstructionFileLock.Type;

/** A drafted rule still in the file, with where it came from. */
export const InstructionRuleSource = Schema.Struct({
  text: Schema.String,
  source: Schema.String,
  /** `gone` when the quoted line is no longer in the source file. */
  state: Schema.Literals(["found", "gone"]),
});
export type InstructionRuleSource = typeof InstructionRuleSource.Type;

export const ProjectInstructionFile = Schema.Struct({
  name: InstructionFileName,
  reason: InstructionFileReason,
  exists: Schema.Boolean,
  /** Text for the editor: no byte order mark, `\n` line endings. */
  contents: Schema.String,
  /** Hash of the bytes on disk, or null when there is no file. */
  hash: Schema.NullOr(Schema.String),
  locked: Schema.NullOr(InstructionFileLock),
  ruleSources: Schema.Array(InstructionRuleSource),
});
export type ProjectInstructionFile = typeof ProjectInstructionFile.Type;

export const ProjectInstructionFileReadInput = Schema.Struct({ projectId: ProjectId });
export type ProjectInstructionFileReadInput = typeof ProjectInstructionFileReadInput.Type;

export const ProjectInstructionFileSaveInput = Schema.Struct({
  projectId: ProjectId,
  /** The file the editor showed; a save for another file is a conflict. */
  name: InstructionFileName,
  contents: Schema.String.check(Schema.isMaxLength(INSTRUCTION_FILE_MAX_BYTES)),
  /** The hash that was read, or null to create a file that did not exist. */
  expectedHash: Schema.NullOr(Schema.String),
  /** Drafted rules kept in this save, by the id the draft gave them. Sources stay on the server. */
  draftedRules: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String.check(Schema.isMaxLength(64)),
        text: Schema.String.check(Schema.isMaxLength(INSTRUCTION_RULE_MAX_LENGTH)),
      }),
    ).check(Schema.isMaxLength(INSTRUCTION_DRAFT_MAX_RULES)),
  ),
});
export type ProjectInstructionFileSaveInput = typeof ProjectInstructionFileSaveInput.Type;

export const ProjectInstructionFileDraftInput = Schema.Struct({ projectId: ProjectId });
export type ProjectInstructionFileDraftInput = typeof ProjectInstructionFileDraftInput.Type;

/** Why a drafted line was left out before anyone saw it as a rule. */
export const InstructionRuleRisk = Schema.Literals([
  "permission",
  "credential",
  "network",
  "skips_check",
  "import",
]);
export type InstructionRuleRisk = typeof InstructionRuleRisk.Type;

export const ProjectInstructionFileDraft = Schema.Struct({
  rules: Schema.Array(
    Schema.Struct({ id: Schema.String, text: Schema.String, source: Schema.String }),
  ),
  leftOut: Schema.Array(Schema.Struct({ text: Schema.String, reason: InstructionRuleRisk })),
  /** The model that wrote the draft, as "provider · model". */
  model: Schema.String,
  sampledFiles: Schema.Number,
});
export type ProjectInstructionFileDraft = typeof ProjectInstructionFileDraft.Type;

const MESSAGES = {
  not_found: "This project was not found.",
  no_folder: "This project has no folder, so it has no instruction file.",
  conflict: "The file changed on disk since it was read. Nothing was written.",
  outside_project: "The file is a link that leads outside the project folder. Nothing was written.",
  too_large: "The file would be larger than 512 KiB. Nothing was written.",
  not_text: "The file is not UTF-8 text, so it is not edited here.",
  not_empty: "A draft is offered only while the file is empty or missing.",
  no_model:
    "No model here can draft. The project's models run on providers without one-off text generation.",
  nothing_to_sample: "This folder has no README, manifest or settings file to draft from.",
  no_rules: "The model found no rule it could back with a line from this folder.",
  generation_failed: "The model call failed. Nothing was written.",
  failed: "The instruction file could not be read or written.",
} as const;

export class ProjectInstructionFileError extends Schema.TaggedError<ProjectInstructionFileError>()(
  "ProjectInstructionFileError",
  {
    code: Schema.Literals([
      "not_found",
      "no_folder",
      "conflict",
      "outside_project",
      "too_large",
      "not_text",
      "not_empty",
      "no_model",
      "nothing_to_sample",
      "no_rules",
      "generation_failed",
      "failed",
    ]),
    projectId: ProjectId,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ? `${MESSAGES[this.code]} ${this.detail}` : MESSAGES[this.code];
  }
}

export const PROJECT_INSTRUCTION_FILE_RPC_METHODS = {
  projectsInstructionFileRead: "projects.instructionFileRead",
  projectsInstructionFileSave: "projects.instructionFileSave",
  projectsInstructionFileDraft: "projects.instructionFileDraft",
} as const;

const error = Schema.Union([ProjectInstructionFileError, EnvironmentAuthorizationError]);

export const projectInstructionFileRpcs = [
  Rpc.make(PROJECT_INSTRUCTION_FILE_RPC_METHODS.projectsInstructionFileRead, {
    payload: ProjectInstructionFileReadInput,
    success: ProjectInstructionFile,
    error,
  }),
  Rpc.make(PROJECT_INSTRUCTION_FILE_RPC_METHODS.projectsInstructionFileSave, {
    payload: ProjectInstructionFileSaveInput,
    success: ProjectInstructionFile,
    error,
  }),
  Rpc.make(PROJECT_INSTRUCTION_FILE_RPC_METHODS.projectsInstructionFileDraft, {
    payload: ProjectInstructionFileDraftInput,
    success: ProjectInstructionFileDraft,
    error,
  }),
] as const;
