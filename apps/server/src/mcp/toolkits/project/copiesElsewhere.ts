/**
 * What studio_project_create says about a folder registered here whose repository is
 * already a project on another of the owner's machines: where it is and the call that
 * links the two. It only looks. The machine whose project is kept runs the link, and
 * the user decides whether they are one project.
 *
 * @module copiesElsewhere
 */
import type { Project, ProjectCopiesElsewhere } from "@specweave-studio/contracts";
import { mayBeSameRepositoryPlace } from "@specweave-studio/shared/existingCopy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import {
  type FolderProject,
  isOrdinaryCodeProject,
  listProjectsOn,
  withRepository,
} from "./addToMachine.ts";
import { withTrackedRepository } from "./addToMachineTracked.ts";

/** How long one machine may take to list its projects; they are all asked at once. */
const LIST_TIMEOUT = "5 seconds";

export interface CopiesElsewhere extends ProjectCopiesElsewhere {
  /** The calls that link them, or which machines were not checked; undefined with neither. */
  readonly linkHint: string | undefined;
}

const NONE: CopiesElsewhere = { copies: [], notChecked: [], linkHint: undefined };

/** The shared project `project` belongs to, when it spans more than itself. */
const sharedProjectOf = (project: Project) => {
  const logical = project.workspaceSettings?.logicalProject;
  return logical?.members.some((member) => member.projectId !== project.id)
    ? logical.id
    : undefined;
};

/** The ready machines' projects of `project`'s repository and place. Never fails. */
export const findCopiesElsewhere = Effect.fn("mcp.copiesElsewhere.find")(
  function* (project: FolderProject) {
    const local = yield* withTrackedRepository(yield* withRepository(project, { refresh: true }));
    if (!local.repositoryIdentity) return NONE;
    const remote = yield* RemoteWorkers.RemoteWorkers;
    const { local: here, machines } = yield* remote.listMachines({
      projectId: undefined,
      probe: false,
    });
    const answers = yield* Effect.forEach(
      machines,
      ({ id, label, environmentId, status }) =>
        (status === "ready" || status === "grant_expiring"
          ? listProjectsOn({ id, label, environmentId }).pipe(
              Effect.timeoutOption(LIST_TIMEOUT),
              Effect.orElseSucceed(Option.none<ReadonlyArray<FolderProject>>),
            )
          : Effect.succeed(Option.none<ReadonlyArray<FolderProject>>())
        ).pipe(Effect.map((listed) => ({ label, listed }))),
      { concurrency: "unbounded" },
    );
    const own = sharedProjectOf(local);
    const copies: Array<ProjectCopiesElsewhere["copies"][number]> = [];
    const calls: string[] = [];
    const sharedSeen = new Set<string>();
    for (const { label, listed } of answers) {
      if (Option.isNone(listed)) continue;
      for (const copy of listed.value) {
        if (!isOrdinaryCodeProject(copy) || !mayBeSameRepositoryPlace(local, copy)) continue;
        const shared = sharedProjectOf(copy);
        // Already one project with this one.
        if (shared !== undefined && shared === own) continue;
        copies.push({
          machine: label,
          projectId: copy.id,
          title: copy.title,
          workspaceRoot: copy.workspaceRoot,
          shared: shared !== undefined,
        });
        if (shared === undefined) {
          calls.push(
            `for ${copy.title} on ${label}, call studio_project_add_to_machine {machine:"${label}", projectId:"${local.id}", linkExisting:"${copy.id}"} here`,
          );
        } else if (!sharedSeen.has(shared)) {
          // Joining the shared project once covers every machine it is on.
          sharedSeen.add(shared);
          calls.push(
            `for ${copy.title} on ${label}, which other machines share, call studio_project_add_to_machine {machine:"${here.label}", projectId:"${copy.id}", linkExisting:"${local.id}"} on ${label}`,
          );
        }
      }
    }
    const notChecked = answers
      .filter(({ listed }) => Option.isNone(listed))
      .map(({ label }) => label);
    const hints = [
      ...(calls.length === 0
        ? []
        : [
            `The same repository is a project on another machine, and nothing was linked. When the user wants them as one project: ${calls.join("; ")}.`,
          ]),
      ...(notChecked.length === 0
        ? []
        : [`Not checked for the same repository: ${notChecked.join(", ")}.`]),
    ];
    return {
      copies,
      notChecked,
      linkHint: hints.length === 0 ? undefined : hints.join(" "),
    } satisfies CopiesElsewhere as CopiesElsewhere;
  },
  // A look around never fails the create it follows.
  Effect.catchCause(() => Effect.succeed(NONE)),
);

/** The project just registered, with what other machines hold of its repository, if anything. */
export const withCopiesElsewhere = <P extends Project>(project: P) => {
  const workspaceRoot: string | null = project.workspaceRoot;
  if (workspaceRoot === null) return Effect.succeed(project);
  return findCopiesElsewhere({ ...project, workspaceRoot }).pipe(
    Effect.map(({ copies, notChecked, linkHint }) =>
      linkHint === undefined
        ? project
        : { ...project, copiesElsewhere: { copies, notChecked }, linkHint },
    ),
  );
};
