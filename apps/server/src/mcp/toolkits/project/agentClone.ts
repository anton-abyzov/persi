// @effect-diagnostics nodeBuiltinImport:off -- a clone is matched by its folder's identity on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  OrchestratorMcpFailure,
  SourceControlCloneRepositoryInput,
  type SourceControlInspectDestinationResult,
} from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { expandHomePath } from "../../../pathExpansion.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";

/**
 * How long a clone another machine's agent asked for may run here. The caller
 * (studio_project_add_to_machine) waits this long plus a margin for the answer,
 * so this side's own deadline always reports first.
 */
export const AGENT_CLONE_TIMEOUT_MS = 10 * 60 * 1_000;

/** studio_project_clone's parameters: a clone, and whether to take an earlier one at that path. */
export const AgentCloneInput = Schema.Struct({
  ...SourceControlCloneRepositoryInput.fields,
  resumeExisting: Schema.optional(Schema.Boolean).annotate({
    description:
      "True when an earlier clone to destinationPath finished but registering it failed: a clean clone of the same repository there is used as it is instead of cloning again. A folder holding another repository, local changes or other files is still refused.",
  }),
});
export type AgentCloneInput = typeof AgentCloneInput.Type;

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/** Why the folder at a clone's destination cannot be used as that clone, or null when it can. */
const resumeRefusal = (
  found: SourceControlInspectDestinationResult,
  dirty: boolean,
): string | null => {
  if (found.state !== "repository")
    return `${found.path} holds files that are not a clone of this repository, so nothing was cloned there.`;
  if (!found.sameRepository)
    return `${found.path} holds another repository, so nothing was cloned there. Pass another destinationPath.`;
  if (!found.checkedOut)
    return `The earlier clone at ${found.path} did not finish checking out. Remove that folder there, then call again.`;
  if (dirty)
    return `${found.path} has local changes, so it was left as it is. Commit or remove them there, or pass another destinationPath.`;
  return null;
};

const seconds = (millis: number) => `${Math.round(millis / 1_000)} seconds`;

/**
 * The folders studio_project_clone cloned from a URL since the server started,
 * so studio_project_create registers them, and any folder inside them,
 * untrusted. A folder is known by its resolved path and by its identity on
 * disk, so a relative, `~`, symlinked or differently cased name for it matches
 * too. In memory only: a folder cloned before a restart is registered as any
 * other folder is.
 */
const agentClones = new Set<string>();
const AGENT_CLONES_KEPT = 1_000;
// resolve drops trailing separators and resolves a relative path from the
// server's folder, as WorkspacePaths does when the project is saved.
const resolved = (path: string) => NodePath.resolve(expandHomePath(path.trim()));
const identityKey = (path: string): string | undefined => {
  try {
    const found = NodeFS.statSync(path, { bigint: true });
    return found.isDirectory() ? `folder:${found.dev}:${found.ino}` : undefined;
  } catch {
    return undefined;
  }
};
const folderKeys = (path: string) =>
  [`path:${path}`, identityKey(path)].filter((key): key is string => key !== undefined);
const realPath = (path: string): string | undefined => {
  try {
    return NodeFS.realpathSync.native(path);
  } catch {
    return undefined;
  }
};
/** The folder and every folder above it, under the name given and its real name. */
const enclosingFolders = (path: string): ReadonlyArray<string> => {
  const folders = new Set<string>();
  for (const start of [path, realPath(path)]) {
    for (let folder = start; folder !== undefined;) {
      folders.add(folder);
      const parent = NodePath.dirname(folder);
      folder = parent === folder ? undefined : parent;
    }
  }
  return [...folders];
};

export const recordAgentClone = (path: string): void => {
  for (const key of folderKeys(resolved(path))) {
    agentClones.delete(key);
    agentClones.add(key);
  }
  for (const oldest of agentClones) {
    if (agentClones.size <= AGENT_CLONES_KEPT) break;
    agentClones.delete(oldest);
  }
};

/** Whether this folder is, or is inside, one studio_project_clone cloned from a URL. */
export const isAgentClone = (path: string): boolean =>
  agentClones.size > 0 &&
  enclosingFolders(resolved(path)).some((folder) =>
    folderKeys(folder).some((key) => agentClones.has(key)),
  );

/**
 * The clone behind studio_project_clone. It runs up to AGENT_CLONE_TIMEOUT_MS
 * and removes what a failed clone left in a destination that was missing or
 * empty before; with resumeExisting, a clean clone of the same repository
 * already at the destination is returned instead of cloning again.
 */
export const agentClone = Effect.fn("mcp.agentClone")(function* (input: AgentCloneInput) {
  const repositories = yield* Repositories.SourceControlRepositoryService;
  const { resumeExisting, ...clone } = input;
  const before = yield* repositories
    .inspectDestination({
      path: clone.destinationPath,
      ...(clone.remoteUrl === undefined ? {} : { remoteUrl: clone.remoteUrl }),
    })
    .pipe(Effect.option, Effect.map(Option.getOrUndefined));
  if (
    resumeExisting === true &&
    before !== undefined &&
    before.state !== "missing" &&
    before.state !== "empty"
  ) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const dirty =
      before.state === "repository" && before.sameRepository && before.checkedOut
        ? yield* git.statusDetailsLocal(before.path, { includeDivergence: false }).pipe(
            Effect.map((status) => !status.isRepo || status.hasWorkingTreeChanges),
            Effect.orElseSucceed(() => true),
          )
        : false;
    const refused = resumeRefusal(before, dirty);
    if (refused !== null || clone.remoteUrl === undefined)
      return yield* failure(refused ?? "Pass remoteUrl to use an earlier clone.");
    recordAgentClone(before.path);
    return { cwd: before.path, remoteUrl: clone.remoteUrl, repository: null };
  }
  const started = yield* Clock.currentTimeMillis;
  return yield* repositories.cloneRepository(clone, { timeoutMs: AGENT_CLONE_TIMEOUT_MS }).pipe(
    Effect.tap((cloned) => Effect.sync(() => recordAgentClone(cloned.cwd))),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const elapsed = (yield* Clock.currentTimeMillis) - started;
        // Only a destination that held nothing is emptied again; any other refusal
        // (it was not empty) leaves what is there untouched.
        const cleaned =
          before !== undefined && (before.state === "missing" || before.state === "empty")
            ? yield* repositories
                .discardClone(clone.destinationPath, {
                  removeDestination: before.state === "missing",
                })
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                )
            : false;
        const cause = error.cause as { readonly detail?: unknown } | undefined;
        const timedOut =
          cause?.detail === "Git command timed out." || elapsed >= AGENT_CLONE_TIMEOUT_MS;
        if (!timedOut) return yield* failure(error.detail);
        return yield* failure(
          `The clone stopped after ${seconds(elapsed)}: it may take ${seconds(AGENT_CLONE_TIMEOUT_MS)} at most.${cleaned ? ` Its partial folder at ${before?.path ?? clone.destinationPath} was removed.` : ""} Ask the user to clone it on this machine and add that folder as a project, then call studio_project_add_to_machine again: it links the copy it finds.`,
        );
      }),
    ),
  );
});
