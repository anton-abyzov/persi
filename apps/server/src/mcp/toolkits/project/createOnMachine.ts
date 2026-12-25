/**
 * studio_project_create with `machine`: the project is made on that fleet
 * machine by its own studio_project_create, with its own folders and Git. That
 * machine applies its grant checks; this side checks who may ask and that the
 * machine is new enough to honour parentPath, which an older one would silently
 * drop. Publishing to GitHub stays with that machine's user. An existing folder
 * registered there is linked to the one project here of the same repository.
 *
 * @module createOnMachine
 */
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineRef,
  Project,
  type ProjectId,
  ProjectStruct,
  ProjectCreateToolResultFields,
} from "@specweave-studio/contracts";
import { repositoryPlaceOf, sameRepositoryPlace } from "@specweave-studio/shared/existingCopy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import { refuseAssistantChangingOtherProject } from "../../../project/assistantAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { workGrantOf } from "../../workGrantAccess.ts";
import { fleetPrincipalOf } from "../orchestrator/remote.ts";
import { type FolderProject, linkCopy, localCodeProjects, namedProject } from "./addToMachine.ts";
import { projectFolderIsTracked } from "./addToMachineTracked.ts";
import { ProjectCreateSpecweaveResult } from "./tools.ts";

// Making the folder, the first commit and a GitHub publish there.
const CREATE_TIMEOUT_MS = 3 * 60 * 1_000;

const CreatedThere = Schema.Struct({
  ...ProjectStruct.fields,
  ...ProjectCreateToolResultFields,
  ...ProjectCreateSpecweaveResult,
});
const decodeCreated = Schema.decodeUnknownEffect(CreatedThere);

const SupportsCreateOptions = Schema.Struct({
  features: Schema.Struct({ projectCreateOptions: Schema.Literal(true) }),
});
const decodeSupport = Schema.decodeUnknownOption(SupportsCreateOptions);
const SupportsCreateSpecweave = Schema.Struct({
  features: Schema.Struct({ projectCreateSpecweave: Schema.Literal(true) }),
});
const decodeSpecweaveSupport = Schema.decodeUnknownOption(SupportsCreateSpecweave);
const SupportsCreateNoFolder = Schema.Struct({
  features: Schema.Struct({ projectCreateNoFolder: Schema.Literal(true) }),
});
const decodeNoFolderSupport = Schema.decodeUnknownOption(SupportsCreateNoFolder);

/** A machine on a Persi from before `noFolder` would make a folder instead. */
export const olderMachineNoFolderMessage = (label: string) =>
  `${label} runs an older Persi that cannot create a project with no folder; it would make a folder and a Git repository instead. Update Persi on ${label}, or create the project there with a folder.`;

/** Publishing uses that machine's own GitHub sign-in, which a work grant does not cover. */
export const GRANT_GITHUB_MESSAGE =
  "Publishing to GitHub uses this machine's own GitHub sign-in, so only its user does it. Create the project without github, then ask the user on this machine to publish it.";

/** The words for a machine whose Persi predates these options. */
export const olderMachineMessage = (label: string) =>
  `${label} runs an older Persi that cannot create a project with a machine or parent folder. Update Persi on ${label}, then try again.`;

/** What a press on the Board does, said wherever SpecWeave was left out (1396 AC-17). */
const BOARD_PRESS =
  "The user can set it up any time with Set up SpecWeave on the project's Board tab.";

/** The result's word when SpecWeave was set up. */
export const SPECWEAVE_SET_UP_NOTE = "SpecWeave set up.";

/** A machine on a Persi from before `specweave`: the project is made without it. */
export const olderMachineSpecweaveNote = (label: string) =>
  `SpecWeave not set up: ${label} runs an older Persi that cannot set it up when it creates a project. Update Persi on ${label}; then the user can press Set up SpecWeave on the project's Board tab there.`;

/**
 * What studio_project_create says about SpecWeave: "SpecWeave set up." or why
 * not, with the press that sets it up. Undefined for a personal assistant that
 * was not asked for it.
 */
