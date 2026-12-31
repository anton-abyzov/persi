/**
 * Passes a reviewed request to the Persi assistant (AC-15). Only the text the person reviewed and
 * sent with a physical click arrives, exactly as reviewed: no screenshot, history, screen text or
 * added instruction. The saved message is the person's own words and nothing else. It is queued in the
 * assistant's conversation as the owner's message, never steering work in progress, through the
 * same lookup and answer reading as voice (`voice/live/percyLink.ts`). The ids come from the
 * session and the request id, so a retry never sends it twice, also after a restart.
 *
 * The answer is plain text for one spoken line; it is never parsed as a command.
 *
 * A plain question from the assistant comes back with its text, and the person's words for it are
 * reviewed and sent with a click the same way. Approvals, forms and cards only the person may
 * answer in the chat are never offered here.
 */
import {
  CommandId,
  isPersonOnlyQuestionCard,
  isSecretRequestCard,
  MessageId,
  type ModelSelection,
  type ProjectId,
  type RunId,
  type ThreadId,
  RuntimeRequestId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
} from "@specweave-studio/contracts";
import {
  LIVE_AGENT_MAX_HANDOFF_ANSWER,
  toSayText,
  type HandoffState,
  type LiveAgentHandoffStatus,
} from "@specweave-studio/shared/liveAgent/protocol";
import { speakableText } from "@specweave-studio/shared/speakableText";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { questionAnswerMessageId } from "../orchestration-v2/questionAnswerText.ts";
import {
  isTerminalRunStatus,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import { wakeModelPicker } from "../project/LaunchedWorkerWake.ts";
import * as ServerSettings from "../serverSettings.ts";
import { findPercy, percyMessageIdOf, type PercyTarget } from "../voice/live/percyLink.ts";

const IN_CHAT = " The rest is in the chat.";

/** The key both ids derive from. Session and request ids are `[A-Za-z0-9_-]`. */
export const handoffKey = (session: string, requestId: string) => `hands-${session}-${requestId}`;

/** The spoken answer: the speakable-text shortening, then one `say` line. */
export function handoffAnswer(text: string): string | null {
  const spoken = toSayText(speakableText(text, LIVE_AGENT_MAX_HANDOFF_ANSWER - IN_CHAT.length - 1));
  return spoken === "" ? null : spoken;
}

/** The one question of a card the person may answer in their own words, or null. */
export function plainQuestion(
  requestId: string,
  questions: readonly OrchestrationV2UserInputQuestion[],
): OrchestrationV2UserInputQuestion | null {
  const only = questions[0];
  return only !== undefined &&
    questions.length === 1 &&
    only.multiSelect !== true &&
    only.allowCustomAnswer !== false &&
    !isPersonOnlyQuestionCard(requestId) &&
    !isSecretRequestCard(requestId)
    ? only
    : null;
}

/** The question as one `say` line, its choices after it; null when it does not fit whole. */
export function askText(question: OrchestrationV2UserInputQuestion): string | null {
  const choices = question.options.map((option) => option.label.trim());
  const line = `The assistant asks: ${question.question.trim()}${
    choices.length > 0 ? ` Choices: ${choices.join("; ")}.` : ""
  }`;
  const said = toSayText(line);
  // A cut question could lose the choice that matters: the chat shows it whole.
  return said.length < LIVE_AGENT_MAX_HANDOFF_ANSWER && !said.endsWith("…") ? said : null;
}

/** The person's words as the card's answer: a choice they named, else exactly what they sent. */
export function askAnswer(question: OrchestrationV2UserInputQuestion, text: string): string {
  const plain = (value: string) =>
    value
      .trim()
      .replace(/[.!?]+$/u, "")
      .toLocaleLowerCase();
  const named = question.options.filter((option) => plain(option.label) === plain(text));
  return named.length === 1 ? (named[0]!.value ?? named[0]!.label) : text;
}

type Ask = NonNullable<LiveAgentHandoffStatus["ask"]>;

/** What the hand-off needs from the assistant's conversation. */
export interface AskPort {
  readonly find: Effect.Effect<PercyTarget | null>;
  /** Whether a message with this key is already in the conversation. */
  readonly exists: (target: PercyTarget, key: string) => Effect.Effect<boolean>;
  readonly send: (target: PercyTarget, key: string, text: string) => Effect.Effect<boolean>;
  /** null: no message with this key. */
  readonly observe: (
    target: PercyTarget,
    key: string,
  ) => Effect.Effect<{
    readonly state: HandoffState;
    readonly text: string | null;
    /** The open question, when the person may answer it from the bar. */
    readonly ask?: Ask;
  } | null>;
  /** Answers the open question `ask`; false when it is no longer open. */
  readonly reply: (
    target: PercyTarget,
    key: string,
    ask: string,
    text: string,
  ) => Effect.Effect<boolean>;
}

export type HandoffResult = LiveAgentHandoffStatus | "unavailable" | "not_found";

export class LiveAgentAsk extends Context.Service<
  LiveAgentAsk,
  {
    readonly send: (
      session: string,
      requestId: string,
      text: string,
    ) => Effect.Effect<HandoffResult>;
    readonly status: (session: string, requestId: string) => Effect.Effect<HandoffResult>;
    /** The person's reviewed words for the question this request is waiting on. */
    readonly answer: (
      session: string,
      requestId: string,
      ask: string,
      text: string,
    ) => Effect.Effect<HandoffResult>;
  }
>()("specweave-studio/liveAgent/LiveAgentAsk") {}

/** The hand-off over any port. Exported for its idempotency test. */
export const makeAsk = (port: AskPort) =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const sent = new Set<string>();

    const status = (session: string, requestId: string) =>
      Effect.gen(function* (): Effect.fn.Return<HandoffResult> {
        const key = handoffKey(session, requestId);
        const target = yield* port.find;
        if (target === null) return "unavailable";
        const seen = yield* port.observe(target, key);
        if (seen === null) return sent.has(key) ? { state: "queued" } : "not_found";
        if (seen.state === "needs-you" && seen.ask) return { state: "needs-you", ask: seen.ask };
        if (seen.state !== "done") return { state: seen.state };
        const answer = seen.text === null ? null : handoffAnswer(seen.text);
        return answer === null ? { state: "done" } : { state: "done", answer };
      });

    const send = (session: string, requestId: string, text: string) =>
      lock.withPermits(1)(
        Effect.gen(function* (): Effect.fn.Return<HandoffResult> {
          const key = handoffKey(session, requestId);
          const target = yield* port.find;
          if (target === null) return "unavailable";
          if (!sent.has(key) && !(yield* port.exists(target, key))) {
            // The answer is shortened for speech here (`handoffAnswer`), never by asking for it.
            if (!(yield* port.send(target, key, text))) return "unavailable";
          }
          sent.add(key);
          yield* Effect.logInfo("live-agent hand-off queued").pipe(
            Effect.annotateLogs({ stage: "handoff", characters: text.length }),
          );
          return { state: "queued" };
        }),
      );

    const answer = (session: string, requestId: string, ask: string, text: string) =>
      lock.withPermits(1)(
        Effect.gen(function* (): Effect.fn.Return<HandoffResult> {
          const key = handoffKey(session, requestId);
          const target = yield* port.find;
          if (target === null) return "unavailable";
          // Only the question this request waits on now, never one named by an old reply.
          const seen = yield* port.observe(target, key);
          if (seen?.ask?.id !== ask) return "not_found";
          if (!(yield* port.reply(target, key, ask, text))) return "not_found";
          yield* Effect.logInfo("live-agent question answered").pipe(
            Effect.annotateLogs({ stage: "handoff", characters: text.length }),
          );
          return { state: "queued" };
        }),
      );

    return LiveAgentAsk.of({ send, status, answer });
  });

