import {
  assertAssistantMayRead,
  assertAssistantMayReadId,
  refuseAssistantChangingOtherProject,
  refuseNarrowProjectEnvironmentWrite,
} from "../../../project/assistantAccess.ts";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineRef,
  Project,
  type ProjectId,
  ProjectLinkAcceptResult,
  type RepositoryIdentity,
  SourceControlCloneRepositoryResult,
  ThreadId,
  type SourceControlCloneProtocol,
} from "@specweave-studio/contracts";
import {
  defaultDestinationFolder,
  mayBeSameRepositoryPlace,
  repositoryKeyOf,
  repositoryPlaceOf,
  sameRepositoryPlace,
} from "@specweave-studio/shared/existingCopy";
import { normalizeGitRemoteUrl } from "@specweave-studio/shared/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as RemoteWorkers from "../../../fleet/RemoteWorkers.ts";
import {
  canMatchRemoteCopies,
  halfLinkedRemoteCopies,
  unlinkedRemoteCopies,
} from "../../../fleet/remoteWorkerMatching.ts";
import { runAgentCopy } from "../../../fleet/folderTransfer/agentCopy.ts";
import { randomUuidV4 } from "../../../orchestration-v2/RandomUuid.ts";
import * as ProjectLink from "../../../project/ProjectLink.ts";
import { REPOSITORY_NOTE } from "../../../project/ProjectRepositoryNote.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectWorkspaceService from "../../../project/ProjectWorkspaceService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { SETUP_GIT_COMMAND } from "../../../provision/plan.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { workGrantOf } from "../../workGrantAccess.ts";
import { fleetPrincipalOf } from "../orchestrator/remote.ts";
import { AGENT_CLONE_TIMEOUT_MS } from "./agentClone.ts";
import { addFolderlessProjectToMachine } from "./addFolderlessToMachine.ts";
import { cloneWouldNotLink, folderMissingFromClone } from "./addToMachineClone.ts";
import { placeInRepository, withRealFolder, withTrackedRepository } from "./addToMachineTracked.ts";

export interface AddToMachineInput {
  readonly machine: string;
  readonly projectId?: ProjectId | undefined;
  readonly cloneUrl?: string | undefined;
  readonly destinationPath?: string | undefined;
  readonly title?: string | undefined;
  readonly branch?: string | undefined;
  readonly protocol?: SourceControlCloneProtocol | undefined;
  /** A project on that machine the user asked to link, threads of its own or not. */
  readonly linkExisting?: ProjectId | undefined;
  /** Keep the project there on its own: no search for a copy and no link. */
  readonly separate?: boolean | undefined;
}

// A clone of a large repository over a slow link takes minutes; registering it does not.
// The answer is awaited a little past the clone's own deadline there, so that one reports.
const CLONE_TIMEOUT_MS = AGENT_CLONE_TIMEOUT_MS + 30 * 1_000;
const CREATE_TIMEOUT_MS = 60 * 1_000;
// Accepting a link fingerprints the fresh clone there.
const LINK_TIMEOUT_MS = 60 * 1_000;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The URL another machine clones: a fork's own remote, else the repository's. */
export const cloneUrlOf = (identity: RepositoryIdentity): string =>
  identity.origin?.remoteUrl ?? identity.locator.remoteUrl;

/** The folder relative to home here, so it lands in the same place there; one rule with the app's. */
export const destinationFor = (sourceRoot: string): string => defaultDestinationFolder(sourceRoot);

/** `repo` from `git@host:owner/repo.git`, `https://host/owner/repo` or a path. */
export function repositoryNameOf(cloneUrl: string): string {
  const last = cloneUrl
    .replace(/[\\/]+$/u, "")
    .split(/[/:\\]/u)
    .findLast(Boolean);
  return (last ?? "project").replace(/\.git$/iu, "") || "project";
}

/** Git's words for a remote the machine has no working credentials for. */
const CREDENTIAL_FAILURE =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|host key verification failed|invalid username or password|password authentication is not supported|repository not found|returned error: 40[13]|access denied/iu;

export const isCredentialFailure = (message: string) => CREDENTIAL_FAILURE.test(message);

/** What the user does on `label` so its git can read the repository. */
export const credentialHint = (label: string) =>
  `${label} has no working git credentials for this repository. On ${label}, sign in with gh auth login if gh is not signed in, then run ${SETUP_GIT_COMMAND} so git uses it (provisioning ${label} again runs it too), or retry with protocol "https" when its SSH key is refused. Then call studio_project_add_to_machine again.`;

/** The hint a launch adds when the project is not on the machine yet. */
export const addToMachineHint = (
  machine: Pick<OrchestratorMcpMachineRef, "label">,
  projectId: ProjectId,
) =>
  `To put this project there, call studio_project_add_to_machine {machine:"${machine.label}", projectId:"${projectId}"}: it clones the repository there, or copies the project folder when it has no Git remote. Then launch again with machine:"${machine.label}" and the machineProjectId it returns.`;

/** The project here when it has no folder; undefined for a folder-backed or missing one. */
const readFolderless = Effect.fn("mcp.addToMachine.readFolderless")(function* (
  projectId: ProjectId,
) {
  const projects = yield* ProjectService.ProjectService;
  const project = Option.getOrUndefined(
    yield* projects.getById(projectId).pipe(Effect.mapError(unavailable)),
  );
  return project !== undefined && project.workspaceRoot === null ? project : undefined;
});

/** `project` with its repository, read now when a folder added a moment ago has none cached. */
export const withRepository = Effect.fnUntraced(function* <P extends FolderProject>(
  project: P,
  options?: { readonly refresh?: boolean },
) {
  if (project.repositoryIdentity != null) return project;
  const resolver = Option.getOrUndefined(
    yield* Effect.serviceOption(RepositoryIdentityResolver.RepositoryIdentityResolver),
  );
  if (resolver === undefined) return project;
  return {
    ...project,
    repositoryIdentity: yield* resolver.resolve(project.workspaceRoot, options),
  } as P;
});

