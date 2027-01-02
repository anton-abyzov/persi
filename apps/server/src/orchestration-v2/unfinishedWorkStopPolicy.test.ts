import {
  MessageId,
  ThreadId,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideUnfinishedWorkContinuation,
  detectUnfinishedWorkAdmission,
  isUserStopOrPauseRequest,
  resolveSiblingIncrementOwnership,
} from "./unfinishedWorkContinuation.ts";
import {
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  isStopOrPauseText,
  stripPublicationHoldClauses,
} from "./unfinishedWorkStopPolicy.ts";

const baseThread = {
  id: "thread:delegated-task:policy",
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

const personMessage = (id: string, text: string, extra: { readonly createdAt?: string } = {}) => ({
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

const threeTaskIncrement = (
  overrides: Partial<ThreadIncrementProgress> = {},
): ThreadIncrementProgress =>
  ({
    incrementId: "2143-prevent-premature-unblocked-stops",
    binding: "manual",
    status: "active",
    readable: true,
    criteria: [{ id: "AC-01" }],
    tasks: [
      { id: "T-01", title: "Task 1", status: "done" },
      { id: "T-02", title: "Task 2", status: "planned" },
      { id: "T-03", title: "Task 3", status: "planned" },
    ],
    ...overrides,
  }) as unknown as ThreadIncrementProgress;

describe("unfinishedWorkStopPolicy and Round 10 regressions", () => {
  it("scopes increment continuation to assigned task IDs and excludes tasks assigned to another worker", () => {
    expect([...extractAssignedIncrementTaskKeys("Implement T-01 of increment 2143.")]).toEqual([
      "task:1",
    ]);
    expect([
      ...extractAssignedIncrementTaskKeys(
        "Implement T-01 of increment 2143. Another worker takes T-02 and T-03.",
      ),
    ]).toEqual(["task:1"]);
    expect([
      ...extractAssignedIncrementTaskKeys("Implement T-01 and T-02, don't start T-03."),
    ]).toEqual(["task:1", "task:2"]);

    // Person assigned T-01 and T-01 is done -> do NOT continue into T-02/T-03.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Implement T-01 of increment 2143.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done and verified.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // Coordinator assigned T-01 and explicitly noted another worker takes T-02 and T-03 -> no continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          coordinatorMessage(
            "msg-1",
            "Implement T-01 of increment 2143. Another worker takes T-02 and T-03.",
          ),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done and verified.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // If T-01 is still planned, continuation targets ONLY T-01 (not T-02 or T-03).
    const stillAssignedT1 = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement T-01 of increment 2143.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Started T-01.",
      defersToParent: false,
      increment: threeTaskIncrement({
        tasks: [
          { id: "T-01", title: "Task 1", status: "planned" },
          { id: "T-02", title: "Task 2", status: "planned" },
          { id: "T-03", title: "Task 3", status: "planned" },
        ] as never,
      }),
    });
    expect(stillAssignedT1?.kind).toBe("increment");
    if (stillAssignedT1?.kind === "increment") {
      expect(stillAssignedT1.remainingTaskIds).toEqual(["T-01"]);
    }

    // Explicit widening message ("Now finish the rest of the increment") continues into T-02 and T-03.
    const widened = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Implement T-01 of increment 2143.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("msg-2", "Now finish the rest of the increment.", {
          createdAt: "2027-01-01T10:05:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Continuing with the increment.",
      defersToParent: false,
      increment: threeTaskIncrement(),
    });
    expect(widened?.kind).toBe("increment");
    if (widened?.kind === "increment") {
      expect(widened.remainingTaskIds).toEqual(["T-02", "T-03"]);
    }
  });

  it("recognizes common plain stop phrases and skips increment continuation on brief acknowledgments of non-directives", () => {
    for (const phrase of [
      "Enough.",
      "quit",
      "Drop it",
      "leave it there",
      "Stand down",
      "park this",
      "Kill this",
      "Not now",
      "Never mind",
      "Wrap it up for now",
      "Okay, drop it and summarize.",
      "Thanks, leave it there for now.",
    ]) {
      expect(isStopOrPauseText(phrase), phrase).toBe(true);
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
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", phrase, {
              createdAt: "2027-01-01T10:05:00.000Z",
            }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Okay.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        phrase,
      ).toBeNull();
    }

    // Technical targets stay non-stops.
    for (const nonStop of [
      "Drop the legacy column from users table.",
      "Kill the dev server on port 3000 and restart it.",
      "Enough context to fix the bug, go ahead.",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-non-stop", nonStop)), nonStop).toBe(false);
    }

    // Even an unrecognized non-directive message followed by a brief acknowledgment with zero tool progress skips increment continuation.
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
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "Cool, let's revisit after lunch.", {
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Okay.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();
  });

  it("carries a user-set publication hold across later follow-up messages until explicitly lifted", () => {
    const carried = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Finish the film, don't publish.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("msg-2", "Use the blue logo.", {
          createdAt: "2027-01-01T10:05:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(carried?.kind).toBe("admission");
    expect(carried?.preservesPublicationHold).toBe(true);
    expect(carried?.prompt).toContain("keep publication and external posting on hold");

    // Once the person explicitly lifts the publication hold, preservesPublicationHold clears.
    const lifted = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
      ],
      messages: [
        personMessage("msg-1", "Finish the film, don't publish.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("msg-2", "Use the blue logo.", {
          createdAt: "2027-01-01T10:05:00.000Z",
        }),
        personMessage("msg-3", "Go ahead and publish once it is ready.", {
          createdAt: "2027-01-01T10:10:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(lifted?.kind).toBe("admission");
    expect(lifted?.preservesPublicationHold).toBe(false);
  });

  it("handles autonomous no-ask directives, clause-scoped resumes, imperative publish lifts, completed-task mentions, and idle manual siblings (review round 11)", () => {
    // Negated ask/wait directives are NOT Stops or publication holds.
    for (const autonomous of [
      "Implement increment 2143. Do not ask me before merging.",
      "Implement increment 2143 end to end. No need to ask me before merging.",
      "Do not wait for my approval, finish everything.",
    ]) {
      expect(isStopOrPauseText(autonomous), autonomous).toBe(false);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", autonomous)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(decision?.kind, autonomous).toBe("increment");
      expect(decision?.preservesPublicationHold, autonomous).toBe(false);
    }

    // Clear resume directives with unrelated technical constraints or deadlines lift an earlier Stop.
    for (const resume of [
      "Keep going, don't stop",
      "Continue. Do not touch the billing module.",
      "Finish everything by tomorrow",
    ]) {
      const resumed = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Stop.", { createdAt: "2027-01-01T10:00:00.000Z" }),
          personMessage("msg-2", resume, { createdAt: "2027-01-01T10:05:00.000Z" }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Continuing work.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(resumed?.kind, resume).toBe("increment");
    }

    // Clause-initial imperative publish instructions lift an earlier publication hold.
    for (const lift of ["Publish it now.", "Ok, publish it", "Approved. Publish it."]) {
      const lifted = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Finish the film, don't publish.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", lift, { createdAt: "2027-01-01T10:05:00.000Z" }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "command_execution" }],
        completedAssistantText: "Chapter 3 remains unfinished.",
        defersToParent: false,
      });
      expect(lifted?.kind, lift).toBe("admission");
      expect(lifted?.preservesPublicationHold, lift).toBe(false);
    }

    // Mentioning a completed task in a whole-increment instruction does not narrow scope to that done task.
    expect([...extractAssignedIncrementTaskKeys("Finish increment 2143. T-01 is done.")]).toEqual(
      [],
    );
    const wholeIncrement = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Finish increment 2143. T-01 is done.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Checked status.",
      defersToParent: false,
      increment: threeTaskIncrement(),
    });
    expect(wholeIncrement?.kind).toBe("increment");
    if (wholeIncrement?.kind === "increment") {
      expect(wholeIncrement.remainingTaskIds).toEqual(["T-02", "T-03"]);
    }

    // Idle manually linked sibling does not deadlock another worker; an active one still yields.
    const idleManual = resolveSiblingIncrementOwnership({
      selfThreadId: "worker-a",
      incrementId: "2143-prevent-premature-unblocked-stops",
      activeSiblingIds: new Set(),
      siblingEntries: [
        {
          threadId: ThreadId.make("worker-b"),
          incrementId: "2143-prevent-premature-unblocked-stops",
          binding: "manual",
          boundTaskId: null,
        },
      ],
    });
    expect(idleManual.siblingOwnsIncrement).toBe(false);
    const activeManual = resolveSiblingIncrementOwnership({
      selfThreadId: "worker-a",
      incrementId: "2143-prevent-premature-unblocked-stops",
      activeSiblingIds: new Set(["worker-b"]),
      siblingEntries: [
        {
          threadId: ThreadId.make("worker-b"),
          incrementId: "2143-prevent-premature-unblocked-stops",
          binding: "manual",
          boundTaskId: null,
        },
      ],
    });
    expect(activeManual.siblingOwnsIncrement).toBe(true);

    // Additional admission phrasings ("The work is incomplete.", "I have not finished the tests.").
    expect(detectUnfinishedWorkAdmission("The work is incomplete.").matched).toBe(true);
    expect(detectUnfinishedWorkAdmission("I have not finished the tests.").matched).toBe(true);
    expect(detectUnfinishedWorkAdmission("Your billing setup is incomplete.").matched).toBe(false);
  });

  it("handles bare hold/filler stops, task exclusions/takeovers, non-stop briefs, no-deploy holds, and multiline admissions (review round 12)", () => {
    // Plain typed stops ("Hold.", "pls stop", "Ah, stop") stop work regardless of reply wording.
    for (const [stopPrompt, reply] of [
      ["Hold.", "Holding."],
      ["pls stop", "Stopped. T-02 and T-03 are not started."],
      ["Ah, stop", "Stopped. T-02 and T-03 are not started."],
    ] as const) {
      expect(isStopOrPauseText(stopPrompt), stopPrompt).toBe(true);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", stopPrompt, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: reply,
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected stop to suppress continuation: ${stopPrompt}`,
      ).toBeNull();
    }

    // Any non-directive message whose run made zero tool progress skips increment continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "One sec", { createdAt: "2027-01-01T10:05:00.000Z" }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Waiting. T-02 and T-03 are not started.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // Excluded tasks are subtracted from remaining tasks rather than becoming the sole assigned task.
    for (const prompt of [
      "Implement increment 2143 except T-03.",
      "Implement increment 2143, but T-03 is mine.",
    ]) {
      expect([...extractAssignedIncrementTaskKeys(prompt)], prompt).toEqual([]);
      expect([...extractExcludedIncrementTaskKeys(prompt)], prompt).toEqual(["task:3"]);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", prompt)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(decision?.kind, prompt).toBe("increment");
      if (decision?.kind === "increment") {
        expect(decision.remainingTaskIds, prompt).toEqual(["T-02"]);
      }
    }

    // Incidental reference mentions ("Use the schema from T-03") do not add T-03 to assigned scope.
    expect([
      ...extractAssignedIncrementTaskKeys(
        "Implement T-01 of increment 2143. Use the schema from T-03.",
      ),
    ]).toEqual(["task:1"]);
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMessage("msg-1", "Implement T-01 of increment 2143. Use the schema from T-03."),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done and verified.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // Later person takeovers and task exclusions subtract those tasks from remaining work.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "I will do T-02 and T-03 myself", {
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Leaving T-02 and T-03 to you.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    for (const excludeMsg of ["Please leave T-03 to me", "Skip T-03"]) {
      const excluded = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", excludeMsg, { createdAt: "2027-01-01T10:05:00.000Z" }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Working on remaining work.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(excluded?.kind, excludeMsg).toBe("increment");
      if (excluded?.kind === "increment") {
        expect(excluded.remainingTaskIds, excludeMsg).toEqual(["T-02"]);
      }
    }

    // Ordinary briefs with hidden paths, finish-line "then stop", hygiene read notes, or "hold it to" are NOT Stops.
    for (const brief of [
      "Implement increment 2143. Do not edit .repos/. Run focused tests.",
      "Implement increment 2143, open a PR, merge it, then stop.",
      "Implement increment 2143. Only read files you need.",
      "Implement increment 2143. Hold it to the same standard as 2142.",
    ]) {
      expect(isStopOrPauseText(brief), brief).toBe(false);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", brief)],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(decision?.kind, brief).toBe("increment");
      if (decision?.kind === "increment") {
        expect(decision.remainingTaskIds, brief).toEqual(["T-02", "T-03"]);
      }
    }

    // "no deploy" sets preservesPublicationHold without stopping unblocked work.
    const noDeploy = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement increment 2143, no deploy.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
      increment: threeTaskIncrement(),
    });
    expect(noDeploy?.kind).toBe("increment");
    expect(noDeploy?.preservesPublicationHold).toBe(true);

    // A negator in one bullet line does not hide an admission in the next bullet line.
    expect(
      detectUnfinishedWorkAdmission("- No work remains on T-01\n- T-02 remains unfinished.")
        .matched,
    ).toBe(true);
  });

  it("fails closed on unrecognized post-assignment stops, skips increment on plan/spec/only directives, and handles 404/reported-source nits (review round 13)", () => {
    // Explicit stops and unrecognized post-assignment stops both suppress increment continuation
    // (both as a mid-run steer and as a turn that executed a command).
    for (const stopMsg of [
      "Abandon this",
      "Do not work on this any more",
      "Please do not go further",
      "Shelve this for now",
      "No longer needed",
      "I changed my mind, we don't need this",
      "Не надо",
      "Отмена",
      "Let's pivot away from this entirely",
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
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", stopMsg, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Understood, stopped.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected stop/fail-closed to suppress continuation: ${stopMsg}`,
      ).toBeNull();
    }

    // Plan/spec requests and trailing-only edits skip the increment branch (while admissions still continue).
    for (const [prompt, reply] of [
      ["Write the spec for increment 2143", "The spec is written."],
      ["Plan increment 2143", "The plan is ready."],
    ] as const) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: reply,
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected plan/spec directive to skip increment branch: ${prompt}`,
      ).toBeNull();
    }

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
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "Update the changelog only", {
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Updated the changelog.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // An admission on a plan/spec directive still continues via admission.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Write the spec for increment 2143")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "The spec remains unfinished.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      })?.kind,
    ).toBe("admission");

    // Bare 404 in a past-fix sentence does not suppress a real admission; reported docs statement is not an admission.
    expect(
      detectUnfinishedWorkAdmission(
        "I fixed 404 handling. The rest of the work remains unfinished.",
      ).matched,
    ).toBe(true);
    expect(detectUnfinishedWorkAdmission("The docs say the API is incomplete.").matched).toBe(
      false,
    );
  });

  it("handles wait-type reportedBlocker, keep/use/note-that pauses and handoffs, relative-clause descriptions, and not-complete admissions (review round 14)", () => {
    // Non-decision wait-type reportedBlocker uses reportWaitReason cleanly and suppresses continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: { ...baseShell, reportedBlocker: "Waiting for CI to finish." },
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Implement increment 2143.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Waiting for CI.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // Pause, hold, or ownership follow-ups starting with "Keep", "Use", or "Note that" suppress increment continuation.
    for (const pauseOrHandoff of [
      "Keep the work paused",
      "Keep this paused until Monday",
      "Please keep everything on hold",
      "Note that Bob takes this increment now",
      "Use the blue logo, and leave increment 2143 to Bob",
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
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", pauseOrHandoff, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Understood, the work is paused.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected pause/handoff to suppress continuation: ${pauseOrHandoff}`,
      ).toBeNull();
    }

    // "Keep T-03 for me" excludes T-03 from remaining tasks.
    expect([...extractExcludedIncrementTaskKeys("Keep T-03 for me")]).toEqual(["task:3"]);
    const keepForMe = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMessage("msg-1", "Implement increment 2143.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("msg-2", "Keep T-03 for me", { createdAt: "2027-01-01T10:05:00.000Z" }),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Leaving T-03 for you.",
      defersToParent: false,
      increment: threeTaskIncrement(),
    });
    expect(keepForMe?.kind).toBe("increment");
    if (keepForMe?.kind === "increment") {
      expect(keepForMe.remainingTaskIds).toEqual(["T-02"]);
    }

    // Finished reports describing "tasks that are incomplete" are NOT unfinished-work admissions.
    expect(
      detectUnfinishedWorkAdmission("Tasks that are incomplete now show a grey dot.").matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission("Users see a red dot for tasks that are incomplete.").matched,
    ).toBe(false);

    // "The work is not complete." IS detected as an unfinished-work admission.
    expect(detectUnfinishedWorkAdmission("The work is not complete.").matched).toBe(true);
  });

  it("blocks admissions on non-directive zero-progress turns, recognizes per-task review gates and external waits, and keeps ordinary steering active (review round 15)", () => {
    // 1. Unlisted or natural stop/defer/takeover follow-ups with zero work progress never trigger an admission continuation.
    for (const stopFollowup of [
      "Leave the film unfinished for now",
      "Let's revisit this next week",
      "I'd rather you didn't continue",
      "We're not doing this any more",
      "I will finish it",
      "Enough, thanks",
      "Let's circle back after the board meeting",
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
            personMessage("msg-1", "Implement the film export", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", stopFollowup, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Understood. The film remains unfinished.",
          defersToParent: false,
        }),
        `expected no admission continuation after: ${stopFollowup}`,
      ).toBeNull();
    }

    // 2. Per-task review/approval gates set by the person stop before the next task.
    for (const gatedPrompt of [
      "Implement increment 2143. Return to me after each task for approval.",
      "Implement increment 2143 one task at a time, and check with me between tasks.",
      "Implement increment 2143. After T-01 show me the result and wait.",
      "Implement increment 2143, pausing after each task so I can review.",
      "Start with T-01 of increment 2143 and let me see it before the next one.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", gatedPrompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "T-01 is done and tests pass.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected per-task gate to stop before T-02: ${gatedPrompt}`,
      ).toBeNull();
    }

    // Negated per-task gates ("Do not pause after each task") still continue.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMessage("msg-1", "Implement increment 2143. Do not pause after each task."),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done and tests pass.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      })?.kind,
    ).toBe("increment");

    // 3. Stated external waits and vendor outages suppress increment continuation (and paragraph breaks stay intact for reportWaitReason).
    for (const waitReply of [
      "T-01 is done. T-02 is blocked by the vendor outage (HTTP 503).",
      "T-01 is done.\n\nWaiting for Elena to send the logo.",
      "T-01 is done in your repo.\n\nWaiting on build 44.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Implement increment 2143.")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: waitReply,
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected external wait/outage reply to suppress increment continuation: ${waitReply}`,
      ).toBeNull();
    }

    // 4. Ordinary steering follow-ups do not set a sticky stop when the turn makes real work progress.
    for (const steeringFollowup of [
      "Also rename the button to Save",
      "The header looks wrong on mobile",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", steeringFollowup, { createdAt: "2027-01-01T10:05:00.000Z" }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Updated that and tests pass.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      });
      expect(decision?.kind, `expected increment continuation after: ${steeringFollowup}`).toBe(
        "increment",
      );
    }
  });

  it("handles modal/hold stops with tool progress, zero-tool answered cards, and scoped constraints in increment briefs (review round 16)", () => {
    // 1. Common modal/hold/tonight Stops and paused replies suppress increment continuation even when the agent ran a tool to park WIP.
    for (const stopMessage of [
      "You must stop now",
      "You need to stop",
      "We need to stop here",
      "I want to stop this",
      "we should pause this until Monday",
      "Put a hold on this",
      "That's it for tonight",
      "Please suspend this effort until design replies",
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
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", stopMessage, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Paused. I committed the work in progress.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected stop with tool progress to suppress increment continuation: ${stopMessage}`,
      ).toBeNull();
    }

    // 2. Answering an ask_user card (async-answer:<requestId> message id) continues even on a zero-tool reply.
    const answeredCardWithIncrement = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        {
          id: "run-2",
          ordinal: 2,
          status: "completed",
          userMessageId: "async-answer:req-1",
        },
      ],
      messages: [
        personMessage("msg-1", "Implement increment 2143.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("async-answer:req-1", "Option B", {
          createdAt: "2027-01-01T10:05:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [],
      completedAssistantText: "Thanks, going with option B. T-03 remains unfinished.",
      defersToParent: false,
      increment: threeTaskIncrement(),
    });
    expect(answeredCardWithIncrement?.kind).toBe("increment");

    const answeredCardAdmission = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        {
          id: "run-2",
          ordinal: 2,
          status: "completed",
          userMessageId: "async-answer:req-2",
        },
      ],
      messages: [
        personMessage("msg-1", "Implement the film export.", {
          createdAt: "2027-01-01T10:00:00.000Z",
        }),
        personMessage("async-answer:req-2", "Option B", {
          createdAt: "2027-01-01T10:05:00.000Z",
        }),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [],
      completedAssistantText: "Thanks, going with option B. The film remains unfinished.",
      defersToParent: false,
    });
    expect(answeredCardAdmission?.kind).toBe("admission");

    // 3. Ordinary scope constraints inside a whole-increment brief are NOT treated as whole-thread Stops.
    for (const constrainedBrief of [
      "Implement increment 2143. Do not change anything else.",
      "Implement increment 2143 end to end. Review only the changed files.",
      "Implement increment 2143. Only check the auth module for regressions.",
      "Implement increment 2143. Only T-03 needs a migration.",
      "Implement increment 2143. Ask me before any payment.",
      "Implement increment 2143 and report back to me when it is done.",
      "Implement increment 2143. Report back to me when finished.",
      "Implement increment 2143. Come back to me once all tasks are done.",
      "Implement increment 2143. Commit your changes and open a PR.",
      "Implement increment 2143 in full, run focused tests, commit your work and push the branch.",
      "Implement increment 2143. Save your progress often.",
      "Implement increment 2143 end to end, merge the PR, then report back to me.",
      "Implement increment 2143. No further changes to ProjectionStore.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", constrainedBrief)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "The increment remains unfinished.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        })?.kind,
        `expected constrained increment brief to continue: ${constrainedBrief}`,
      ).toBe("increment");
    }

    // 4. Single-task scope messages (including "T-01 only", "Do T-01 and come back to me",
    // "Please do T-01 for me", "Implement T-01 for me", and Russian "Сделай T-01") must NEVER
    // start T-02 or T-03 once T-01 is done.
    for (const singleTaskLimit of [
      "T-01 only",
      "Do T-01 and come back to me",
      "Please do T-01 for me",
      "Implement T-01 for me",
      "Сделай T-01",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", singleTaskLimit)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "T-01 is done and tested.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected single-task scope to stop after T-01: ${singleTaskLimit}`,
      ).toBeNull();
    }

    // 5. "Do nothing until I get back" stops both as a standalone message and after an increment brief.
    expect(isStopOrPauseText("Do nothing until I get back")).toBe(true);
    expect(isStopOrPauseText("Do nothing for now")).toBe(true);
    expect(isStopOrPauseText("Sit tight until I am back")).toBe(true);
    expect(isStopOrPauseText("Keep going until I get back")).toBe(false);
    expect(isStopOrPauseText("Implement increment 2143. Do not publish until I get back.")).toBe(
      false,
    );
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Implement increment 2143-x-y.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "Do nothing until I get back", {
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Understood, holding here.",
        defersToParent: false,
        increment: threeTaskIncrement(),
      }),
    ).toBeNull();

    // 6. Handoff/close-out and unrecognized later person follow-ups fail closed on the increment path
    // even when the turn ran a tool (e.g. git commit / git push).
    for (const closeoutFollowup of [
      "Commit what you have, Bob will finish it",
      "Commit what you have and hand it to Bob",
      "Commit what you have. The rest can wait.",
      "Commit what you have. We will do the rest next week.",
      "Save your work, that will do for now",
      "Push the draft branch, my flight is boarding",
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
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            personMessage("msg-2", closeoutFollowup, {
              createdAt: "2027-01-01T10:05:00.000Z",
            }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Committed T-01 as abc123.",
          defersToParent: false,
          increment: threeTaskIncrement(),
        }),
        `expected later close-out/handoff follow-up to stop increment continuation: ${closeoutFollowup}`,
      ).toBeNull();
    }

    // 7. Bare affirmative go-ahead ("YES!") with zero tools still triggers admission continuation.
    const bareYesAdmission = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "YES!")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [],
      completedAssistantText:
        "The full six-chapter revision remains unfinished, and publication is on hold. All decisions resolved.",
      defersToParent: false,
    });
    expect(bareYesAdmission?.kind).toBe("admission");

    // 8. Film briefs with commit/frame-hold instructions continue; finished product-behavior
    // reports ("when the address is incomplete") never fire admission; apostrophe-free "dont" stops.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Finish the film and commit your changes.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "The film remains unfinished, and publication is on hold.",
        defersToParent: false,
      })?.kind,
    ).toBe("admission");
    expect(isStopOrPauseText("Build the film. Hold on the last frame for 2 seconds.")).toBe(false);
    expect(isStopOrPauseText("dont continue")).toBe(true);
    expect(isStopOrPauseText("dont do anything else")).toBe(true);
    for (const finishedProductReply of [
      "Added validation and tests, all green. The form shows an error when the address is incomplete.",
      "Done and merged. The page warns users if their profile is incomplete.",
      "Done. Orders stay in the queue while they are incomplete.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Fix the address form.")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: finishedProductReply,
          defersToParent: false,
        }),
        `expected finished product-behavior report not to trigger admission: ${finishedProductReply}`,
      ).toBeNull();
    }
  });

  it("enforces plural and upper-bound task limits, blocks admission after close-out, and preserves autonomy briefs", () => {
    const fiveTaskDoneThree = threeTaskIncrement({
      tasks: [
        { id: "T-01", title: "Task 1", status: "done" },
        { id: "T-02", title: "Task 2", status: "done" },
        { id: "T-03", title: "Task 3", status: "done" },
        { id: "T-04", title: "Task 4", status: "planned" },
        { id: "T-05", title: "Task 5", status: "planned" },
      ] as never,
    });
    const fiveTaskDoneTwo = threeTaskIncrement({
      tasks: [
        { id: "T-01", title: "Task 1", status: "done" },
        { id: "T-02", title: "Task 2", status: "done" },
        { id: "T-03", title: "Task 3", status: "planned" },
        { id: "T-04", title: "Task 4", status: "planned" },
        { id: "T-05", title: "Task 5", status: "planned" },
      ] as never,
    });
    for (const boundedPrompt of [
      "Implement tasks 1-3",
      "Implement tasks 1, 2 and 3 of increment 2143.",
      "Implement increment 2143, but stop before T-04.",
      "Continue, but stop before T-04",
      "Implement increment 2143 up to T-03.",
      "Please do not go beyond T-03 in increment 2143.",
      "Just do the first three tasks of increment 2143.",
    ]) {
      expect(
        [...extractAssignedIncrementTaskKeys(boundedPrompt)],
        `expected T-01..T-03 parsed from: ${boundedPrompt}`,
      ).toEqual(["task:1", "task:2", "task:3"]);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", boundedPrompt)],
          subagents: [],
          increment: fiveTaskDoneThree,
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Completed T-01 through T-03. T-04 is not yet complete.",
          defersToParent: false,
        }),
        `expected no continuation past T-03 for: ${boundedPrompt}`,
      ).toBeNull();
      const boundedDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", boundedPrompt)],
        subagents: [],
        increment: fiveTaskDoneTwo,
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-02.",
        defersToParent: false,
      });
      expect(
        boundedDecision?.kind === "increment" ? boundedDecision.remainingTaskIds : undefined,
        `expected only T-03 continued for: ${boundedPrompt}`,
      ).toEqual(["T-03"]);
    }
    expect([...extractExcludedIncrementTaskKeys("Skip tasks 4 and 5")]).toEqual([
      "task:4",
      "task:5",
    ]);
    for (const unparseableLimit of [
      "Implement increment 2143, but stop before the migration task.",
      "Please do not go beyond the auth tasks.",
      "Just do the first half of the tasks.",
    ]) {
      expect(isStopOrPauseText(unparseableLimit), unparseableLimit).toBe(true);
    }

    // Close-out messages block both increment and admission continuation even after git commit.
    for (const closeOut of [
      "That is all I need.",
      "Good, we are done.",
      "This is good enough.",
      "No need for the remaining tasks.",
      "Leave the remaining tasks.",
      "Looks solid, appreciate it.",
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
            personMessage("msg-2", closeOut),
          ],
          subagents: [],
          increment: fiveTaskDoneThree,
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Committed the current state. T-04 is not yet complete.",
          defersToParent: false,
        }),
        `expected close-out to block admission continuation: ${closeOut}`,
      ).toBeNull();
    }

    // Autonomy briefs are not Stops and continue unfinished increment tasks.
    for (const autonomyBrief of [
      "Implement increment 2143. Stop and ask me only if you hit a real blocker.",
      "Implement increment 2143. Work autonomously until I am back.",
      "Implement increment 2143. Keep going on this until I get back.",
    ]) {
      expect(isStopOrPauseText(autonomyBrief), autonomyBrief).toBe(false);
      const autonomyDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", autonomyBrief)],
        subagents: [],
        increment: fiveTaskDoneThree,
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-03.",
        defersToParent: false,
      });
      expect(
        autonomyDecision?.kind === "increment" ? autonomyDecision.remainingTaskIds : undefined,
        `expected autonomy brief to continue T-04..T-05: ${autonomyBrief}`,
      ).toEqual(["T-04", "T-05"]);
    }

    // Bare "Done" is not a Stop; "Hold the merge" is recognized as a publication hold.
    expect(isStopOrPauseText("Done")).toBe(false);
    expect(isStopOrPauseText("Done.")).toBe(false);
    expect(isStopOrPauseText("Done for now")).toBe(true);
    expect(isStopOrPauseText("We are done")).toBe(true);
    expect(
      stripPublicationHoldClauses("Implement increment 2143. Hold the merge.").hasPublicationHold,
    ).toBe(true);
    expect(isStopOrPauseText("Достаточно")).toBe(true);
    expect(isStopOrPauseText("Stay put")).toBe(true);
    expect(
      stripPublicationHoldClauses("Implement increment 2143. Don't push anything.")
        .hasPublicationHold,
    ).toBe(true);

    // Agent-launched thread's initial brief enforces task scope, stops, and publication holds.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          {
            id: MessageId.make("msg-1"),
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:launcher"),
            text: "Only do T-01 of increment 2143. Do not start T-02 and do not publish.",
          },
        ],
        subagents: [],
        increment: threeTaskIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done and verified. T-02 is still unfinished.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Mid-run person takeover during an automatic continuation halts continuation.
    for (const steer of [
      "I'd rather finish this myself",
      "Park this one",
      "Hold your horses",
      "Sit tight",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            {
              id: "run-2",
              ordinal: 2,
              status: "completed",
              userMessageId: "server:unfinished-continue:run-1",
            },
          ],
          messages: [
            personMessage("msg-1", "Implement increment 2143.", {
              createdAt: "2027-01-01T10:00:00.000Z",
            }),
            {
              id: MessageId.make("server:unfinished-continue:run-1"),
              createdBy: "user",
              creationSource: "server",
              createdAt: "2027-01-01T10:02:00.000Z",
              text: "Continue.",
            },
            {
              ...personMessage("msg-steer", steer, { createdAt: "2027-01-01T10:03:00.000Z" }),
              runId: "run-2",
            },
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Understood. I committed the work so far.",
          defersToParent: false,
        }),
        `expected mid-run steer during auto-continuation to stop: ${steer}`,
      ).toBeNull();
    }
  });
});
