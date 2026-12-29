import { withoutLongRunningEffort } from "@specweave-studio/shared/effortLevel";
import { teamRulesClampMode, teamRulesClampToCarried } from "@specweave-studio/shared/teamRules";
import { teamRulesForFolder } from "../teamRules/TeamRules.ts";
import {
  type CardAnswerProvenance,
  CommandId,
  isProjectCoordinatorThreadId,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjectMoveLink,
  type ThreadId,
} from "@specweave-studio/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isPersonalAssistantProject } from "@specweave-studio/shared/personalAssistant";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";

import * as HandoffTurnGate from "../handoff/HandoffTurnGate.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { runFolderOf } from "../project/ProjectRunFolder.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isThreadNotFound } from "../serviceUpdate/ServiceUpdateReopenQuestions.ts";
import { refuseFullAccessUnlessPerson } from "./CardAnswerIntake.ts";
import { THREAD_HELPER_STILL_WORKING, THREAD_STILL_WORKING } from "./Orchestrator.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export type ThreadMoveCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.move-to-project" }
>;

export type ThreadMoveToChatsCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.move-to-chats" }
>;

export interface ThreadMoveResult {
  readonly sequence: number;
  readonly targetThreadId: ThreadId;
  readonly started: boolean;
}

/** A move the app refused before or while it ran; `message` is shown to the user. */
export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  commandId: CommandId,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Moves a thread to another project on this machine by restarting it there.
 *
 * Nothing of the source travels: no messages, provider session, checkpoints,
 * files, worktree, project memory or credentials. The new thread starts in the
 * target project's own folder with that project's settings, and the two
 * threads only link to each other. The source is recorded as moved first, so
 * from then on it refuses new turns (including wakes); then its queue is
 * discarded, the thread archived, its running turn and delegated tasks
 * stopped. A retry with the same command id resumes an interrupted move.
 *
 * A thread outside every project (the Scratch project) has no project folder
 * or memory to leave behind, so it moves as it is: same thread, conversation,
 * folder, runs and queue, only its project changes. One that came out of a
 * project (`leftProject`) still holds that project's session and files, so it
 * returns as it is only there and restarts in any other project.
 */
export class ThreadMoveService extends Context.Service<
  ThreadMoveService,
  {
    /**
     * `movedBy` is who asked (1550 AC-10), read only when the target project's
     * default would raise the thread to Full access: only a person may.
     */
    readonly move: (
      command: ThreadMoveCommand,
      movedBy: Effect.Effect<CardAnswerProvenance>,
    ) => Effect.Effect<ThreadMoveResult, ThreadMoveError>;
    /**
     * Takes a thread out of its project as it is, into this machine's chats. It keeps the
     * folder it works in and its access; the project's goal, instructions, memory and knowledge
     * stop with its next turn, so it must not be working.
     */
    readonly moveToChats: (
      command: ThreadMoveToChatsCommand,
      movedBy: Effect.Effect<CardAnswerProvenance>,
    ) => Effect.Effect<{ readonly sequence: number }, ThreadMoveError>;
  }
>()("specweave-studio/orchestration-v2/ThreadMoveService") {}

const HELPER_STAYS = "This is a helper of another thread. Move that thread instead.";

/**
 * Credentials only agents and other machines' servers hold. `local-cli` is not one: a person's
 * browser on a headless server signs in with the startup link, and a shell there is the owner.
 */
const AGENT_ROUTES: ReadonlySet<string> = new Set(["mcp-client", "worker-grant", "management-key"]);

/**
 * A helper is part of the thread that started it. A coordinator's worker is a conversation of
 * its own, and so is one the person placed, which it stays when the coordinator is replaced.
 */
const isHelper = (
  thread: OrchestrationV2AppThread,
  project: Parameters<typeof isProjectCoordinatorThreadId>[1] | null,
) => {
  const parentThreadId = thread.lineage.parentThreadId;
  return (
    isProviderNativeSubagentThread(thread) ||
    thread.purpose === "advisor" ||
    (thread.lineage.relationshipToParent === "subagent" &&
      thread.listing == null &&
      (parentThreadId === null ||
        project === null ||
        !isProjectCoordinatorThreadId(parentThreadId, project)))
  );
};

