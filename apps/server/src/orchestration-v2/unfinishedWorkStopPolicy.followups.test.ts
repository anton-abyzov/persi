import {
  MessageId,
  ThreadId,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decideUnfinishedWorkContinuation } from "./unfinishedWorkContinuation.ts";
import {
  detectUnfinishedWorkAdmission,
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  isStopOrPauseText,
} from "./unfinishedWorkStopPolicy.ts";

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

  it("continues after ordinary card answers, common initial assignment wording, and excludes tasks owned by a named worker (review round 26)", () => {
    const ordinaryCardAnswers = [
      "Postgres",
      "Postgres (Recommended)",
      "Yes, keep the current API",
      "Approve",
      "Database: Postgres / Layout: Option B",
    ];
    for (const answer of ordinaryCardAnswers) {
      const incDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "async-answer:req-1" },
        ],
        messages: [
          personMessage("msg-1", "Build increment 2143", {
            createdAt: "2027-01-02T00:00:00.000Z",
          }),
          personMessage("async-answer:req-1", answer, {
            createdAt: "2027-01-02T00:05:00.000Z",
          }),
        ],
        allTurnItems: [
          {
            type: "user_input_request",
            requestId: "req-1",
            questionAnswer: { answeredBy: { presence: "person" } },
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Decision applied.",
        defersToParent: false,
        increment: activeIncrement(),
      });
      expect(
        incDecision?.kind,
        `expected increment continuation after card answer: ${answer}`,
      ).toBe("increment");

      const admDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "async-answer:req-1" },
        ],
        messages: [
          personMessage("msg-1", "Build the database migration", {
            createdAt: "2027-01-02T00:00:00.000Z",
          }),
          personMessage("async-answer:req-1", answer, {
            createdAt: "2027-01-02T00:05:00.000Z",
          }),
        ],
        allTurnItems: [
          {
            type: "user_input_request",
            requestId: "req-1",
            questionAnswer: { answeredBy: { presence: "person" } },
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "The migration remains unfinished. All decisions resolved.",
        defersToParent: false,
      });
      expect(
        admDecision?.kind,
        `expected admission continuation after card answer: ${answer}`,
      ).toBe("admission");
    }

    // Multi-question card answer containing a stop/decline sub-answer stays blocked.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "async-answer:req-stop" },
        ],
        messages: [
          personMessage("msg-1", "Build increment 2143", {
            createdAt: "2027-01-02T00:00:00.000Z",
          }),
          personMessage("async-answer:req-stop", "Database: Postgres / Next step: Stop here", {
            createdAt: "2027-01-02T00:05:00.000Z",
          }),
        ],
        allTurnItems: [
          {
            type: "user_input_request",
            requestId: "req-stop",
            questionAnswer: { answeredBy: { presence: "person" } },
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Stopped here.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Common initial assignment wording continues on both person and coordinator briefs.
    for (const brief of [
      "Take increment 2143 end to end",
      "Own increment 2143 to completion.",
      "Execute increment 2143",
      "/sw-do 2143",
      "Push through 2143",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [coordinatorMessage("msg-1", brief)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "T-01 is done; T-02 is not finished yet.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
        increment: activeIncrement(),
      });
      expect(decision?.kind, `expected continuation for initial brief: ${brief}`).toBe("increment");
    }

    // Named-owner task assignments exclude those tasks from this thread's continuation.
    const threeTaskInc = {
      ...activeIncrement(),
      tasks: [
        { id: "T-01", status: "done", title: "First task" },
        { id: "T-02", status: "planned", title: "Second task" },
        { id: "T-03", status: "planned", title: "Third task" },
      ],
    } as unknown as ThreadIncrementProgress;
    for (const brief of [
      "Build increment 2143. T-03 belongs to Codex.",
      "Build increment 2143. Codex owns T-03.",
      "Build increment 2143. T-03 is Elena's.",
      "Build increment 2143. Bob takes T-03.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", brief)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: threeTaskInc,
      });
      expect(
        decision?.kind === "increment" ? decision.remainingTaskIds : undefined,
        `expected T-03 excluded for: ${brief}`,
      ).toEqual(["T-02"]);
    }

    // Past bug-fix summaries are not unfinished-work admissions.
    expect(
      detectUnfinishedWorkAdmission("I fixed the bug where the upload is not finished yet.")
        .matched,
    ).toBe(false);
  });

  it("avoids catastrophic backtracking on three-digit task lists, keeps multi-verb/questioned publication holds, and detects adjective-qualified admissions", () => {
    // 50 three-digit task IDs without an exclusion suffix must finish fast (no ReDoS).
    const fiftyIds = Array.from(
      { length: 50 },
      (_, idx) => `T-${String(idx + 1).padStart(3, "0")}`,
    ).join(", ");
    const longBrief = `Implement increment 2143: ${fiftyIds}. Merge when green.`;
    expect(extractExcludedIncrementTaskKeys(longBrief).size).toBe(0);
    expect(extractAssignedIncrementTaskKeys(longBrief).size).toBe(0);
    const excluded50 = extractExcludedIncrementTaskKeys(`Skip ${fiftyIds}.`);
    expect(excluded50.size).toBe(50);
    expect(excluded50.has("task:1")).toBe(true);
    expect(excluded50.has("task:50")).toBe(true);
    const fiftyPlural = Array.from({ length: 50 }, (_, idx) =>
      String(idx + 1).padStart(3, "0"),
    ).join(", ");
    expect(
      extractExcludedIncrementTaskKeys(
        `Implement increment 2143: tasks ${fiftyPlural}. Merge when green.`,
      ).size,
    ).toBe(0);

    // Multi-verb negated publication holds keep remaining actions held when only one verb is lifted.
    const partialLift = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Finish the film. Do not merge, publish, or deploy anything."),
        personMessage("msg-2", "Merge it and continue"),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(partialLift?.kind).toBe("admission");
    expect(partialLift?.preservesPublicationHold).toBe(true);

    // Lifting all held actions clears the publication hold.
    const fullLift = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Finish the film. Do not merge, publish, or deploy anything."),
        personMessage("msg-2", "Merge, publish, and deploy it now."),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(fullLift?.kind).toBe("admission");
    expect(fullLift?.preservesPublicationHold).toBe(false);

    // Questions and negated readiness statements never lift an active publication hold.
    for (const nonLift of ["Ready to publish?", "Not ready to publish."]) {
      const stillHeld = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
        ],
        messages: [
          personMessage("msg-1", "Finish the film. Do not publish it."),
          personMessage("msg-2", nonLift),
          personMessage("msg-3", "Continue"),
        ],
        subagents: [],
        completedRunId: "run-3",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Chapter 3 remains unfinished.",
        defersToParent: false,
      });
      expect(stillHeld?.kind, nonLift).toBe("admission");
      expect(stillHeld?.preservesPublicationHold, nonLift).toBe(true);
    }

    // Repeating a multi-verb ban never lifts the existing publication hold.
    const repeatedBan = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
      ],
      messages: [
        personMessage("msg-1", "Do not publish it."),
        personMessage("msg-2", "Do not merge, publish, or deploy anything."),
        personMessage("msg-3", "Merge it and continue"),
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(repeatedBan?.kind).toBe("admission");
    expect(repeatedBan?.preservesPublicationHold).toBe(true);

    // "Do not push or deploy" tracks both actions independently.
    const pushStillHeld = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Finish the film. Do not push or deploy anything."),
        personMessage("msg-2", "Deploy it and continue"),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(pushStillHeld?.kind).toBe("admission");
    expect(pushStillHeld?.preservesPublicationHold).toBe(true);

    // Plain first-person and third-person admissions with intervening adjectives trigger continuation.
    for (const reply of [
      "I have not finished the remaining chapters.",
      "We haven't completed the final two tasks.",
      "The remaining chapters are not finished.",
    ]) {
      expect(detectUnfinishedWorkAdmission(reply).matched, reply).toBe(true);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Finish the film.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: reply,
        defersToParent: false,
      });
      expect(decision?.kind, reply).toBe("admission");
    }
  });

  it("blocks bound increment when another increment is named, excludes or/nor task lists, scopes premature-stop subjects, strips report-back finish lines, and pauses on take a break", () => {
    const threeTaskInc = {
      ...activeIncrement(),
      tasks: [
        { id: "T-01", status: "done", title: "First task" },
        { id: "T-02", status: "planned", title: "Second task" },
        { id: "T-03", status: "planned", title: "Third task" },
      ],
    } as unknown as ThreadIncrementProgress;

    // Naming a different increment (2150) after a text Stop, Stop button, or redirect never restarts bound 2143.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143"),
          personMessage("msg-2", "Stop"),
          personMessage("msg-3", "Implement increment 2150"),
        ],
        subagents: [],
        completedRunId: "run-3",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Completed increment 2150.",
        defersToParent: false,
        increment: threeTaskInc,
      }),
    ).toBeNull();

    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "cancelled", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143"),
          personMessage("msg-2", "Implement increment 2150"),
        ],
        allTurnItems: [
          {
            type: "run_interrupt_request",
            runId: "run-1",
            message: "Stopped by user",
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Completed increment 2150.",
        defersToParent: false,
        increment: threeTaskInc,
      }),
    ).toBeNull();

    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Work on increment 2150 instead")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Completed increment 2150.",
        defersToParent: false,
        increment: threeTaskInc,
      }),
    ).toBeNull();

    // Returning explicitly to the bound increment 2143 resumes it.
    const returnedToBound = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Work on increment 2150 instead"),
        personMessage("msg-2", "Now finish increment 2143"),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
      increment: threeTaskInc,
    });
    expect(returnedToBound?.kind).toBe("increment");

    // "or" / "nor" task exclusion lists exclude every named task ID.
    for (const followup of [
      "Please don't do T-02 or T-03",
      "Do not touch T-02 or T-03",
      "Skip T-02 or T-03 for now",
      "Do everything except T-02 or T-03",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Implement increment 2143"),
            personMessage("msg-2", followup),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "Finished T-01.",
          defersToParent: false,
          increment: threeTaskInc,
        }),
        followup,
      ).toBeNull();
    }
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMessage("msg-1", "Implement increment 2143 but do not start T-02 or T-03"),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: threeTaskInc,
      }),
    ).toBeNull();
    expect([...extractExcludedIncrementTaskKeys("Skip tasks 2 or 3")]).toEqual([
      "task:2",
      "task:3",
    ]);

    // Third-party "stopped early" mentions and past bug fixes never trigger explicit premature stop.
    for (const [prompt, reply] of [
      [
        "Why did the nightly job fail?",
        "The nightly job stopped early because the disk was full. The cleanup step has run since.",
      ],
      [
        "Review PR 12 and report the findings",
        "One finding: the importer stopped early on empty rows.",
      ],
      ["Fix the importer", "Fixed the importer. It stopped early on empty rows before."],
    ] as const) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: reply,
          defersToParent: false,
        }),
        reply,
      ).toBeNull();
    }
    expect(detectUnfinishedWorkAdmission("I fixed the bug where I stopped early.").matched).toBe(
      false,
    );

    // Ordinary "report back to me when done" briefs stay active (not Stops), while per-task gates stay Stops.
    const coordBrief =
      "Implement all tasks, run focused tests, open a PR and report back to me when done.";
    const filmBrief = "Finish the six chapters and report back to me when done.";
    expect(isStopOrPauseText(coordBrief)).toBe(false);
    expect(isStopOrPauseText(filmBrief)).toBe(false);
    expect(
      isStopOrPauseText("Implement all tasks and report back to me after each task when done."),
    ).toBe(true);
    const coordIncDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [coordinatorMessage("msg-1", coordBrief)],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
    });
    expect(coordIncDecision?.kind).toBe("increment");
    const filmDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", filmBrief)],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "The migration remains unfinished.",
      defersToParent: false,
    });
    expect(filmDecision?.kind).toBe("admission");

    // "Take a break" pauses instead of restarting the increment.
    expect(isStopOrPauseText("Take a break")).toBe(true);
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143"),
          personMessage("msg-2", "Take a break"),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: "Paused.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();
  });

  it("honors word-based scope limits, ignores product-behavior notes, and allows command dev servers", () => {
    const threeTaskInc = {
      ...activeIncrement(),
      tasks: [
        { id: "T-01", status: "done" as const, title: "First task" },
        { id: "T-02", status: "planned" as const, title: "Second task" },
        { id: "T-03", status: "planned" as const, title: "Third task" },
      ],
    } as unknown as ThreadIncrementProgress;

    // Finding 1a: word-based scope limits as the only brief fail closed (never restart T-02/T-03).
    for (const brief of [
      "Build only the backend of increment 2143.",
      "For increment 2143, build only the backend.",
      "Implement increment 2143, but only the backend.",
      "Implement the server part of increment 2143. The web part is being done elsewhere.",
      "Implement the first task of increment 2143.",
      "Fix the failing test in increment 2143, nothing beyond that.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", brief)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "T-01 is done.",
          defersToParent: false,
          increment: threeTaskInc,
        }),
        brief,
      ).toBeNull();
    }

    // Finding 1b: word-based scope limits and deferrals as later messages after a whole-increment brief.
    for (const followup of [
      "Fix the typo in the README. Nothing beyond that.",
      "Ship T-01 as is, we will do the rest in a new increment.",
      "Rename the button. We will finish the increment another day.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Implement increment 2143."),
            personMessage("msg-2", followup),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "T-01 is done.",
          defersToParent: false,
          increment: threeTaskInc,
        }),
        followup,
      ).toBeNull();
    }

    // Positive controls for task-scoped bounds and later explicit resume:
    const openFirstTaskInc = {
      ...threeTaskInc,
      tasks: [
        { id: "T-01", status: "planned" as const, title: "First task" },
        { id: "T-02", status: "planned" as const, title: "Second task" },
        { id: "T-03", status: "planned" as const, title: "Third task" },
      ],
    } as unknown as ThreadIncrementProgress;
    const firstTaskOpenDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement the first task of increment 2143.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "Started T-01.",
      defersToParent: false,
      increment: openFirstTaskInc,
    });
    expect(firstTaskOpenDecision?.kind).toBe("increment");
    if (firstTaskOpenDecision?.kind === "increment") {
      expect(firstTaskOpenDecision.remainingTaskIds).toEqual(["T-01"]);
    }

    const upToT2Decision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement up to T-02, nothing beyond T-02.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      increment: threeTaskInc,
    });
    expect(upToT2Decision?.kind).toBe("increment");
    if (upToT2Decision?.kind === "increment") {
      expect(upToT2Decision.remainingTaskIds).toEqual(["T-02"]);
    }

    const widenAfterBackendOnly = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Build only the backend of increment 2143."),
        personMessage("msg-2", "Now finish the rest of increment 2143."),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      increment: threeTaskInc,
    });
    expect(widenAfterBackendOnly?.kind).toBe("increment");
    if (widenAfterBackendOnly?.kind === "increment") {
      expect(widenAfterBackendOnly.remainingTaskIds).toEqual(["T-02", "T-03"]);
    }

    // Finding 2: ordinary completion notes describing product behavior or dev tips continue open tasks.
    for (const reply of [
      "T-01 is done. Added handling for rate limited requests.",
      "T-01 is done. The worker now retries when blocked on a lock.",
      "T-01 is done. You have to restart the dev server to see it.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Implement increment 2143.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: workProgressItems,
        completedAssistantText: reply,
        defersToParent: false,
        increment: threeTaskInc,
      });
      expect(decision?.kind, reply).toBe("increment");
      if (decision?.kind === "increment") {
        expect(decision.remainingTaskIds).toEqual(["T-02", "T-03"]);
      }
    }

    // Real external blockers and user-gate requirements still stop continuation.
    for (const blockerReply of [
      "T-01 is done. Blocked on missing API credentials for T-02.",
      "T-01 is done. I updated the config and am now blocked on credentials.",
      "T-01 is done. Added handling for rate limited requests, but T-02 is blocked on API access.",
      "T-01 is done. You need to approve the deployment.",
      "T-01 is done. You need to restart the VPN before I can continue.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Implement increment 2143.")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: blockerReply,
          defersToParent: false,
          increment: threeTaskInc,
        }),
        blockerReply,
      ).toBeNull();
    }

    // Finding 3: a running dev server ("command") does not disable continuation, while waking tasks do.
    const devServerDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: { ...baseShell, pendingBackgroundTasks: [{ kind: "command" }] },
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement increment 2143.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: workProgressItems,
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      increment: threeTaskInc,
    });
    expect(devServerDecision?.kind).toBe("increment");
    for (const wakingKind of ["subagent", "monitor", "workflow", "background_task"] as const) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: { ...baseShell, pendingBackgroundTasks: [{ kind: wakingKind }] },
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Implement increment 2143.")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: workProgressItems,
          completedAssistantText: "T-01 is done.",
          defersToParent: false,
          increment: threeTaskInc,
        }),
        wakingKind,
      ).toBeNull();
    }
  });
});
