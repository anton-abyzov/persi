/**
 * What is checked here before another machine clones a project's repository: that the
 * clone will hold the project's folder, and that the copy will compare as the same
 * project. Each answers with the reason to refuse, or undefined. An answer that cannot
 * be had is a reason too: a clone that cannot be linked stays there as a second project.
 *
 * @module addToMachineClone
 */
import type { ProjectId, RepositoryIdentity } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { canonicalOrigin } from "../../../fleet/handoffGitTypes.ts";
import * as ProjectLink from "../../../project/ProjectLink.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";

const LS_REMOTE_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 120_000;
const NO_PROMPT = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

/** Git in the repository's root, never asking for a sign-in; undefined when it cannot answer. */
const gitAnswer = (
  identity: RepositoryIdentity,
  args: ReadonlyArray<string>,
  timeoutMs = LS_REMOTE_TIMEOUT_MS,
) =>
  Effect.gen(function* () {
    const git = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver));
    if (git === undefined || !identity.rootPath) return undefined;
    return yield* git
      .execute({
        operation: "AddToMachine.checkBeforeClone",
        cwd: identity.rootPath,
        args,
        env: NO_PROMPT,
        timeoutMs,
      })
      .pipe(
        Effect.map((result) => result.stdout),
        Effect.orElseSucceed(() => undefined),
      );
  });

/** The remote `cloneUrlOf` takes the URL from. */
const clonedRemoteOf = (identity: RepositoryIdentity) =>
  identity.origin?.remoteUrl === undefined ? identity.locator.remoteName : "origin";

/** The commit a fresh clone checks out, asked of the remote: a tracking ref here may be old. */
const defaultBranchCommit = (identity: RepositoryIdentity) =>
  gitAnswer(identity, ["ls-remote", clonedRemoteOf(identity), "HEAD"]).pipe(
    Effect.map((answer) => /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\tHEAD$/mu.exec(answer ?? "")?.[1]),
  );

/** Why a clone would not hold the folder `place` of the repository. */
export const folderMissingFromClone = Effect.fn("mcp.addToMachine.folderMissingFromClone")(
  function* (identity: RepositoryIdentity, place: string) {
    const commit = yield* defaultBranchCommit(identity);
    const listed =
      commit === undefined
        ? undefined
        : yield* Effect.gen(function* () {
            const list = gitAnswer(identity, [
              "--literal-pathspecs",
              "ls-tree",
              "-d",
              commit,
              "--",
              place,
            ]);
            const known = yield* list;
            if (known !== undefined) return known;
            // The commit is not here yet. Fetching it moves no branch and writes no ref.
            yield* gitAnswer(
              identity,
              [
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--refmap=",
                clonedRemoteOf(identity),
                "HEAD",
              ],
              FETCH_TIMEOUT_MS,
            );
            return yield* list;
          });
    if (listed === undefined)
      return `Whether the repository's default branch holds ${place} could not be checked. Nothing was added there. Check that this machine can reach the repository, push ${place} to the default branch if it is not there yet, then try again.`;
    return listed.trim() === ""
      ? `Nothing was added there. Push ${place} to the default branch first.`
      : undefined;
  },
);

/**
 * Why a clone of `cloneUrl` could not be linked to the project at this repository's root.
 * The link compares each side's own `origin`, and the clone's will be `cloneUrl`. Here it
 * may be another one: no remote of that name, a login in an https URL, a rewritten URL.
 */
export const cloneWouldNotLink = Effect.fn("mcp.addToMachine.cloneWouldNotLink")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly identity: RepositoryIdentity;
    readonly cloneUrl: string;
  }) {
    const { cloneUrl, identity } = input;
    const orSeparate =
      "Pass separate:true only when the user wants a project there that stays on its own.";
    const unchecked = `Whether a clone could be linked to the project here could not be checked. Nothing was added there. Try again. ${orSeparate}`;
    const link = Option.getOrUndefined(yield* Effect.serviceOption(ProjectLink.ProjectLink));
    if (link === undefined) return unchecked;
    const read = yield* link.fingerprint({ projectId: input.projectId }).pipe(Effect.option);
    if (Option.isNone(read)) return unchecked;
    const root = read.value.fingerprint.repositories.find((entry) => entry.path === "");
    const cloneKey = canonicalOrigin(cloneUrl);
    if (cloneKey !== null)
      return root?.originKey === cloneKey
        ? undefined
        : `The remote named origin here is ${root?.originKey ?? "missing or cannot be compared"}, but the clone there would come from ${cloneUrl}, so the two could not be linked. Nothing was added there. Ask the user to set origin to that URL in this project's folder, then try again. ${orSeparate}`;
    // Two origins that cannot be compared link only at one checked-out commit.
    if (root?.originKey === null && root.head !== undefined) {
      const commit = yield* defaultBranchCommit(identity);
      if (commit === undefined) return unchecked;
      if (commit === root.head) return undefined;
    }
    return `The remote ${cloneUrl} is not an https or ssh URL a link can compare, so a clone there could not be linked. Nothing was added there. Ask the user to set origin to the repository's https or ssh URL, then try again. ${orSeparate}`;
  },
);