/** The adopt command's own words for a thread that works, which the person can act on. */
const refusalOf = (error: { readonly cause?: unknown }) =>
  [THREAD_STILL_WORKING, THREAD_HELPER_STILL_WORKING].find((reason) => reason === error.cause);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const handoffGate = yield* HandoffTurnGate.HandoffTurnGate;
  const receipts = yield* CommandReceiptStoreV2;

  /**
   * An agent's own credential moves nothing. A window on another of the person's machines
   * carries that machine's credential, so it is let through: it is how they move a thread there.
   */
  const refuseAgent = (commandId: CommandId, movedBy: Effect.Effect<CardAnswerProvenance>) =>
    movedBy.pipe(
      Effect.flatMap(({ presence, route }) =>
        presence === "code" && route !== undefined && AGENT_ROUTES.has(route)
          ? Effect.fail(new ThreadMoveError({ commandId, message: "Only you can move a thread." }))
          : Effect.void,
      ),
    );

  /** What an earlier try of the same move already committed; null when it did not. */
  const adoptedBefore = (commandId: CommandId, threadId: ThreadId) =>
    receipts.getByCommandId(CommandId.make(`${commandId}:adopt`)).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadMoveError({
            commandId,
            message: "This move's record could not be read.",
            cause,
          }),
      ),
      Effect.map((found) =>
        Option.isSome(found) &&
        found.value.status === "accepted" &&
        found.value.threadId === threadId
          ? found.value.resultSequence
          : null,
      ),
    );

  /** A copy another machine runs, or is taking over, changes project only there. */
  const refuseHandedOff = (commandId: CommandId, threadId: ThreadId) =>
    handoffGate
      .check(threadId)
      .pipe(
        Effect.flatMap((message) =>
          message === null ? Effect.void : Effect.fail(new ThreadMoveError({ commandId, message })),
        ),
      );

  /**
   * Active routines that post to the thread. A routine runs with its own project's rules and
   * only into that project's threads, so it cannot follow the thread by itself.
   */
  const routinesPostingTo = (threadId: ThreadId) =>
    sql<{ readonly title: string }>`
      SELECT title FROM scheduled_tasks WHERE thread_id = ${threadId} AND enabled = 1
      ORDER BY title ASC`.pipe(Effect.map((rows) => rows.map((row) => row.title)));

  /** The thread and every helper under it: they move together, so each one is checked. */
  const familyOf = (commandId: CommandId, threadId: ThreadId) =>
    Effect.gen(function* () {
      const family = [threadId];
      for (let index = 0; index < family.length; index += 1) {
        const { subagents } = yield* threads.getThreadRecords(family[index]!, ["subagents"]).pipe(
          // A helper whose own record is gone has nothing to move.
          Effect.catchIf(
            (error) => index > 0 && isThreadNotFound(error),
            () => Effect.succeed({ subagents: [] }),
          ),
          Effect.mapError(
            (cause) =>
              new ThreadMoveError({
                commandId,
                message: "This thread's helpers could not be read.",
                cause,
              }),
          ),
        );
        for (const { childThreadId } of subagents)
          if (childThreadId !== null && !family.includes(childThreadId)) family.push(childThreadId);
      }
      return family;
    });

  /** Nothing in the family may be another machine's, or fed by a routine of this project. */
  const refuseBoundFamily = (commandId: CommandId, threadId: ThreadId) =>
    familyOf(commandId, threadId).pipe(
      Effect.flatMap((family) =>
        Effect.forEach(
          family,
          (id) => Effect.andThen(refuseHandedOff(commandId, id), refuseWithRoutines(commandId, id)),
          { discard: true },
        ),
      ),
    );

  const refuseWithRoutines = (commandId: CommandId, threadId: ThreadId) =>
    routinesPostingTo(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadMoveError({
            commandId,
            message: "This thread's routines could not be read.",
            cause,
          }),
      ),
      Effect.flatMap((titles) =>
        titles.length === 0
          ? Effect.void
          : Effect.fail(
              new ThreadMoveError({
                commandId,
                message: `${titles.map((title) => `"${title}"`).join(", ")} ${
                  titles.length === 1 ? "is a routine that posts" : "are routines that post"
                } to this thread. Turn ${
                  titles.length === 1 ? "it" : "them"
                } off or choose another thread for ${
                  titles.length === 1 ? "it" : "them"
                }, then move this one.`,
              }),
            ),
      ),
    );

  const move = Effect.fn("ThreadMoveService.move")(function* (
    command: ThreadMoveCommand,
    movedBy: Effect.Effect<CardAnswerProvenance>,
  ) {
    const refuse = (message: string) =>
      Effect.fail(new ThreadMoveError({ commandId: command.commandId, message }));
    const failed = (message: string) => (cause: unknown) =>
      new ThreadMoveError({ commandId: command.commandId, message, cause });
    const step = (name: string) => CommandId.make(`${command.commandId}:${name}`);

    // Moving work into another project decides where it runs and what it can
    // reach, so only the user does it. Agents start work elsewhere instead.
    if (command.createdBy !== "user") {
      return yield* refuse("Only you can move a thread to another project.");
    }
    if (command.targetThreadId === command.threadId) {
      return yield* refuse("The new thread needs its own id.");
    }
    const { thread: source } = yield* threads
      .getThreadRecords(command.threadId, [])
      .pipe(Effect.mapError(failed("This thread could not be read.")));
    if (source.deletedAt !== null) return yield* refuse("This thread was deleted.");
    if (isProviderNativeSubagentThread(source)) {
      return yield* refuse("This subagent is run by its provider. Move its parent thread instead.");
    }
    if (source.movedTo != null && source.movedTo.threadId !== command.targetThreadId) {
      return yield* refuse(`This thread already moved to "${source.movedTo.title}".`);
    }
    // A retry of a move that landed finishes what was left: the access mode.
    const landed =
      source.projectId === command.targetProjectId
        ? yield* adoptedBefore(command.commandId, command.threadId)
        : null;
    if (source.projectId === command.targetProjectId && landed === null) {
      return yield* refuse("This thread is already in that project.");
    }
    const sourceProject = yield* projects
      .getById(source.projectId, { includeDeleted: true })
      .pipe(Effect.mapError(failed("This thread's project could not be read.")));
    if (
      Option.isSome(sourceProject) &&
      isProjectCoordinatorThreadId(command.threadId, sourceProject.value)
    ) {
      return yield* refuse(
        "A project's coordinator stays with its project. Start a new thread in the other project instead.",
      );
    }
    // The personal assistant's topics stay private to it, and it takes no
    // project's work in, so neither side of a move may be the assistant.
    if (Option.isSome(sourceProject) && isPersonalAssistantProject(sourceProject.value)) {
      return yield* refuse("Persi's topics stay private, so they cannot move to a project.");
    }
    const targetProject = yield* projects
      .getById(command.targetProjectId)
      .pipe(Effect.mapError(failed("That project could not be read.")));
    if (Option.isNone(targetProject)) {
      return yield* refuse("That project is not on this machine.");
    }
    const target = targetProject.value;
    if (isPersonalAssistantProject(target)) {
      return yield* refuse("A thread cannot move into Persi. Start a new topic there instead.");
    }
    if (target.workspaceSettings?.archived || target.workspaceSettings?.paused) {
      return yield* refuse(`Resume or restore ${target.title} before moving threads into it.`);
    }
    // The target project's own defaults, as any new thread there gets them.
    const defaults = resolveProjectSettings(
      yield* serverSettings.getSettings.pipe(
        Effect.mapError(failed(`${target.title}'s settings could not be read.`)),
      ),
      target.id,
      target,
    ).settings;
    // A saved default from before the rules lowers to what they allow.
    const targetRuntimeMode = teamRulesClampToCarried(
      teamRulesClampMode(
        yield* teamRulesForFolder(target.workspaceRoot),
        defaults.defaultRuntimeMode,
      ),
      source.origin?.carried,
    );
    // Full access accepts waiting approvals as the app, so code may not move a thread into it.
    if (targetRuntimeMode === "full-access" && source.runtimeMode !== "full-access") {
      yield* refuseFullAccessUnlessPerson(
        movedBy,
        (message) => new ThreadMoveError({ commandId: command.commandId, message }),
      );
    }
    // After the Full access rule, whose words say where the person can do it.
    yield* refuseAgent(command.commandId, movedBy);

    const leftProject = source.leftProject ?? null;
    const isChat = yield* folders.isScratch(source.projectId);
    const inPlace =
      landed !== null || (isChat && (leftProject === null || leftProject.projectId === target.id));
    // A retry resumes what the first try began, so it is not asked again.
    if (landed === null && source.movedTo == null) {
      if (isHelper(source, isChat ? null : Option.getOrNull(sourceProject))) {
        return yield* refuse(HELPER_STAYS);
      }
      // A restart leaves the helpers behind, stopped; only the thread itself is replaced.
      if (inPlace) yield* refuseBoundFamily(command.commandId, command.threadId);
      else {
        yield* refuseHandedOff(command.commandId, command.threadId);
        yield* refuseWithRoutines(command.commandId, command.threadId);
      }
    }
    if (inPlace) {
      const adopted =
        landed !== null
          ? { sequence: landed }
          : yield* threads
              .dispatch({
                type: "thread.project.adopt",
                commandId: step("adopt"),
                threadId: command.threadId,
                fromProjectId: source.projectId,
                projectId: target.id,
                listing: command.listing ?? "project",
                leftProject: null,
                ...(leftProject?.pinnedFolder == null
                  ? {}
                  : { unpinFolder: leftProject.pinnedFolder }),
              })
              .pipe(Effect.mapError(failed(`This chat could not be moved to ${target.title}.`)));
      // From its next turn it works with the project's access, like the project's other chats.
      // Sent even when it has that access already: its receipt keeps a later retry of this move
      // from undoing an access mode chosen since.
      const access = yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: step("runtime-mode"),
          threadId: command.threadId,
          runtimeMode: targetRuntimeMode,
          applyOnNextTurn: true,
          // Who moved it raised it (1550 AC-10).
          ...(targetRuntimeMode === "full-access" && source.runtimeMode !== "full-access"
            ? { raisedBy: yield* movedBy }
            : {}),
        })
        .pipe(
          Effect.mapError(
            failed(`The chat moved to ${target.title}, but its access mode did not change.`),
          ),
        );
      return {
        sequence: Math.max(adopted.sequence, access.sequence),
        targetThreadId: command.threadId,
        started: false,
      };
    }

    // 1. The fresh thread, created like any new thread in the target project.
    yield* launches
      .launch({
        commandId: step("create"),
        threadId: command.targetThreadId,
        projectId: target.id,
        title: source.title,
        // The fresh thread is a new one: a long-running effort stays with the thread that chose it.
        modelSelection: withoutLongRunningEffort(
          defaults.defaultModelSelection ?? source.modelSelection,
        ),
        runtimeMode: targetRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: command.creationSource,
      })
      .pipe(Effect.mapError(failed(`The new thread in ${target.title} could not be created.`)));
    // A retry resumes the thread created first; it must be the project asked for.
    const { thread: created } = yield* threads
      .getThreadRecords(command.targetThreadId, [])
      .pipe(Effect.mapError(failed("The new thread could not be read.")));
    if (created.projectId !== target.id) {
      return yield* refuse("This move already started into another project. Close and try again.");
    }

    const movedAt = DateTime.formatIso(yield* DateTime.now);
    const fromLink: OrchestrationV2ThreadProjectMoveLink = {
      threadId: source.id,
      projectId: source.projectId,
      title: source.title,
      movedAt,
    };
    const toLink: OrchestrationV2ThreadProjectMoveLink = {
      threadId: command.targetThreadId,
      projectId: target.id,
      title: source.title,
      movedAt,
    };
    yield* threads
      .dispatch({
        type: "thread.project-move.record",
        commandId: step("record-target"),
        threadId: command.targetThreadId,
        side: "target",
        link: fromLink,
      })
      .pipe(Effect.mapError(failed("The new thread could not be linked to this one.")));
    yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId: step("listing"),
        threadId: command.targetThreadId,
        listing: command.listing ?? "project",
      })
      .pipe(Effect.mapError(failed("Where the new thread is listed could not be saved.")));

    // 2. The source refuses new turns, loses its queue and is archived (an
    //    already archived source is only marked moved).
    const recorded = yield* threads
      .dispatch({
        type: "thread.project-move.record",
        commandId: step("record-source"),
        threadId: command.threadId,
        side: "source",
        link: toLink,
      })
      .pipe(Effect.mapError(failed("This thread could not be marked as moved.")));

    // 3. Its running turn and delegated tasks stop; nothing of it resumes.
    const reason = `Moved to ${target.title} as a fresh thread.`;
    const stopped = yield* threads
      .dispatch({
        type: "thread.stop",
        commandId: step("stop"),
        threadId: command.threadId,
        reason,
      })
      .pipe(Effect.mapError(failed("This thread was moved but could not be stopped. Stop it.")));
    yield* threads
      .stopDelegatedTasks({ commandId: step("stop"), threadId: command.threadId, reason })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("A moved thread's delegated task did not stop", {
            threadId: command.threadId,
            error,
          }),
        ),
      );

    // 4. Optionally the opening request, only once the source can no longer run.
    let sequence = Math.max(recorded.sequence, stopped.sequence);
    if (command.start !== undefined) {
      const sent = yield* threads
        .sendToThread({
          projectId: target.id,
          commandId: step("start"),
          threadId: command.targetThreadId,
          messageId: command.start.messageId,
          text: command.start.text,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: command.creationSource,
        })
        .pipe(
          Effect.mapError(
            failed("The thread moved, but its opening request did not start. Send it again."),
          ),
        );
      sequence = Math.max(sequence, sent.dispatch.sequence);
    }
    return {
      sequence,
      targetThreadId: command.targetThreadId,
      started: command.start !== undefined,
    };
  });

  const moveToChats = Effect.fn("ThreadMoveService.moveToChats")(function* (
    command: ThreadMoveToChatsCommand,
    movedBy: Effect.Effect<CardAnswerProvenance>,
  ) {
    const refuse = (message: string) =>
      Effect.fail(new ThreadMoveError({ commandId: command.commandId, message }));
    const failed = (message: string) => (cause: unknown) =>
      new ThreadMoveError({ commandId: command.commandId, message, cause });
    const { thread } = yield* threads
      .getThreadRecords(command.threadId, [])
      .pipe(Effect.mapError(failed("This thread could not be read.")));
    if (thread.deletedAt !== null) return yield* refuse("This thread was deleted.");
    if (thread.movedTo != null) {
      return yield* refuse(
        thread.movedTo.kind === "handoff"
          ? `This thread continues on ${thread.movedTo.machineLabel ?? "another machine"}. Move it there.`
          : `This thread already moved to "${thread.movedTo.title}".`,
      );
    }
    yield* refuseAgent(command.commandId, movedBy);
    if (yield* folders.isScratch(thread.projectId)) {
      const landed = yield* adoptedBefore(command.commandId, command.threadId);
      if (landed !== null) return { sequence: landed };
      return yield* refuse("This thread is already in Chats.");
    }
    const found = yield* projects
      .getById(thread.projectId, { includeDeleted: true })
      .pipe(Effect.mapError(failed("This thread's project could not be read.")));
    if (Option.isNone(found)) return yield* refuse("This thread's project is not on this machine.");
    const project = found.value;
    if (isPersonalAssistantProject(project)) {
      return yield* refuse("Persi's topics stay private, so they cannot move to Chats.");
    }
    if (isProjectCoordinatorThreadId(command.threadId, project)) {
      return yield* refuse("A project's coordinator stays with its project.");
    }
    if (isHelper(thread, project)) return yield* refuse(HELPER_STAYS);
    yield* refuseBoundFamily(command.commandId, command.threadId);

    // It goes on in the folder it works in now, never in the folder all chats share. A helper
    // can still work in the project folder after its thread went to a worktree.
    let pinnedFolder: string | null = null;
    const family = yield* familyOf(command.commandId, command.threadId);
    const usesProjectFolder = yield* Effect.forEach(family, (id) =>
      threads.getThreadRecords(id, []).pipe(
        Effect.map(
          (member) =>
            member.thread.projectId === thread.projectId && member.thread.worktreePath === null,
        ),
        Effect.catchIf(isThreadNotFound, () => Effect.succeed(false)),
        Effect.mapError(failed("This thread's helpers could not be read.")),
      ),
    );
    if (usesProjectFolder.includes(true)) {
      const folder = yield* runFolderOf(project);
      if (folder.cwd === null || folder.missingProjectFolder !== undefined) {
        return yield* refuse(
          `${project.title}'s folder is not available now, and this thread works in it. Bring the folder back, then move the thread.`,
        );
      }
      pinnedFolder = folder.cwd;
    }
    const { projectId: chats } = yield* folders.ensureScratchProject.pipe(
      Effect.mapError(failed("This machine does not offer chats without a project.")),
    );
    const environment = project.workspaceSettings?.environment;
    const adopted = yield* threads
      .dispatch({
        type: "thread.project.adopt",
        commandId: CommandId.make(`${command.commandId}:adopt`),
        threadId: command.threadId,
        fromProjectId: thread.projectId,
        projectId: chats,
        listing: "chats",
        leftProject: {
          projectId: thread.projectId,
          pinnedFolder,
          additionalFolders: environment?.additionalFolders ?? [],
          repositoryIds: environment?.repositories.map((repository) => repository.id) ?? [],
        },
        ...(pinnedFolder === null ? {} : { pinFolder: pinnedFolder }),
        requireIdle: true,
      })
      .pipe(
        Effect.mapError((error) =>
          failed(refusalOf(error) ?? "This thread could not be moved to Chats.")(error),
        ),
      );
    return { sequence: adopted.sequence };
  });

  return ThreadMoveService.of({ move, moveToChats });
});

export const layer = Layer.effect(ThreadMoveService, make);