/** An ordinary code project: not deleted, archived, made by a check, or personal. */
export const isOrdinaryCodeProject = (project: Project) => {
  const settings = project.workspaceSettings;
  return (
    project.deletedAt === null &&
    settings?.archived !== true &&
    settings?.origin !== "automated" &&
    (settings?.kind === undefined || settings.kind === "code")
  );
};

/**
 * The ordinary code projects here with a folder, with their repositories, that the caller
 * may read. Folder links are resolved, so each one's place in its repository is known.
 */
export const localCodeProjects = Effect.fn("mcp.addToMachine.localCodeProjects")(function* (
  callerProjectId: ProjectId | undefined,
) {
  const projects = yield* ProjectService.ProjectService;
  const snapshot = yield* projects.snapshot.pipe(Effect.mapError(unavailable));
  const found: FolderProject[] = [];
  for (const project of snapshot.projects) {
    if (project.workspaceRoot === null || !isOrdinaryCodeProject(project)) continue;
    // A project switched off for the personal assistant is not named to it (1687).
    const readable = yield* assertAssistantMayRead(callerProjectId, project).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (readable)
      found.push(
        yield* withRealFolder(
          yield* withRepository({ ...project, workspaceRoot: project.workspaceRoot }),
        ),
      );
  }
  return found;
});

/** `cloneUrl` as `repositoryKeyOf` names the repository of a project. */
const repositoryKeyOfUrl = (cloneUrl: string) => normalizeGitRemoteUrl(cloneUrl).toLowerCase();

/**
 * The project here that is a checkout of `cloneUrl` at its root, so a clone made there
 * joins it. Undefined when there is none; several are the caller's to choose from.
 */
const localProjectOfUrl = Effect.fn("mcp.addToMachine.localProjectOfUrl")(function* (
  cloneUrl: string,
  callerProjectId: ProjectId | undefined,
) {
  const key = repositoryKeyOfUrl(cloneUrl);
  const ofRepository = (yield* localCodeProjects(callerProjectId)).filter(
    (project) => repositoryKeyOf(project) === key,
  );
  const matches = ofRepository.filter((project) => repositoryPlaceOf(project) === "");
  // One of these may be the checkout itself, so "none here" and "that one" are guesses.
  const unplaced = ofRepository.filter((project) => repositoryPlaceOf(project) === null);
  if (unplaced.length > 0)
    return yield* invalid(
      `Where these projects here sit in this repository could not be read: ${unplaced.map(namedProject).join(", ")}.${matches.length === 0 ? "" : ` Also a checkout of it here: ${matches.map(namedProject).join(", ")}.`} Nothing was added there. Pass projectId for the one it belongs to instead of cloneUrl, or separate:true to keep the project there on its own.`,
    );
  if (matches.length > 1)
    return yield* invalid(
      `${matches.length} projects here are checkouts of this repository: ${matches.map(namedProject).join(", ")}. Pass projectId for the one it belongs to instead of cloneUrl, or separate:true to keep the project there on its own.`,
    );
  return matches[0];
});

/** A project as a refusal names it: title, id and folder. */
export const namedProject = (project: FolderProject) =>
  `${project.title} (${project.id}, ${project.workspaceRoot})`;

const readCloneUrl = Effect.fn("mcp.addToMachine.readCloneUrl")(function* (projectId: ProjectId) {
  const projects = yield* ProjectService.ProjectService;
  const project = Option.getOrUndefined(
    yield* projects.getById(projectId).pipe(Effect.mapError(unavailable)),
  );
  if (project === undefined) return yield* invalid("The project was not found.");
  // A project with no folder is added by addFolderlessProjectToMachine before this is read.
  const workspaceRoot = project.workspaceRoot;
  if (workspaceRoot === null)
    return yield* invalid("This project has no folder. Attach a folder first.");
  // An untracked folder inside a checkout is not in a clone of it, so it has no remote.
  const placed = yield* withTrackedRepository(
    yield* withRepository({ ...project, workspaceRoot }, { refresh: true }),
  );
  // No remote another machine could clone (or no Git at all): the folder is copied instead.
  return {
    // Its folder as the user wrote it, which the folder there is named after.
    project: { ...placed, workspaceRoot },
    // Null when it cannot be told, which is never read as the repository's root.
    place: placeInRepository(placed),
    cloneUrl: placed.repositoryIdentity == null ? null : cloneUrlOf(placed.repositoryIdentity),
  };
});

/** What the agent does about the secret files a folder copy left here. */
const secretsNext = (machineLabel: string, workspaceRoot: string, secrets: ReadonlyArray<string>) =>
  secrets.length === 0
    ? ""
    : ` Secret files stayed here: ${secrets.join(", ")}. Send each one the work there needs with studio_file_transfer {machine:"${machineLabel}", direction:"send", path, destinationPath} (under ${workspaceRoot} for a file in the project); the owner approves each one.`;

/**
 * Clones a repository on another machine with that machine's own credentials
 * and registers it there. That machine decides: its clone and create refuse
 * a grant that does not cover all of its projects. Only an agent in a thread
 * here or an outside client the user approved here may ask; work another
 * machine started here may not reach a third one this way.
 */