/** The assistant's conversation behind the port. Exported for its test. */
export const makePort = (
  threads: ThreadManagementService["Service"],
  find: AskPort["find"],
  wakeModel: (
    projectId: ProjectId,
    threadId: ThreadId,
  ) => Effect.Effect<ModelSelection | undefined> = () => Effect.succeed(undefined),
): AskPort => {
  const messageOf = (target: PercyTarget, id: MessageId) =>
    threads.getProjectThreadRecords(target, ["messages"], { messageIds: [id] }).pipe(
      Effect.map((records) => records.messages[0]),
      Effect.orElseSucceed(() => undefined),
    );
  /** The run a request is in now: its own, or the one an answered question went on in. */
  const follow = (target: PercyTarget, key: string) =>
    Effect.gen(function* () {
      let message = yield* messageOf(target, percyMessageIdOf(key));
      if (message === undefined) return null;
      const seen = new Set<string>();
      for (;;) {
        const runId: RunId | null = message.runId;
        if (runId === null || seen.has(runId)) break;
        seen.add(runId);
        const records = yield* threads
          .getProjectThreadRecords(target, ["runs", "turnItems", "runtimeRequests"], {
            runIds: [runId],
            turnItemRunIds: [runId],
            turnItemTypes: ["approval_request", "user_input_request"],
          })
          .pipe(Effect.orElseSucceed(() => null));
        const run = records?.runs.find((candidate) => candidate.id === runId);
        if (records === null || run === undefined) return null;
        const pending = new Set(
          records.runtimeRequests.filter((r) => r.status === "pending").map((r) => r.id),
        );
        const cards = records.turnItems.filter(
          (item) =>
            (item.type === "approval_request" || item.type === "user_input_request") &&
            item.runId === runId,
        );
        const open = cards.filter((item) => "requestId" in item && pending.has(item.requestId));
        if (open.length > 0) return { run, open };
        let next: typeof message | undefined;
        for (const card of cards.toReversed()) {
          if (card.type !== "user_input_request") continue;
          next = yield* messageOf(target, MessageId.make(questionAnswerMessageId(card.requestId)));
          if (next !== undefined) break;
        }
        // Steered into the same run: that run has the answer.
        if (next === undefined || next.runId === runId) return { run, open };
        message = next;
      }
      return { run: null, open: [] };
    });
  const openQuestion = (at: { readonly open: readonly OrchestrationV2TurnItem[] }) => {
    const card = at.open[0];
    if (at.open.length !== 1 || card?.type !== "user_input_request") return null;
    const question = plainQuestion(card.requestId, card.questions);
    const text = question === null ? null : askText(question);
    return question === null || text === null
      ? null
      : { id: card.requestId as string, question, text };
  };
  const port: AskPort = {
    find,
    exists: (target, key) =>
      Effect.map(messageOf(target, percyMessageIdOf(key)), (found) => found !== undefined),
    send: (target, key, text) =>
      Effect.gen(function* () {
        const nextTurnModelSelection = yield* wakeModel(target.projectId, target.threadId);
        return yield* threads
          .sendToThread({
            projectId: target.projectId,
            threadId: target.threadId,
            commandId: CommandId.make(`hands:${key}`),
            messageId: percyMessageIdOf(key),
            text,
            attachments: [],
            ...(nextTurnModelSelection === undefined ? {} : { nextTurnModelSelection }),
            // Never interrupts or steers work in progress.
            mode: "queue",
            createdBy: "user",
            // The closest existing source to the desktop app: it runs the web client.
            creationSource: "web",
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      }),
    observe: (target, key) =>
      Effect.gen(function* () {
        const at = yield* follow(target, key);
        if (at === null) return null;
        if (at.open.length > 0) {
          const asked = openQuestion(at);
          return {
            state: "needs-you" as const,
            text: null,
            ...(asked ? { ask: { id: asked.id, text: asked.text } } : {}),
          };
        }
        if (at.run === null || !isTerminalRunStatus(at.run.status))
          return { state: "working" as const, text: null };
        if (at.run.status !== "completed") return { state: "failed" as const, text: null };
        const answers = yield* threads
          .getProjectThreadRecords(target, ["messages"], {
            messageRunIds: [at.run.id],
            messageRoles: ["assistant"],
          })
          .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
        const text = answers.messages.at(-1)?.text?.trim() ?? "";
        return { state: "done" as const, text: text === "" ? null : text };
      }),
    reply: (target, key, ask, text) =>
      Effect.gen(function* () {
        const at = yield* follow(target, key);
        const asked = at === null ? null : openQuestion(at);
        if (asked === null || asked.id !== ask) return false;
        return yield* threads
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`hands-answer:${ask}`),
            threadId: target.threadId,
            requestId: RuntimeRequestId.make(ask),
            answers: { [asked.question.id]: askAnswer(asked.question, text) },
            // The words the person reviewed and sent with a click in this machine's own app.
            answeredBy: { presence: "person", route: "own-app" },
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      }),
  };
  return port;
};

export const layer = Layer.effect(
  LiveAgentAsk,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const wakeModel = yield* wakeModelPicker;
    const provide = <A, E>(
      effect: Effect.Effect<A, E, ThreadManagementService | ProjectStore.ProjectStoreV2>,
    ): Effect.Effect<A, E> => {
      const withThreads = effect.pipe(
        Effect.provideService(ThreadManagementService, threads),
        Effect.provideService(ProjectStore.ProjectStoreV2, projects),
      );
      // The assistant's on/off switch is read from settings when the server has them.
      return Option.isSome(settings)
        ? withThreads.pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, settings.value),
          )
        : withThreads;
    };
    return yield* makeAsk(
      makePort(threads, provide(findPercy).pipe(Effect.orElseSucceed(() => null)), wakeModel),
    );
  }),
);