export function specweaveCreateNote(input: {
  readonly kind?: "code" | "personal" | undefined;
  /** The `specweave` argument as given. */
  readonly asked: boolean | undefined;
  /** Why setup was not run although wanted. */
  readonly skipped?: "registered" | "existing_folder" | undefined;
  /** The folder used as it is already has SpecWeave on (its state is "on"). */
  readonly present?: boolean | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly error?: string | undefined;
  readonly needsNode?: boolean | undefined;
}): string | undefined {
  if (input.kind === "personal")
    return input.asked === true
      ? "SpecWeave not set up: a personal assistant has no repository to plan in."
      : undefined;
  if (input.asked === false) return `SpecWeave not set up: specweave was false. ${BOARD_PRESS}`;
  if (input.skipped !== undefined && input.present === true)
    return `SpecWeave is already set up in ${input.workspaceRoot ?? "the folder"}, which is used as it is.`;
  if (input.skipped === "registered")
    return `SpecWeave not set up: an existing folder is registered as it is, and SpecWeave is never added to one without the user's press. ${BOARD_PRESS}`;
  if (input.skipped === "existing_folder")
    return `SpecWeave not set up: ${input.workspaceRoot ?? "the folder"} already existed, so it is used as it is, and SpecWeave is never added to an existing folder without the user's press. ${BOARD_PRESS}`;
  if (input.needsNode === true)
    return "SpecWeave not set up: this machine has no Node.js. The project's Board tab offers to install it and then sets SpecWeave up.";
  if (input.error !== undefined)
    return `SpecWeave not set up: ${input.error.replace(/[.\s]*$/, "")}. The project was made anyway. ${BOARD_PRESS}`;
  return SPECWEAVE_SET_UP_NOTE;
}

/** Which machine `machine` names: this one ("local", its own id or label) or another. */
export const resolveCreateMachine = Effect.fn("mcp.createOnMachine.resolve")(function* (
  machine: string,
) {
  const remote = yield* RemoteWorkers.RemoteWorkers;
  return yield* remote.resolveMachine(machine);
});

const decodeProject = Schema.decodeUnknownOption(Project);
/**
 * A machine reads a folder's repository in the background, so the answer to a create can
 * lack it. Ask again a few times, as a launch does.
 */
const COLD_IDENTITY_RETRIES = 3;
const COLD_IDENTITY_DELAY = "500 millis";

const readRepositoryThere = Effect.fn("mcp.createOnMachine.readRepositoryThere")(function* (
  machine: OrchestratorMcpMachineRef,
  created: FolderProject,
) {
  const remote = yield* RemoteWorkers.RemoteWorkers;
  let project = created;
  for (let retry = 0; retry < COLD_IDENTITY_RETRIES && !project.repositoryIdentity; retry++) {
    yield* Effect.sleep(COLD_IDENTITY_DELAY);
    const read = yield* remote
      .proxy({ machine, tool: "studio_project_read", arguments: { projectId: created.id } })
      .pipe(Effect.map(decodeProject), Effect.orElseSucceed(Option.none<Project>));
    if (Option.isSome(read))
      project = { ...project, repositoryIdentity: read.value.repositoryIdentity ?? null };
  }
  return project;
});

/**
 * Links a folder just registered on `machine` to the one project here of the same
 * repository and place, so both machines list it once. A project that was already there,
 * several projects here and a failed link change nothing: the answer names the call that
 * links. The project there is kept either way. Empty when no project here is the same.
 */
const linkRegisteredThere = Effect.fn("mcp.createOnMachine.linkRegisteredThere")(
  function* (input: {
    readonly machine: OrchestratorMcpMachineRef;
    readonly created: FolderProject;
    readonly existing: boolean;
    readonly callerProjectId: ProjectId | undefined;
  }) {
    const { machine } = input;
    const created = yield* readRepositoryThere(machine, input.created);
    if (!created.repositoryIdentity) return {};
    const matches: FolderProject[] = [];
    for (const project of yield* localCodeProjects(input.callerProjectId))
      if (
        sameRepositoryPlace(project, created) &&
        (yield* projectFolderIsTracked(project)) === "tracked"
      )
        matches.push(project);
    const [match] = matches;
    if (match === undefined) return {};
    const call = (projectId: string) =>
      `studio_project_add_to_machine {machine:"${machine.label}", projectId:"${projectId}", linkExisting:"${created.id}"}`;
    if (matches.length > 1)
      return {
        linked: false,
        linkHint: `Not linked: ${matches.length} projects here are the same repository: ${matches.map(namedProject).join(", ")}. Ask the user which one it belongs to, then call ${call("<its id>")}.`,
      };
    const member = match.workspaceSettings?.logicalProject?.members.find(
      (candidate) => candidate.environmentId === machine.environmentId,
    );
    if (member?.projectId === created.id) return { linked: true, linkedTo: match.id };
    if (member !== undefined)
      return {
        linked: false,
        linkHint: `Not linked: ${namedProject(match)} here is the same repository and is already on ${machine.label} as ${member.projectId}.`,
      };
    if (input.existing)
      return {
        linked: false,
        linkHint: `Not linked: that folder was already a project on ${machine.label}. ${namedProject(match)} here is the same repository. When the user wants them as one project, call ${call(match.id)}.`,
      };
    // Joining changes the project here: not the assistant's to do to another project (1687).
    const mayChange = yield* refuseAssistantChangingOtherProject(
      input.callerProjectId,
      match.id,
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!mayChange)
      return {
        linked: false,
        linkHint: `Not linked: ${namedProject(match)} here is the same repository. Ask the user to link them in the sidebar (the project's menu > Link…).`,
      };
    const outcome = yield* linkCopy({
      sourceId: match.id,
      machine,
      copyId: created.id,
      place: repositoryPlaceOf(match) ?? "",
    });
    return outcome.linked
      ? { linked: true, linkedTo: match.id }
      : {
          linked: false,
          linkHint: `Not linked to ${namedProject(match)} here: ${outcome.problem} To try again, call ${call(match.id)}.`,
        };
  },
);