export const addProjectToMachine = Effect.fn("mcp.addProjectToMachine")(function* (
  input: AddToMachineInput,
) {
  const context = yield* readCaller();
  yield* fleetPrincipalOf(context, "act");
  // A project switched off for the personal assistant is not copied by it either (1687).
  yield* assertAssistantMayReadId(context.caller?.projectId, input.projectId);
  // Copying a project clones and writes on another machine, outside a narrow
  // conversation's own folder (1687 AC-05).
  yield* refuseNarrowProjectEnvironmentWrite(context.caller?.projectId);
  if ((yield* workGrantOf(context)) !== undefined)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Work another machine started here cannot add projects to other machines. Ask the user on the machine the work came from.",
    });
  if ((input.projectId === undefined) === (input.cloneUrl === undefined))
    return yield* invalid("Pass either projectId (a project here) or cloneUrl, not both.");
  const separate = input.separate === true;
  if (input.linkExisting !== undefined && separate)
    return yield* invalid("Pass either linkExisting or separate:true, not both.");
  if (input.linkExisting !== undefined && input.destinationPath !== undefined)
    return yield* invalid(
      "linkExisting links a project that is already there, so nothing is cloned or copied: omit destinationPath.",
    );
  const remote = yield* RemoteWorkers.RemoteWorkers;
  const target = yield* remote.resolveMachine(input.machine);
  if (target.kind !== "remote")
    return yield* invalid(
      "That is this machine. Use studio_project_clone, then studio_project_create, to add a repository here.",
    );
  const machine = target.machine;
  // A project with no folder: nothing to clone or copy, only a copy to make and link (1647).
  const folderless =
    input.projectId === undefined ? undefined : yield* readFolderless(input.projectId);
  if (folderless !== undefined) {
    if (input.linkExisting !== undefined || separate)
      return yield* invalid(
        "This project has no folder, so it is always added as a new linked copy: omit linkExisting and separate.",
      );
    if (
      input.destinationPath !== undefined ||
      input.branch !== undefined ||
      input.protocol !== undefined
    )
      return yield* invalid(
        "This project has no folder, so there is nothing to clone or copy: omit destinationPath, branch and protocol.",
      );
    yield* refuseAssistantChangingOtherProject(context.caller?.projectId, folderless.id);
    return yield* addFolderlessProjectToMachine({
      remote: yield* RemoteWorkers.RemoteWorkers,
      project: folderless,
      machine,
      title: input.title,
    });
  }
  // A URL of a repository that is already a project here means that project.
  const ofUrl =
    input.cloneUrl === undefined || separate
      ? undefined
      : yield* localProjectOfUrl(input.cloneUrl, context.caller?.projectId);
  const sourceId = input.projectId ?? ofUrl?.id;
  if (input.linkExisting !== undefined && sourceId === undefined)
    return yield* invalid(
      "No project here is a checkout of this repository at its root, so there is nothing to link. Pass projectId for the project here.",
    );
  // Without separate every way on links a copy there into this project, which changes its
  // machines and can bring in notes: not the assistant's to do to another project (1687).
  if (sourceId !== undefined && !separate)
    yield* refuseAssistantChangingOtherProject(context.caller?.projectId, sourceId);
  const source = sourceId === undefined ? undefined : yield* readCloneUrl(sourceId);
  const linkedTo = ofUrl === undefined ? {} : { linkedTo: ofUrl.id };
  // A tracked folder below the repository's root: the clone holds the whole repository,
  // and the project there is that folder in it.
  const place = source === undefined ? "" : source.place;
  if (source !== undefined && input.linkExisting !== undefined)
    return {
      ...(yield* linkNamedCopy({ project: source.project, machine, copyId: input.linkExisting })),
      ...(source.cloneUrl === null ? {} : { remoteUrl: source.cloneUrl }),
      ...linkedTo,
    };
  const unchecked = (error: { readonly message: string }) =>
    invalid(
      `Could not check ${machine.label} for a project of this repository it already has: ${error.message} Retry, or pass separate:true with destinationPath to clone one more copy that stays on its own.`,
    );
  // No project here to link, but that machine may have the repository already.
  if (source === undefined && !separate) {
    const key = repositoryKeyOfUrl(input.cloneUrl!);
    const there = (yield* listProjectsOn(machine).pipe(Effect.mapError(unchecked))).filter(
      (project) =>
        isOrdinaryCodeProject(project) &&
        repositoryKeyOf(project) === key &&
        // Unknown may be the root. Another place in the repository is not a checkout of it.
        !repositoryPlaceOf(project),
    );
    if (there.length > 0)
      return yield* invalid(
        `${machine.label} already has this repository: ${there.map(namedProject).join(", ")}. Nothing was added there. Launch there with machineProjectId${there.length === 1 ? `:"${there[0]!.id}"` : " set to one of these ids"}, or pass separate:true to add one more on its own.`,
      );
  }
  // The repository is already there as a project of its own: link it rather than
  // cloning a second copy, which every machine would list as one more project.
  // destinationPath does not skip this: a second copy there is made only with separate.
  if (source !== undefined && !separate) {
    // This project already names a copy there (linked, or saved as its project on that
    // machine). One that cannot be used is repaired or relinked, never replaced by
    // linking or cloning another, which would undo an unlink or make two copies there.
    const listedThere =
      source.project.workspaceSettings?.logicalProject?.members.find(
        (member) => member.environmentId === machine.environmentId,
      )?.projectId ?? RemoteWorkers.savedWorkerMachine(source.project, machine)?.projectId;
    if (listedThere != null)
      return yield* invalid(
        `${ofUrl === undefined ? "This project" : `${namedProject(ofUrl)}, the project here of this repository,`} is already on ${machine.label} as ${listedThere}. Launch there with machineProjectId:"${listedThere}"; if it is gone or was unlinked, ask the user to relink it (its sidebar menu > Link…) or remove it in Settings > Machines, or pass separate:true with destinationPath to clone one more copy that stays on its own.`,
      );
    // A failed search is reported, not read as "no copy": cloning then would add the
    // very duplicate this check prevents.
    const existing = yield* linkExistingCopy({ project: source.project, machine }).pipe(
      Effect.mapError(unchecked),
    );
    if (existing.kind === "ambiguous")
      return yield* invalid(
        `${machine.label} already has ${existing.candidates.length === 1 ? "a project" : `${existing.candidates.length} projects`} of this repository that may be this one: ${existing.candidates
          .map((copy) => `${copy.title} (${copy.id}, ${copy.workspaceRoot})`)
          .join(
            ", ",
          )}. Ask the user which one to link and pass its id as linkExisting, or pass separate:true with destinationPath to clone one more copy that stays on its own.`,
      );
    if (existing.kind === "unlinked") {
      // A copy with history of its own is the person's to link; any other is tried once more.
      if (!existing.linkTried)
        return yield* unlinkedCopyFailure(
          machine,
          existing.copy,
          `${existing.problem} When the user asked to link it, call studio_project_add_to_machine {machine:"${machine.label}", projectId:"${source.project.id}", linkExisting:"${existing.copy.id}"} instead; its threads stay there.`,
        );
      yield* linkedOrFail({
        sourceId: source.project.id,
        machine,
        copy: existing.copy,
        place,
        first: { linked: false, problem: existing.problem },
      });
    }
    if (existing.kind === "linked" || existing.kind === "unlinked")
      return {
        machine,
        projectId: existing.copy.id,
        title: existing.copy.title,
        workspaceRoot: existing.copy.workspaceRoot,
        ...(source.cloneUrl === null ? {} : { remoteUrl: source.cloneUrl }),
        linked: true,
        existingCopy: true,
        ...linkedTo,
        next: `Launch there with studio_thread_launch {machine:"${machine.label}", machineProjectId:"${existing.copy.id}"}.`,
      };
  }
  if (place === null)
    return yield* invalid(
      `Where ${source?.project.workspaceRoot} sits in its repository could not be read, so ${machine.label} was not checked for a copy of it. Nothing was added there. Ask the user to attach the folder by its real path, inside the repository, then try again.`,
    );
  // Asked before anything is made there: a machine that cannot link would be left with
  // a project of its own that every machine lists a second time.
  if (source !== undefined && !separate && !(yield* peerRunsEqualCoordinators(remote, machine)))
    return yield* invalid(
      `Update Persi on ${machine.label} to link projects. Nothing was added there.`,
    );
  if (source !== undefined && source.cloneUrl === null)
    return yield* copyProjectFolder({
      project: source.project,
      machine,
      destinationPath: input.destinationPath ?? destinationFor(source.project.workspaceRoot),
      branch: input.branch,
      separate,
    });
  const cloneUrl = source?.cloneUrl ?? input.cloneUrl!;
  // An older machine compares two folders only by a repository at their root, and this
  // one has none, so its copy would be left there unlinked.
  if (place !== "" && !separate && !(yield* peerLinksRepositoryFolders(remote, machine)))
    return yield* invalid(
      `${folderLinkNeedsUpdate(machine)} Nothing was added there. This project is the folder ${place} of its repository. Pass separate:true only when the user wants that folder there as a project of its own.`,
    );
  // Asked before the clone too: one that lacks the folder, or that the link would not
  // recognise, would be left there with no project or as a second one.
  const identity = source?.project.repositoryIdentity;
  if (source !== undefined && identity != null) {
    const refusal =
      place !== ""
        ? yield* folderMissingFromClone(identity, place)
        : separate
          ? undefined
          : yield* cloneWouldNotLink({ projectId: source.project.id, identity, cloneUrl });
    if (refusal !== undefined) return yield* invalid(refusal);
  }
  const sourceRoot =
    place === "" ? source?.project.workspaceRoot : source?.project.repositoryIdentity?.rootPath;
  const destinationPath =
    input.destinationPath ??
    (sourceRoot ? destinationFor(sourceRoot) : `~/${repositoryNameOf(cloneUrl)}`);
  const cloneThere = (resumeExisting: boolean) =>
    remote.proxy({
      machine,
      tool: "studio_project_clone",
      arguments: {
        remoteUrl: cloneUrl,
        destinationPath,
        ...(input.protocol === undefined ? {} : { protocol: input.protocol }),
        ...(resumeExisting ? { resumeExisting: true } : {}),
      },
      timeoutMs: CLONE_TIMEOUT_MS,
    });
  const cloned = yield* cloneThere(false).pipe(
    // An earlier call cloned there but could not register it: use that clone when it
    // is a clean one of this repository. An older machine refuses as before.
    Effect.catchIf(
      (error) => DESTINATION_NOT_EMPTY.test(error.message),
      (error) =>
        cloneThere(true).pipe(
          Effect.mapError((retry) =>
            retry.message === error.message || DESTINATION_NOT_EMPTY.test(retry.message)
              ? error
              : retry,
          ),
        ),
    ),
    Effect.mapError((error) =>
      error.code === "orchestration_error" && isCredentialFailure(error.message)
        ? new OrchestratorMcpFailure({
            code: error.code,
            message: `${error.message} ${credentialHint(machine.label)}`,
          })
        : error,
    ),
    Effect.flatMap((answer) =>
      Schema.decodeUnknownEffect(SourceControlCloneRepositoryResult)(answer).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `${machine.label} cloned the repository to ${destinationPath} but sent an answer this machine could not read, so no project was made of it there.`,
            }),
        ),
      ),
    ),
  );
  const projectFolder = folderIn(cloned.cwd, place);
  const title = input.title ?? source?.project.title ?? repositoryNameOf(cloneUrl);
  const created = yield* remote
    .proxy({
      machine,
      tool: "studio_project_create",
      arguments: {
        title,
        workspaceRoot: projectFolder,
        // A check's project stays a check's project there; a folder guess is never saved.
        ...(source?.project.workspaceSettings?.origin === "automated"
          ? { origin: "automated" }
          : {}),
      },
      timeoutMs: CREATE_TIMEOUT_MS,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: error.code,
            message: `${error.message} The clone is at ${cloned.cwd} on ${machine.label}; ask the user to add ${place === "" ? "that folder" : projectFolder} as a project there.`,
          }),
      ),
      Effect.flatMap((answer) =>
        Schema.decodeUnknownEffect(Project)(answer).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `${machine.label} registered the project at ${projectFolder} but sent an answer this machine could not read. studio_machine_list shows its projects there.`,
              }),
          ),
        ),
      ),
    );
  if (source !== undefined && !separate)
    yield* linkedOrFail({
      sourceId: source.project.id,
      machine,
      // Created at the clone, so a copy that came back without a folder is still there.
      copy: { id: created.id, workspaceRoot: created.workspaceRoot ?? projectFolder },
      place,
      first: yield* linkCopy({ sourceId: source.project.id, machine, copyId: created.id, place }),
    });
  const strategy =
    input.branch === undefined
      ? ""
      : `, workspaceStrategy:{type:"worktree",baseRef:"${input.branch}",branch:"<new branch>",startFromOrigin:true}`;
  return {
    machine,
    projectId: created.id,
    title: created.title,
    workspaceRoot: created.workspaceRoot,
    remoteUrl: cloned.remoteUrl,
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    ...(separate ? KEPT_SEPARATE : source === undefined ? {} : { linked: true }),
    ...linkedTo,
    next: `Launch there with studio_thread_launch {machine:"${machine.label}", machineProjectId:"${created.id}"${strategy}}.`,
  };
});

