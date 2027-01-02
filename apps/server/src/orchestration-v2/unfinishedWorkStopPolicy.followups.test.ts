import {
  MessageId,
  ThreadId,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decideUnfinishedWorkContinuation } from "./unfinishedWorkContinuation.ts";
import { isStopOrPauseText } from "./unfinishedWorkStopPolicy.ts";

const baseThread = {
  id: "thread:delegated-task:followups",
  archivedAt: null,
  deletedAt: null,
  settledAt: null,
  settledOverride: null,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  pullRequests: [] as ThreadPullRequestLink[],
};

const baseShell = {
  lineage: {
    parentThreadId: "project-coordinator:p1",
    relationshipToParent: "subagent" as const,
  },
  creationSource: "mcp" as const,
  pendingRuntimeRequest: null,
  hasActionableProposedPlan: false,
  reportedBlocker: null,
  reportedWait: null,
  pendingBackgroundTasks: [],
  heldQueuedCount: 0,
  lastErrorClass: null,
};

const personMessage = (
  id: string,
  text: string,
  extra: { readonly createdAt?: string; readonly runId?: string } = {},
) => ({
  id: MessageId.make(id),
  createdBy: "user" as const,
  creationSource: "web" as const,
  text,
  ...extra,
});

const coordinatorMessage = (
  id: string,
  text: string,
  extra: { readonly createdAt?: string } = {},
) => ({
  id: MessageId.make(id),
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId: ThreadId.make("project-coordinator:p1"),
  text,
  ...extra,
});

const activeIncrement = (): ThreadIncrementProgress =>
  ({
    incrementId: "2143-foo-bar",
    binding: "manual",
    status: "active",
    readable: true,
    criteria: [{ id: "AC-01" }],
    tasks: [
      { id: "T-01", status: "planned", title: "First task" },
      { id: "T-02", status: "planned", title: "Second task" },
    ],
  }) as unknown as ThreadIncrementProgress;

const workProgressItems = [{ type: "command_execution" as const }];

describe("unfinishedWorkContinuation review round 25 follow-ups", () => {
  it("honors clause-final wait/hold and just/only limits after an increment assignment", () => {
    const limitedFollowups = [
      "Rename the file, then wait",
      "Fix the lint error and wait",
      "Fix the lint error, then hold",
      "Just fix the lint error",
      "Fix only the lint error, leave everything else",
      "Finish T-01, then wait",
    ];
    for (const followup of limitedFollowups) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Implement increment 2143", {
              createdAt: "2027-01-02T00:00:00.000Z",
            }),
            personMessage("msg-2", followup, {
              createdAt: "2027-01-02T00:05:00.000Z",
            }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "Done.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected stop/limit honored for: ${followup}`,
      ).toBeNull();
    }

    expect(isStopOrPauseText("Rename the file, then wait")).toBe(true);
    expect(isStopOrPauseText("Fix the lint error and wait")).toBe(true);
    expect(isStopOrPauseText("Fix the lint error, then hold")).toBe(true);
    expect(isStopOrPauseText("Finish T-01, then wait")).toBe(true);

    // An explicit increment directive after a narrow "Just fix..." follow-up resumes increment continuation.
    const resumed = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
      ],
      messages: [
        personMessage("msg-1", "Implement increment 2143", {
          createdAt: "2027-01-02T00:00:00.000Z",
        }),
        personMessage("msg-2", "Just fix the lint error", {
          createdAt: "2027-01-02T00:05:00.000Z",
        }),
        personMessage("msg-3", "Now finish increment 2143", {
          createdAt: "2027-01-02T00:10:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      increment: activeIncrement(),
    });
    expect(resumed?.kind).toBe("increment");
  });

  it("blocks first-message investigate/read-only prompts on both increment and admission paths", () => {
    const readOnlyFirstPrompts = [
      "Investigate why the tests are slow",
      "Diagnose the memory leak in the worker",
      "Research caching options for this endpoint",
      "Find out which commit broke CI",
      "Compare Redis and SQLite for this queue",
      "Analyze the trace output",
      "List the open tasks",
      "Show the current status of the build",
      "Estimate how long T-02 will take",
      "Why are the tests slow",
    ];
    for (const prompt of readOnlyFirstPrompts) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "The slowdown comes from repeated fixture initialization.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected increment blocked for first-message read-only prompt: ${prompt}`,
      ).toBeNull();
    }

    // Admission path without a bound increment must also not tell the agent to run a migration it was only asked to investigate.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Investigate why the migration hangs")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText:
          "The cause is a lock on the jobs table. The migration is not finished yet.",
        defersToParent: false,
      }),
    ).toBeNull();
  });

  it("does not continue when the assistant reply waits on a user decision, user-only credential, early question, or unresolved blocker", () => {
    const blockedOrAskingReplies = [
      "T-01 is done. I need a decision from you on pricing before T-02.",
      "T-01 is done. Tell me which option you prefer.",
      "Once you confirm the price, I will do T-02.",
      "T-02 needs the Stripe key, which only you can create.",
      "Which do you want, A or B? A is faster. B is safer. I recommend A. It takes an hour.",
      "T-02 is blocked: no access to the repo.",
    ];
    for (const reply of blockedOrAskingReplies) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Implement increment 2143")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: reply,
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected no continuation for reply: ${reply}`,
      ).toBeNull();
    }

    // Negated blocker statements still continue.
    const unblocked = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement increment 2143")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done. T-02 is not blocked and has all prerequisites ready.",
      defersToParent: false,
      increment: activeIncrement(),
    });
    expect(unblocked?.kind).toBe("increment");
  });

  it("allows ordinary coordinator delivery briefs and treats before-you-merge as a merge hold rather than a Stop", () => {
    const deliveryBriefs = [
      "Implement increment 2143. Pass it to Claude for review when finished.",
      "Implement increment 2143. When done, hand it to the coordinator.",
      "Implement increment 2143. Get the cross-family review, then give it to the release train.",
    ];
    for (const brief of deliveryBriefs) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [coordinatorMessage("msg-1", brief)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Prepared the workspace.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
        increment: activeIncrement(),
      });
      expect(decision?.kind, `expected continuation for brief: ${brief}`).toBe("increment");
      expect(decision?.preservesPublicationHold).toBe(false);
    }

    const mergeHoldBrief = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        coordinatorMessage(
          "msg-1",
          "Implement increment 2143. Send me a summary before you merge.",
        ),
      ],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Prepared the workspace.",
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
    });
    expect(mergeHoldBrief?.kind).toBe("increment");
    expect(mergeHoldBrief?.preservesPublicationHold).toBe(true);
  });
});