/**
 * Creates the project on `machine` and says how to start work there. The
 * project there has its own coordinator. A new project has no copy here, so only
 * an existing folder (workspaceRoot) is linked, unless `separate` keeps it on its own.
 */
export const createProjectOnMachine = Effect.fn("mcp.createProjectOnMachine")(function* (input: {
  readonly machine: OrchestratorMcpMachineRef;
  readonly arguments: Record<string, unknown>;
  readonly separate?: boolean | undefined;
}) {
  const { machine } = input;
  const context = yield* readCaller();
  yield* fleetPrincipalOf(context, "act");
  if ((yield* workGrantOf(context)) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Work another machine started here cannot create projects on other machines. Ask the user on the machine the work came from.",
    });
  // The other machine refuses github for work it did not start; say so before asking it.
  const github = input.arguments.github;
  if (github !== undefined && github !== false)
    return yield* new OrchestratorMcpFailure({
      code: "outside_grant_scope",
      message: `${machine.label}: ${GRANT_GITHUB_MESSAGE}`,
    });
  const remote = yield* RemoteWorkers.RemoteWorkers;
  // An older machine ignores parentPath and would put the project in
  // its own storage, so it must say it supports them first.
  const capabilities = yield* remote.proxy({
    machine,
    tool: "orchestrator_capabilities",
    arguments: {},
  });
  if (Option.isNone(decodeSupport(capabilities)))
    return yield* new OrchestratorMcpFailure({
      code: "machine_unsupported",
      message: olderMachineMessage(machine.label),
    });
  if (input.arguments.noFolder === true && Option.isNone(decodeNoFolderSupport(capabilities)))
    return yield* new OrchestratorMcpFailure({
      code: "machine_unsupported",
      message: olderMachineNoFolderMessage(machine.label),
    });
  // One that predates `specweave` makes the project without it, and the result says so.
  const knowsSpecweave = Option.isSome(decodeSpecweaveSupport(capabilities));
  const { specweave: _specweave, ...withoutSpecweave } = input.arguments;
  const answer = yield* remote
    .proxy({
      machine,
      tool: "studio_project_create",
      arguments: knowsSpecweave ? input.arguments : withoutSpecweave,
      timeoutMs: CREATE_TIMEOUT_MS,
    })
    .pipe(
      Effect.mapError((error) =>
        error.code === "machine_unsupported"
          ? new OrchestratorMcpFailure({
              code: error.code,
              message: olderMachineMessage(machine.label),
            })
          : error,
      ),
    );
  const created = yield* decodeCreated(answer).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `${machine.label} created the project but sent an answer this machine could not read. studio_machine_list shows its projects there.`,
        }),
    ),
  );
  // Only where that machine would have set it up: a code project from a title, not declined.
  const wantedThere =
    input.arguments.kind !== "personal" &&
    input.arguments.noFolder !== true &&
    input.arguments.specweave !== false &&
    input.arguments.workspaceRoot === undefined;
  // A folder used as it is gets none from a current machine either.
  const olderNote =
    knowsSpecweave || !wantedThere || created.existing === true
      ? {}
      : { specweave: olderMachineSpecweaveNote(machine.label) };
  const { workspaceRoot } = created;
  const link: {
    readonly linked?: boolean | undefined;
    readonly linkedTo?: ProjectId | undefined;
    readonly separate?: boolean | undefined;
    readonly linkHint?: string | undefined;
  } =
    input.separate === true
      ? { linked: false, separate: true }
      : input.arguments.workspaceRoot === undefined ||
          workspaceRoot === null ||
          input.arguments.origin === "automated"
        ? {}
        : yield* linkRegisteredThere({
            machine,
            created: { ...created, workspaceRoot },
            existing: created.existing === true,
            callerProjectId: context.caller?.projectId,
          }).pipe(
            // The project exists there: a search that failed is said, never a failed create.
            Effect.catch((error) =>
              Effect.succeed({
                linked: false,
                linkHint: `Not checked for the same repository here: ${error.message}`,
              }),
            ),
          );
  return {
    ...created,
    ...olderNote,
    ...link,
    machine,
    next: `The project is on ${machine.label}${link.linked === true ? `, linked to ${link.linkedTo} here` : " only"}. Start work there with studio_thread_launch {machine:"${machine.label}", machineProjectId:"${created.id}"}.`,
  };
});