/** `place` (forward slashes) below `root`, in the separators `root` is written with. */
export const folderIn = (root: string, place: string): string => {
  if (place === "") return root;
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/u, "")}${separator}${place.split("/").join(separator)}`;
};

/** What the answer says of a project the caller asked to keep on its own there. */
const KEPT_SEPARATE = { linked: false, separate: true } as const;

/**
 * A project with no Git remote (or no Git at all) goes there as a folder copy: the
 * same engine as Handoff > Copy files, into a folder that does not exist yet there,
 * without secrets or rebuildable folders, then linked as a member of this project.
 */
const copyProjectFolder = Effect.fn("mcp.addToMachine.copyProjectFolder")(function* (input: {
  readonly project: FolderProject;
  readonly machine: OrchestratorMcpMachineRef;
  readonly destinationPath: string;
  readonly branch: string | undefined;
  readonly separate: boolean;
}) {
  const remote = yield* RemoteWorkers.RemoteWorkers;
  const { machine } = input;
  const copied = yield* runAgentCopy({
    projectId: input.project.id,
    workspaceRoot: input.project.workspaceRoot,
    machine,
    targetFolder: input.destinationPath,
    // Answering no is how the copy is left unlinked, which is what separate asks for.
    equalPeer: input.separate ? Effect.succeed(false) : peerRunsEqualCoordinators(remote, machine),
    receive: (args, timeoutMs) =>
      remote.proxy({
        machine,
        tool: "studio_folder_copy_receive",
        arguments: args as unknown as Record<string, unknown>,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
  });
  if (!copied.linked && !input.separate)
    yield* linkedOrFail({
      sourceId: input.project.id,
      machine,
      copy: { id: copied.projectId, workspaceRoot: copied.workspaceRoot },
      first: { linked: false, problem: copied.linkProblem },
    });
  const strategy =
    input.branch === undefined
      ? ""
      : `, workspaceStrategy:{type:"worktree",baseRef:"${input.branch}",branch:"<new branch>",startFromOrigin:false}`;
  return {
    machine,
    projectId: copied.projectId,
    title: input.project.title,
    workspaceRoot: copied.workspaceRoot,
    copied: true,
    leftOut: copied.leftOut,
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    ...(input.separate ? KEPT_SEPARATE : { linked: true }),
    next: `Launch there with studio_thread_launch {machine:"${machine.label}", machineProjectId:"${copied.projectId}"${strategy}}.${secretsNext(machine.label, copied.workspaceRoot, copied.leftOut.secretFiles)}`,
  };
});

const decodeListedProject = Schema.decodeUnknownOption(Project);

// A machine lists at most this many pages of 100 projects for a copy search.
const MAX_COPY_SEARCH_PAGES = 10;

/** Every project another machine lists, newest snapshot, for finding a copy there. */
export const listProjectsOn = Effect.fn("mcp.addToMachine.listProjectsOn")(function* (
  machine: OrchestratorMcpMachineRef,
) {
  const remote = yield* RemoteWorkers.RemoteWorkers;
  const listed: FolderProject[] = [];
  let cursor: number | null = 0;
  for (let page = 0; page < MAX_COPY_SEARCH_PAGES && cursor !== null; page++) {
    const answer: unknown = yield* remote.proxy({
      machine,
      tool: "studio_project_list",
      arguments: { cursor, limit: 100 },
    });
    const record = typeof answer === "object" && answer !== null ? answer : {};
    const rows = "projects" in record && Array.isArray(record.projects) ? record.projects : null;
    // An answer without the list is not an empty one.
    if (rows === null)
      return yield* invalid(`${machine.label} sent a project list this machine could not read.`);
    for (const row of rows) {
      const decoded = decodeListedProject(row);
      // A project there with no folder is never a copy of a repository here.
      if (Option.isSome(decoded) && decoded.value.workspaceRoot !== null)
        listed.push({ ...decoded.value, workspaceRoot: decoded.value.workspaceRoot });
    }
    cursor =
      "nextCursor" in record && typeof record.nextCursor === "number" ? record.nextCursor : null;
  }
  if (cursor !== null)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${machine.label} lists more than ${MAX_COPY_SEARCH_PAGES * 100} projects, so not all of them were checked.`,
    });
  return listed;
});

