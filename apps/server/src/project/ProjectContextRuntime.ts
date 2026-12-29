import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectId } from "@specweave-studio/contracts";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2SessionRuntime,
  type ProviderAdapterV2TurnInput,
} from "../orchestration-v2/ProviderAdapter.ts";
import type { ProjectContextDelivery } from "./ProjectContextDelivery.ts";
import { missingFolderNote, missingFolderWorktreeNote } from "./projectEnvironmentContext.ts";
import { inspectProjectFolder } from "./ProjectRunFolder.ts";

/**
 * Drivers that confirm each delivered prompt, so the next turn sends only
 * changed sections. Others get the full snapshot every turn and therefore
 * receive project knowledge as a catalog to search.
 */
const RECEIPT_DRIVERS = new Set(["claudeAgent", "codex"]);

type ReadProject = (
  projectId: ProjectId,
) => Effect.Effect<Option.Option<{ readonly workspaceRoot: string | null }>, unknown>;

const joined = (...parts: ReadonlyArray<string>) =>
  parts.filter((part) => part !== "").join("\n\n");

/**
 * What this turn is told while the project's folder is missing, else "". A turn in the
 * app folder takes the fact its folder was chosen by; a worktree thread's folder does
 * not depend on it, so the project folder is checked here, on every turn.
 */
const missingFolderText = (input: ProviderAdapterV2TurnInput, readProject?: ReadProject) =>
  Effect.gen(function* () {
    const missing = input.runtimePolicy.missingProjectFolder;
    if (missing !== undefined) {
      const { linkTarget, firstMissing, volume, ...fact } = missing;
      return missingFolderNote({
        ...fact,
        ...(linkTarget === undefined ? {} : { linkTarget }),
        ...(firstMissing === undefined ? {} : { firstMissing }),
        ...(volume === undefined ? {} : { volume }),
      });
    }
    const { projectId, worktreePath } = input.appThread;
    if (worktreePath === null || readProject === undefined) return "";
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off - the reader's error type is its store's; caught below.
    const project = yield* readProject(projectId);
    if (Option.isNone(project) || project.value.workspaceRoot === null) return "";
    const root = project.value.workspaceRoot;
    const state = yield* Effect.promise(() => inspectProjectFolder(root));
    return state.kind === "absent" ? missingFolderWorktreeNote(state, worktreePath) : "";
  }).pipe(
    // A hint never stops a turn.
    Effect.catchCause(() => Effect.succeed("")),
  );

/** Last boundary before native dispatch, after historical handoffs are composed. */
export function withProjectContext(
  session: ProviderAdapterV2SessionRuntime,
  delivery: ProjectContextDelivery["Service"],
  /** Finds the project folder of a thread in its own worktree. */
  readProject?: ReadProject,
): ProviderAdapterV2SessionRuntime {
  const start = (input: ProviderAdapterV2TurnInput, compact = false) =>
    Effect.gen(function* () {
      const projectId = input.appThread.projectId;
      const identity = {
        projectId,
        threadId: input.threadId,
        runId: input.runId,
        driver: session.driver,
        providerInstanceId: input.modelSelection.instanceId,
        providerThreadId: input.providerThread.id,
        nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
      };
      // Outside the receipt and the snapshot: said on every turn, and gone on the first
      // turn after the folder returns.
      const missingFolder = yield* missingFolderText(input, readProject);
      const restoring = delivery.restore(identity).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Project context restoration unavailable", {
            threadId: input.threadId,
          }).pipe(Effect.as("")),
        ),
        Effect.map((text) => joined(text, missingFolder)),
      );
      // Native continuation consumes already queued work. Never use it to acknowledge a prompt.
      const nativeOnly = compact || input.restartContinuationOfRunId !== undefined;
      const nativeCommand = /^\/goal(?:\s|$)/.test(input.message.text.trim());
      const prepared = nativeOnly
        ? null
        : yield* delivery.prepare({
            ...identity,
            inlineKnowledge: RECEIPT_DRIVERS.has(session.driver) && !nativeCommand,
          });
      // The personal assistant's owner check (1771), on the stored words a person
      // typed, never this composed text. Outside the receipt, so a same-run retry
      // computes it again.
      const note =
        nativeOnly || nativeCommand || delivery.ownerNote === undefined
          ? ""
          : yield* delivery
              .ownerNote({
                projectId,
                threadId: input.threadId,
                runId: input.runId,
                messageId: input.message.messageId,
              })
              .pipe(
                // A hint never stops a turn.
                Effect.catchCause(() => Effect.succeed("")),
              );
      const lead = joined(prepared?.text ?? "", missingFolder, note);
      // Codex continues a cut-off turn with no input text, so the note goes beside it.
      // A typed slash command must stay the first thing in the message to run as one.
      const slashCommand =
        !nativeCommand &&
        /^\/[a-z]/iu.test(input.message.text.trim()) &&
        (prepared?.text ?? "") === "" &&
        note === "";
      const besideInput =
        missingFolder !== "" &&
        !compact &&
        ((nativeOnly && session.driver === "codex") || slashCommand);
      const contextInput: ProviderAdapterV2TurnInput = {
        ...input,
        projectContext: {
          restore: restoring,
          ...(nativeCommand && prepared
            ? { nativeCommandText: joined(prepared.text, missingFolder) }
            : besideInput
              ? { nativeCommandText: missingFolder }
              : {}),
          accepted:
            prepared?.accepted.pipe(
              Effect.catchCause(() =>
                Effect.logWarning(
                  "Project context acceptance receipt unavailable; restore on next real prompt",
                  { threadId: input.threadId, runId: input.runId },
                ),
              ),
            ) ?? Effect.void,
        },
        message:
          lead !== "" && !nativeCommand && !compact && !besideInput
            ? { ...input.message, text: `${lead}\n\nCurrent user message:\n${input.message.text}` }
            : input.message,
      };
      return yield* compact && session.compactThread
        ? session.compactThread(contextInput)
        : session.startTurn(contextInput);
    }).pipe(
      Effect.mapError((cause) =>
        Schema.is(ProviderAdapterTurnStartError)(cause)
          ? cause
          : new ProviderAdapterTurnStartError({
              driver: session.driver,
              threadId: input.threadId,
              providerThreadId: input.providerThread.id,
              runId: input.runId,
              cause,
            }),
      ),
    );
  return {
    ...session,
    startTurn: (input) => start(input),
    ...(session.compactThread
      ? { compactThread: (input: ProviderAdapterV2TurnInput) => start(input, true) }
      : {}),
  };
}