/** A project with a folder attached: only these are copies of a repository. */
export type FolderProject = Project & { readonly workspaceRoot: string };

export type ExistingCopyOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly candidates: ReadonlyArray<FolderProject> }
  | { readonly kind: "linked"; readonly copy: FolderProject }
  | {
      readonly kind: "unlinked";
      readonly copy: FolderProject;
      readonly problem: string;
      /** A link was tried and failed; false when the copy is left for the person to link. */
      readonly linkTried: boolean;
    };

/**
 * Whether the project `copyId` on `machine` ever had a thread, archived and subagent ones
 * included; undefined when the answer cannot be read.
 */
const copyHasThreads = (machine: OrchestratorMcpMachineRef, copyId: ProjectId) =>
  Effect.gen(function* () {
    const remote = yield* RemoteWorkers.RemoteWorkers;
    const answer: unknown = yield* remote.proxy({
      machine,
      tool: "studio_thread_list",
      arguments: { projectId: copyId, includeArchived: true, includeSubagents: true, limit: 1 },
    });
    const record = typeof answer === "object" && answer !== null ? answer : {};
    const threads = "threads" in record && Array.isArray(record.threads) ? record.threads : null;
    const total = "total" in record && typeof record.total === "number" ? record.total : null;
    // An older machine ignores includeArchived and lists only active threads; it says
    // so by not echoing the flag, and then archived history cannot be ruled out.
    const archivedCounted = "includeArchived" in record && record.includeArchived === true;
    if (threads === null || total === null) return undefined;
    if (threads.length > 0 || total > 0) return true;
    return archivedCounted ? false : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Why the copy there is not joined on resemblance alone: threads, memory notes, a goal or
 * instructions of its own, or an answer about them that cannot be read. The person links
 * it with Link…, where they compare both, or asks for it by name (`linkExisting`).
 * Undefined when it holds nothing of its own.
 */
const ownHistoryProblem = Effect.fn("mcp.addToMachine.ownHistoryProblem")(function* (
  project: Project,
  machine: OrchestratorMcpMachineRef,
  copy: FolderProject,
) {
  const threads = yield* copyHasThreads(machine, copy.id);
  const notes = yield* noteNamesOn(machine, copy.id).pipe(
    // Each machine writes the repository list itself; it is not a person's note.
    Effect.map((names) => names.some((name) => name !== REPOSITORY_NOTE)),
    Effect.orElseSucceed(() => undefined),
  );
  const ownText = (field: "goal" | "instructions") => {
    const there = copy.workspaceSettings?.[field] ?? "";
    return there.trim() !== "" && there !== project.workspaceSettings?.[field];
  };
  const holds = [
    ["threads", threads],
    ["memory notes", notes],
    ["a goal", ownText("goal")],
    ["instructions", ownText("instructions")],
  ] as const;
  const own = holds.filter(([, held]) => held === true).map(([name]) => name);
  const unread = holds.filter(([, held]) => held === undefined).map(([name]) => name);
  if (own.length === 0 && unread.length === 0) return undefined;
  const reasons = [
    ...(own.length === 0 ? [] : [`It has ${own.join(", ")} of its own`]),
    ...(unread.length === 0 ? [] : [`Its ${unread.join(" and ")} could not be read`]),
  ];
  return `${reasons.join(". ")}, so it was not linked automatically. Open its menu in the sidebar and choose Link… to compare both and choose what to keep.`;
});

/**
 * The same repository was added on `machine` on its own, so it is listed there as a
 * second project with the same name. Links that copy into this project, as Link…
 * does, so one project spans both machines. Only a single certain copy that has no
 * threads, notes, goal or instructions of its own is linked. Several, or one whose place
 * in the repository is unknown, are left for the person to choose, and one with history
 * until they ask for it. A copy that already joined this project there, when the link's
 * last step here did not finish, is linked again to finish it.
 *
 * With `consented`, the caller named `copyId` because the user asked to link it: its
 * threads do not matter, but a copy that does not qualify, or a note both sides hold
 * under one name, fails with the reason and changes nothing.
 */
export const linkExistingCopy = Effect.fn("mcp.addToMachine.linkExistingCopy")(function* (input: {
  readonly project: Project;
  readonly machine: OrchestratorMcpMachineRef;
  /** Only this project there (a launch's machineProjectId) may be linked. */
  readonly copyId?: ProjectId | undefined;
  readonly consented?: boolean | undefined;
}) {
  const project = yield* withTrackedRepository(input.project);
  const consented = input.consented === true;
  const matchable = canMatchRemoteCopies(project);
  const shared = project.workspaceSettings?.logicalProject != null;
  if (!shared && !matchable && !consented) return { kind: "none" } as ExistingCopyOutcome;
  const listed = (yield* listProjectsOn(input.machine)).filter(
    (candidate) => input.copyId === undefined || candidate.id === input.copyId,
  );
  const halfLinked = halfLinkedRemoteCopies({
    local: project,
    environmentId: input.machine.environmentId,
    remote: listed,
  });
  if (halfLinked.length > 1)
    return { kind: "ambiguous", candidates: halfLinked } as ExistingCopyOutcome;
  const resumed = halfLinked[0];
  // Empty as well when this project has no repository to match by.
  const copies =
    resumed === undefined ? unlinkedRemoteCopies({ local: project, remote: listed }) : [];
  if (resumed === undefined && copies.length === 0) {
    if (consented)
      return yield* invalid(
        `${input.copyId} on ${input.machine.label} was not linked: ${notLinkableReason(project, listed[0])} Nothing was changed.`,
      );
    return { kind: "none" } as ExistingCopyOutcome;
  }
  if (
    copies.length > 1 ||
    (!consented && copies.some((candidate) => !sameRepositoryPlace(project, candidate)))
  )
    return { kind: "ambiguous", candidates: copies } as ExistingCopyOutcome;
  const copy = resumed ?? copies[0]!;
  if (resumed === undefined && consented)
    yield* refuseSharedNoteNames({
      projectId: project.id,
      machine: input.machine,
      copyId: copy.id,
    });
  if (resumed === undefined && !consented) {
    const problem = yield* ownHistoryProblem(project, input.machine, copy);
    if (problem !== undefined)
      return { kind: "unlinked", copy, linkTried: false, problem } as ExistingCopyOutcome;
  }
  const outcome = yield* linkCopy({
    sourceId: project.id,
    machine: input.machine,
    copyId: copy.id,
    place: placeInRepository(project),
  });
  return (
    outcome.linked
      ? { kind: "linked", copy }
      : { kind: "unlinked", copy, problem: outcome.problem, linkTried: true }
  ) as ExistingCopyOutcome;
});

/** Why a project there cannot join `project`, in words for the person who asked. */
const notLinkableReason = (project: Project, copy: FolderProject | undefined): string => {
  if (copy === undefined)
    return "no project with a folder there has that id. studio_machine_list shows the projects there.";
  const settings = copy.workspaceSettings;
  if (copy.deletedAt !== null) return "it was deleted there.";
  if (settings?.archived === true) return "it is archived there. Ask the user to restore it first.";
  if (!isOrdinaryCodeProject(copy)) return "it is not an ordinary code project.";
  if (!canMatchRemoteCopies(project))
    return "the project here is not in a repository with a remote, or its folder is not tracked by the repository around it, so the two cannot be compared.";
  if (!mayBeSameRepositoryPlace(project, copy))
    return "it is not a checkout of the same repository at the same place in it.";
  if (settings?.logicalProject?.members.some((member) => member.projectId !== copy.id))
    return "it already belongs to another shared project.";
  return "it was linked, unlinked or handed off before, so only the user links it again, with Link… in its sidebar menu.";
};

const RemoteNoteNames = Schema.Struct({
  files: Schema.Array(Schema.Struct({ name: Schema.String })),
  totalFiles: Schema.Number,
});
const NOTE_PAGE = 1_000;
const MAX_NOTE_PAGES = 20;

/** Every memory note name of a project on `machine`; fails when not all of them were read. */
const noteNamesOn = Effect.fn("mcp.addToMachine.noteNamesOn")(function* (
  machine: OrchestratorMcpMachineRef,
  projectId: ProjectId,
) {
  const remote = yield* RemoteWorkers.RemoteWorkers;
  const names: string[] = [];
  for (let page = 0; page < MAX_NOTE_PAGES; page++) {
    const answer = yield* remote.proxy({
      machine,
      tool: "studio_project_memory_list",
      arguments: { projectId, limit: NOTE_PAGE, offset: names.length },
    });
    const listed = yield* Schema.decodeUnknownEffect(RemoteNoteNames)(answer);
    names.push(...listed.files.map((file) => file.name));
    if (names.length >= listed.totalFiles) return names;
    if (listed.files.length === 0) break;
  }
  return yield* invalid("The list was cut short.");
});

/**
 * Refuses the link when both sides hold a note under one name: only the person chooses
 * which text stays, in the Link dialog. Notes that cannot be read count as a conflict.
 */
const refuseSharedNoteNames = Effect.fn("mcp.addToMachine.refuseSharedNoteNames")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly machine: OrchestratorMcpMachineRef;
    readonly copyId: ProjectId;
  }) {
    const { label } = input.machine;
    const unread = (where: string) => () =>
      invalid(
        `The memory notes ${where} could not be read, so the two could not be compared. Nothing was linked. Try again, or ask the user to link them: open the project's menu in the sidebar and choose Link….`,
      );
    const workspace = Option.getOrUndefined(
      yield* Effect.serviceOption(ProjectWorkspaceService.ProjectWorkspaceService),
    );
    if (workspace === undefined) return yield* unread("here")();
    const here = yield* workspace
      .readWorkspace({ projectId: input.projectId })
      .pipe(Effect.mapError(unread("here")));
    const there = new Set(
      yield* noteNamesOn(input.machine, input.copyId).pipe(Effect.mapError(unread(`on ${label}`))),
    );
    const both = here.memory.files.map((file) => file.name).filter((name) => there.has(name));
    if (both.length > 0)
      return yield* invalid(
        `Both projects hold memory notes with the same name: ${both.join(", ")}. Nothing was linked. Ask the user to link them in the sidebar (the project's menu > Link…), where they choose what to keep for each note.`,
      );
  },
);

const RemoteRoutines = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      scheduledTaskId: Schema.String,
      title: Schema.String,
      enabled: Schema.Boolean,
    }),
  ),
});

/** The copy's routines that are on, which a link leaves running there; undefined when unread. */
const enabledRoutinesOn = (machine: OrchestratorMcpMachineRef, projectId: ProjectId) =>
  Effect.gen(function* () {
    const remote = yield* RemoteWorkers.RemoteWorkers;
    const answer = yield* remote.proxy({
      machine,
      tool: "list_scheduled_tasks",
      arguments: { projectId },
    });
    const { tasks } = yield* Schema.decodeUnknownEffect(RemoteRoutines)(answer);
    return tasks
      .filter((task) => task.enabled)
      .map((task) => ({ id: task.scheduledTaskId, title: task.title }));
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Links the project the caller named there (`linkExisting`), history and all. */
const linkNamedCopy = Effect.fn("mcp.addToMachine.linkNamedCopy")(function* (input: {
  readonly project: FolderProject;
  readonly machine: OrchestratorMcpMachineRef;
  readonly copyId: ProjectId;
}) {
  const { project, machine, copyId } = input;
  const member = project.workspaceSettings?.logicalProject?.members.find(
    (candidate) => candidate.environmentId === machine.environmentId,
  );
  if (member !== undefined)
    return yield* invalid(
      member.projectId === copyId
        ? `${copyId} on ${machine.label} is already linked to this project. Launch there with machineProjectId:"${copyId}".`
        : `This project is already on ${machine.label} as ${member.projectId}, and a project has one copy on a machine. Ask the user to unlink that one first.`,
    );
  const outcome = yield* linkExistingCopy({ project, machine, copyId, consented: true });
  if (outcome.kind !== "linked" && outcome.kind !== "unlinked")
    return yield* invalid(`${copyId} on ${machine.label} was not linked. Nothing was changed.`);
  if (outcome.kind === "unlinked")
    yield* linkedOrFail({
      sourceId: project.id,
      machine,
      copy: outcome.copy,
      place: placeInRepository(yield* withRealFolder(project)),
      first: { linked: false, problem: outcome.problem },
    });
  const routines = yield* enabledRoutinesOn(machine, copyId);
  const keepRunning =
    routines === undefined || routines.length === 0
      ? ""
      : ` Its routines keep running on ${machine.label}: ${routines.map((routine) => routine.title).join(", ")}.`;
  return {
    machine,
    projectId: outcome.copy.id,
    title: outcome.copy.title,
    workspaceRoot: outcome.copy.workspaceRoot,
    linked: true,
    existingCopy: true,
    ...(routines === undefined ? {} : { routines }),
    next: `Launch there with studio_thread_launch {machine:"${machine.label}", machineProjectId:"${outcome.copy.id}"}. It keeps its own threads, goal and instructions there.${keepRunning}`,
  };
});

export type LinkOutcome =
  | { readonly linked: true }
  | { readonly linked: false; readonly problem: string };

/** Git's refusal of a clone into a folder that already holds something. */
const DESTINATION_NOT_EMPTY = /already exists and is not empty/iu;

/**
 * A copy there that is not linked to the project here: a launch there would be
 * refused, so this is a failure that names the copy and the one way to link it,
 * never a launch instruction.
 */
const unlinkedCopyFailure = (
  machine: OrchestratorMcpMachineRef,
  copy: { readonly id: ProjectId; readonly workspaceRoot: string },
  problem: string,
) =>
  new OrchestratorMcpFailure({
    code: "project_unavailable_on_machine",
    message: `${machine.label} has this repository as a separate project, ${copy.id} at ${copy.workspaceRoot}, but it is not linked to the project here, so work cannot start there yet. ${problem} Once the user has linked it, studio_machine_list shows this project on ${machine.label}.`,
  });

/** Links the copy, trying once more after a first attempt that failed; fails when it still cannot. */
const linkedOrFail = Effect.fn("mcp.addToMachine.linkedOrFail")(function* (input: {
  readonly sourceId: ProjectId;
  readonly machine: OrchestratorMcpMachineRef;
  readonly copy: { readonly id: ProjectId; readonly workspaceRoot: string };
  readonly place?: string | null | undefined;
  readonly first: LinkOutcome;
}) {
  if (input.first.linked) return;
  const again = yield* linkCopy({
    sourceId: input.sourceId,
    machine: input.machine,
    copyId: input.copy.id,
    place: input.place,
  });
  if (again.linked) return;
  return yield* unlinkedCopyFailure(input.machine, input.copy, again.problem);
});

const SaysRepositoryFolderLinks = Schema.Struct({
  features: Schema.Struct({ linkRepositoryFolders: Schema.Literal(true) }),
});
/**
 * Whether `machine` links a folder inside a repository with the same folder there
 * (`RepositoryFingerprint.within`). One that does not say so is treated as older.
 */
const peerLinksRepositoryFolders = (
  remote: RemoteWorkers.RemoteWorkersShape,
  machine: OrchestratorMcpMachineRef,
): Effect.Effect<boolean> =>
  remote.proxy({ machine, tool: "orchestrator_capabilities", arguments: {} }).pipe(
    Effect.map((answer) =>
      Option.isSome(Schema.decodeUnknownOption(SaysRepositoryFolderLinks)(answer)),
    ),
    Effect.orElseSucceed(() => false),
  );

const folderLinkNeedsUpdate = (machine: Pick<OrchestratorMcpMachineRef, "label">) =>
  `Update Persi on ${machine.label} to link a folder inside a repository.`;

/**
 * Makes the copy on `machine` the same project as the one here, as the app's
 * Link… does: prepare here, accept there, commit here. Without it the copy has
 * its own identity and every machine lists it as a second project. A copy that
 * cannot link stays registered; the answer says why and how to link it.
 */
const SaysEqualCoordinators = Schema.Struct({
  features: Schema.Struct({ equalCoordinators: Schema.Literal(true) }),
});
/**
 * Whether `machine` keeps its coordinator when a copy there joins a project. One that
 * does not answer, or does not say so, is treated as a release from before.
 */
const peerRunsEqualCoordinators = (
  remote: RemoteWorkers.RemoteWorkersShape,
  machine: OrchestratorMcpMachineRef,
): Effect.Effect<boolean> =>
  remote.proxy({ machine, tool: "orchestrator_capabilities", arguments: {} }).pipe(
    Effect.map((answer) =>
      Option.isSome(Schema.decodeUnknownOption(SaysEqualCoordinators)(answer)),
    ),
    Effect.orElseSucceed(() => false),
  );

export const linkCopy = Effect.fn("mcp.addToMachine.linkCopy")(function* (input: {
  readonly sourceId: ProjectId;
  readonly machine: OrchestratorMcpMachineRef;
  readonly copyId: ProjectId;
  /** Where the project here sits in its repository; "" or absent at the root, null unknown. */
  readonly place?: string | null | undefined;
}) {
  const unlinked = (reason: string): LinkOutcome => ({
    linked: false,
    problem: `${reason} It is listed as a separate project until you link it: open its menu in the sidebar and choose Link….`,
  });
  const link = Option.getOrUndefined(yield* Effect.serviceOption(ProjectLink.ProjectLink));
  if (link === undefined) return unlinked("This machine could not link the project there.");
  const remote = yield* RemoteWorkers.RemoteWorkers;
  const operationId = yield* randomUuidV4;
  // That machine's accept gives its coordinator up unless it says it keeps it (EC2-04).
  if (!(yield* peerRunsEqualCoordinators(remote, input.machine)))
    return unlinked(`Update Persi on ${input.machine.label} to link projects.`);
  // Asked before prepare writes an identity here that the older machine would then refuse.
  if (
    input.place !== undefined &&
    input.place !== "" &&
    !(yield* peerLinksRepositoryFolders(remote, input.machine))
  )
    return unlinked(folderLinkNeedsUpdate(input.machine));
  const linked = Effect.gen(function* () {
    const prepared = yield* link.prepare({
      operationId,
      projectId: input.sourceId,
      equalCoordinators: true,
      joining: {
        environmentId: input.machine.environmentId,
        projectId: input.copyId,
        coordinatorThreadId: ThreadId.make(`project-coordinator:${input.copyId}`),
      },
    });
    const answer = yield* remote.proxy({
      machine: input.machine,
      tool: "studio_project_link_accept",
      arguments: {
        operationId,
        projectId: input.copyId,
        kept: prepared.kept,
        logicalProject: prepared.logicalProject,
        coordinatorBinding: prepared.coordinatorBinding,
        keptFingerprint: prepared.fingerprint,
        ...(prepared.sharedIcon ? { sharedIcon: prepared.sharedIcon } : {}),
        equalCoordinators: true,
      },
      timeoutMs: LINK_TIMEOUT_MS,
    });
    const accepted = yield* Schema.decodeUnknownEffect(ProjectLinkAcceptResult)(answer);
    yield* link.commit({
      operationId,
      projectId: input.sourceId,
      joining: accepted.member,
      notes: [],
    });
    return { linked: true } as LinkOutcome;
  });
  return yield* linked.pipe(
    Effect.catch((error) =>
      Effect.succeed(
        unlinked(`The project on ${input.machine.label} was not linked: ${error.message}`),
      ),
    ),
  );
});
