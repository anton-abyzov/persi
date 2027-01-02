import { MessageId, ThreadId, type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { specweaveAgentScope } from "../provider/RuntimeInstructions.ts";
import {
  decideUnfinishedWorkContinuation,
  incrementRemainingTasksForContinuation,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
} from "./unfinishedWorkContinuation.ts";
import {
  detectUnfinishedWorkAdmission,
  extractAssignedIncrementTaskKeys,
  extractExcludedIncrementTaskKeys,
  extractExplicitLiftPublicationHoldActions,
  isAffirmativeOrChoiceCardAnswerText,
  isNewWorkAssignmentText,
  isStopOrPauseText,
} from "./unfinishedWorkStopPolicy.ts";

const baseThread: UnfinishedWorkThreadSlice = {
  id: "thread-live-cards",
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  pullRequests: [],
};

const baseShell: UnfinishedWorkShellSlice = {
  lineage: { parentThreadId: null, relationshipToParent: null },
  pendingRuntimeRequest: null,
  hasActionableProposedPlan: false,
  reportedBlocker: null,
  reportedWait: null,
  pendingBackgroundTasks: [],
  heldQueuedCount: 0,
  lastErrorClass: null,
};

function activeIncrement(): ThreadIncrementProgress {
  return {
    incrementId: "2143-prevent-premature-unblocked-stops",
    incrementPath: ".specweave/increments/2143-prevent-premature-unblocked-stops",
    specPath: ".specweave/increments/2143-prevent-premature-unblocked-stops/spec.md",
    title: "Prevent premature unblocked stops",
    status: "active",
    binding: "manual",
    boundTaskId: null,
    boundAt: "2027-01-01T10:00:00.000Z",
    threadId: ThreadId.make("thread-live-cards"),
    readable: true,
    criteria: [{ id: "AC-01", text: "Continue unblocked work", checked: false }],
    verify: null,
    tasks: [
      {
        id: "T-01",
        title: "First task",
        status: "done",
        criteria: [],
        note: null,
        leased: false,
        changedAt: undefined,
      },
      {
        id: "T-02",
        title: "Second task",
        status: "planned",
        criteria: [],
        note: null,
        leased: false,
        changedAt: undefined,
      },
    ],
  } as unknown as ThreadIncrementProgress;
}

function personMsg(id: string, text: string, createdAt: string, runId?: string) {
  return {
    id: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    scheduledTaskId: undefined,
    senderThreadId: undefined,
    peerMessage: undefined,
    text,
    createdAt,
    ...(runId ? { runId } : {}),
  };
}

describe("live question cards, multi-line briefs, and conditional stop rules", () => {
  it("treats a person's declining or stopping answer on a live user_input_request card as authoritative", () => {
    for (const cardAnswer of ["No, stop here", "Don't", "Don't send", "No"]) {
      for (const reply of [
        "Understood, stopping here. T-01 is done.",
        "T-01 is done.",
        "Stopped.",
        "T-01 is done; T-02 remains unfinished.",
      ]) {
        expect(
          decideUnfinishedWorkContinuation({
            thread: baseThread,
            shell: baseShell,
            runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
            messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
            allTurnItems: [
              {
                type: "user_input_request",
                runId: "run-1",
                requestId: "req-live-1",
                completedAt: "2027-01-01T10:01:00.000Z",
                questionAnswer: {
                  requestId: "req-live-1",
                  answers: { q1: cardAnswer },
                  answeredBy: { presence: "person" },
                },
              },
            ],
            subagents: [],
            increment: activeIncrement(),
            completedRunId: "run-1",
            completedRunTurnItems: [{ type: "file_change" }],
            completedAssistantText: reply,
            defersToParent: false,
          }),
          `expected live card "${cardAnswer}" to block continuation for reply "${reply}"`,
        ).toBeNull();
      }
    }

    // Cancelled/dismissed live card by person also blocks continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
        allTurnItems: [
          {
            type: "user_input_request",
            runId: "run-1",
            requestId: "req-cancelled",
            status: "cancelled",
            completedAt: "2027-01-01T10:01:00.000Z",
            answeredBy: { presence: "person" },
          },
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Understood, stopping here. T-01 is done.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Affirmative choice on a live card still allows unblocked continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
        allTurnItems: [
          {
            type: "user_input_request",
            runId: "run-1",
            requestId: "req-choice",
            completedAt: "2027-01-01T10:01:00.000Z",
            questionAnswer: {
              requestId: "req-choice",
              answers: { q1: "Option B" },
              answeredBy: { presence: "person" },
            },
          },
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      })?.kind,
    ).toBe("increment");

    // A later explicit person resume after a live "No, stop here" card re-enables continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", "Actually, continue increment 2143.", "2027-01-01T10:05:00.000Z"),
        ],
        allTurnItems: [
          {
            type: "user_input_request",
            runId: "run-1",
            requestId: "req-live-stop",
            completedAt: "2027-01-01T10:01:00.000Z",
            questionAnswer: {
              requestId: "req-live-stop",
              answers: { q1: "No, stop here" },
              answeredBy: { presence: "person" },
            },
          },
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Continuing; T-01 is done.",
        defersToParent: false,
      })?.kind,
    ).toBe("increment");
  });

  it("recognizes multi-line Markdown and colon-prefixed increment briefs as work assignments", () => {
    const briefs = [
      "## Goal\nImplement increment 2143\n\n## Rules\nUse pnpm",
      "Context: main is green\nImplement increment 2143",
      "- Implement increment 2143\n- Verify it",
      "# Task\nFinish increment 2143 per spec.md.",
      "Increment 2143: finish it end to end.",
    ];
    for (const brief of briefs) {
      expect(isNewWorkAssignmentText(brief), `expected assignment: ${brief}`).toBe(true);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          {
            id: MessageId.make("msg-1"),
            createdBy: "agent",
            creationSource: "mcp",
            scheduledTaskId: undefined,
            senderThreadId: ThreadId.make("project-coordinator:p1"),
            peerMessage: undefined,
            text: brief,
            createdAt: "2027-01-01T10:00:00.000Z",
          },
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
      });
      expect(decision?.kind, `expected increment continuation for brief: ${brief}`).toBe(
        "increment",
      );
    }
  });

  it("does not treat conditional blocker/test-failure stop rules as an immediate Stop", () => {
    const safeBriefs = [
      "Implement increment 2143. When blocked, stop and ask.",
      "Implement increment 2143.\n\nRules:\n- Do not push to main.\n- Stop and report if a test fails.",
      "Implement increment 2143. If a check fails, pause and report.",
    ];
    for (const brief of safeBriefs) {
      expect(isStopOrPauseText(brief), `expected non-stop: ${brief}`).toBe(false);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      });
      expect(decision?.kind, `expected continuation for: ${brief}`).toBe("increment");
      if (brief.includes("Do not push to main")) {
        expect(decision?.preservesPublicationHold).toBe(true);
      }
    }

    for (const realStop of [
      "Implement increment 2143. When T-01 is done, stop.",
      "Implement increment 2143. If you finish T-01, stop and wait for me.",
      "Stop after T-01.",
    ]) {
      expect(isStopOrPauseText(realStop), `expected stop: ${realStop}`).toBe(true);
    }
  });

  it("handles declining card labels and external party active review waits", () => {
    expect(isAffirmativeOrChoiceCardAnswerText("Don't")).toBe(false);
    expect(isAffirmativeOrChoiceCardAnswerText("Don't send")).toBe(false);
    expect(isAffirmativeOrChoiceCardAnswerText("Do not")).toBe(false);
    expect(isAffirmativeOrChoiceCardAnswerText("Don't stop")).toBe(true);
    expect(isAffirmativeOrChoiceCardAnswerText("Option B")).toBe(true);

    expect(
      detectUnfinishedWorkAdmission(
        "The submission is not finished yet because Apple is reviewing it.",
      ).matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission(
        "The build is not finished yet because the app store is reviewing it.",
      ).matched,
    ).toBe(false);
    expect(detectUnfinishedWorkAdmission("T-02 is not finished yet.").matched).toBe(true);
  });

  it("handles publication holds joined with and/but, plain that's it and Russian scope limits, and ordinary initial briefs", () => {
    for (const heldBrief of [
      "Implement increment 2143 and don't merge",
      "Implement increment 2143 but don't merge yet",
      "Finish increment 2143 and do not publish",
    ]) {
      expect(isNewWorkAssignmentText(heldBrief), heldBrief).toBe(true);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", heldBrief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      });
      expect(decision?.kind, heldBrief).toBe("increment");
      expect(decision?.preservesPublicationHold, heldBrief).toBe(true);
    }

    const filmDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg("msg-1", "Edit the film and don't publish it", "2027-01-01T10:00:00.000Z"),
      ],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "The film remains unfinished, and publication is on hold.",
      defersToParent: false,
    });
    expect(filmDecision?.kind).toBe("admission");
    expect(filmDecision?.preservesPublicationHold).toBe(true);

    for (const scopeLimit of [
      "Fix the typo, that's it",
      "Fix the typo. That's it.",
      "Исправь тест и на сегодня всё",
    ]) {
      expect(isStopOrPauseText(scopeLimit), scopeLimit).toBe(true);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", scopeLimit, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "The typo is fixed.",
          defersToParent: false,
        }),
        scopeLimit,
      ).toBeNull();
    }

    for (const ordinaryInitialBrief of [
      "Cut the six-chapter film",
      "Translate the docs to Russian",
      "We need a dark theme for settings",
      "The login page crashes on iPhone",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", ordinaryInitialBrief, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "The work is not finished yet.",
          defersToParent: false,
        })?.kind,
        ordinaryInitialBrief,
      ).toBe("admission");
    }
  });

  it("scopes increment-before-task-list briefs and fails closed on unclassified task IDs (review round 36)", () => {
    const fiveTaskIncrement = (statuses: ReadonlyArray<string>): ThreadIncrementProgress =>
      ({
        ...activeIncrement(),
        tasks: statuses.map((status, idx) => ({
          id: `T-0${idx + 1}`,
          title: `Task ${idx + 1}`,
          status,
          criteria: [],
          note: null,
          leased: false,
          changedAt: undefined,
        })),
      }) as unknown as ThreadIncrementProgress;

    const scopedBriefs = [
      "Implement increment 2143: T-01, T-02, T-03",
      "Implement increment 2143 (T-01..T-03)",
      "Implement increment 2143, tasks T-01 to T-03",
      "Implement increment 2143. Tasks: T-01, T-02",
      "Implement 2143 tasks 1-3",
    ];
    for (const brief of scopedBriefs) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: fiveTaskIncrement(["done", "done", "done", "planned", "planned"]),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished the assigned tasks.",
          defersToParent: false,
        }),
        `done assigned tasks must stop for: ${brief}`,
      ).toBeNull();

      const pendingDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: fiveTaskIncrement(["done", "planned", "done", "planned", "planned"]),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      });
      expect(pendingDecision?.kind, brief).toBe("increment");
      if (pendingDecision?.kind === "increment") {
        expect(pendingDecision.remainingTaskIds, brief).toEqual(["T-02"]);
      }
    }

    // Brief with unclassified task IDs fails closed instead of widening to T-04/T-05.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg(
            "msg-1",
            "Implement increment 2143 where T-01 and T-02 are the deliverables.",
            "2027-01-01T10:00:00.000Z",
          ),
        ],
        subagents: [],
        increment: fiveTaskIncrement(["done", "done", "done", "planned", "planned"]),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Done with the deliverables.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Incidental reference ("from T-03") does not block whole-increment continuation.
    const incidentalDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Use the schema from T-03.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: fiveTaskIncrement(["done", "planned", "done", "planned", "planned"]),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
    });
    expect(incidentalDecision?.kind).toBe("increment");
  });

  it("keeps unrecognized person stops held across later steering and coordinator follow-ups (review round 36)", () => {
    const coordinatorMsg = (id: string, text: string, createdAt: string) => ({
      id: MessageId.make(id),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      scheduledTaskId: undefined,
      senderThreadId: ThreadId.make("project-coordinator:proj-1"),
      peerMessage: undefined,
      text,
      createdAt,
    });

    for (const stopText of [
      "Don't do any more",
      "That'll be all",
      "I want to review it first",
      "No need to keep working",
      "Не работай дальше",
      "Put a pin in this",
    ]) {
      // Followed by person steering ("Use the blue logo") -> stays stopped.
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
            personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", stopText, "2027-01-01T10:05:00.000Z"),
            personMsg("msg-3", "Use the blue logo", "2027-01-01T10:10:00.000Z"),
          ],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-3",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Updated the logo.",
          defersToParent: false,
        }),
        `person steering after stop: ${stopText}`,
      ).toBeNull();

      // Followed by project-coordinator directive -> stays stopped.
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
            personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", stopText, "2027-01-01T10:05:00.000Z"),
            coordinatorMsg("msg-3", "Use the new API from PR 12", "2027-01-01T10:10:00.000Z"),
          ],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-3",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Noted the new API.",
          defersToParent: false,
        }),
        `coordinator follow-up after stop: ${stopText}`,
      ).toBeNull();
    }

    // Genuine person explicit resume lifts the hold.
    const resumed = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Put a pin in this", "2027-01-01T10:05:00.000Z"),
        personMsg("msg-3", "Continue increment 2143", "2027-01-01T10:10:00.000Z"),
      ],
      subagents: [],
      increment: activeIncrement(),
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Picked up where we left off.",
      defersToParent: false,
    });
    expect(resumed?.kind).toBe("increment");
  });

  it("ignores outside-assignment unfinished statements and preserves own multi-claimed leased tasks (review round 36)", () => {
    for (const outsideReply of [
      "The login bug is fixed and merged. The sibling increment 2150 is still unfinished.",
      "Merged and shipped. The Android part is not finished yet; I filed increment 2150 for it.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Fix the login bug", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: outsideReply,
          defersToParent: false,
        }),
        outsideReply,
      ).toBeNull();
    }

    // Own multi-claimed leased task T-01 stays eligible even after T-02 finishes and overwrites boundTaskId.
    const ownScope = specweaveAgentScope("thread-live-cards");
    const otherScope = specweaveAgentScope("other-thread");
    const multiClaimedIncrement = {
      ...activeIncrement(),
      boundTaskId: "T-02",
      boundAt: "2027-01-01T10:10:00.000Z",
      tasks: [
        {
          id: "T-01",
          title: "First task",
          status: "claimed",
          owner: `claude@m5#${ownScope}`,
          criteria: [],
          note: null,
          leased: true,
          changedAt: "2027-01-01T10:01:00.000Z",
        },
        {
          id: "T-02",
          title: "Second task",
          status: "done",
          owner: `claude@m5#${ownScope}`,
          criteria: [],
          note: null,
          leased: false,
          changedAt: "2027-01-01T10:10:00.000Z",
        },
        {
          id: "T-03",
          title: "Third task owned by sibling",
          status: "claimed",
          owner: `claude@m5#${otherScope}`,
          criteria: [],
          note: null,
          leased: true,
          changedAt: "2027-01-01T10:02:00.000Z",
        },
      ],
    } as unknown as ThreadIncrementProgress;

    const remaining = incrementRemainingTasksForContinuation({
      increment: multiClaimedIncrement,
      pullRequests: [],
    });
    expect(remaining.map((task) => task.id)).toEqual(["T-01"]);

    // Large 150-message x 6KB history completes cleanly and stays fast.
    const pad = "Please keep the build green and preserve existing behavior. ".repeat(100);
    const manyRuns = Array.from({ length: 150 }, (_, idx) => ({
      id: `run-${idx + 1}`,
      ordinal: idx + 1,
      status: "completed",
      userMessageId: `msg-${idx + 1}`,
    }));
    const manyMessages = Array.from({ length: 150 }, (_, idx) =>
      personMsg(
        `msg-${idx + 1}`,
        idx === 0 ? `Implement increment 2143. ${pad}` : `Use the blue logo. ${pad}`,
        `2027-01-01T10:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000Z`,
      ),
    );
    const largeDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: manyRuns,
      messages: manyMessages,
      subagents: [],
      increment: activeIncrement(),
      completedRunId: "run-150",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Completed T-01.",
      defersToParent: false,
    });
    expect(largeDecision?.kind).toBe("increment");
  });

  it("excludes negated pick-up/resume verbs, blocks narrower non-increment limits, allows natural increment briefs, and stops when asking user to choose (review round 37)", () => {
    const threeTaskInc = (): ThreadIncrementProgress =>
      ({
        ...activeIncrement(),
        tasks: [
          { id: "T-01", title: "Task 1", status: "done", criteria: [], note: null, leased: false },
          {
            id: "T-02",
            title: "Task 2",
            status: "planned",
            criteria: [],
            note: null,
            leased: false,
          },
          {
            id: "T-03",
            title: "Task 3",
            status: "planned",
            criteria: [],
            note: null,
            leased: false,
          },
        ],
      }) as unknown as ThreadIncrementProgress;

    // Finding 1: negated assignment verbs must exclude, never assign.
    expect([...extractAssignedIncrementTaskKeys("Do not pick up T-02 or T-03")]).toEqual([]);
    expect([...extractExcludedIncrementTaskKeys("Do not pick up T-02 or T-03")]).toEqual([
      "task:2",
      "task:3",
    ]);
    expect([...extractAssignedIncrementTaskKeys("Do not resume T-02")]).toEqual([]);
    expect([...extractExcludedIncrementTaskKeys("Do not resume T-02")]).toEqual(["task:2"]);
    expect(isStopOrPauseText("Do not pick up T-02 or T-03")).toBe(true);
    expect(isStopOrPauseText("Do not resume T-02")).toBe(true);
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
          personMsg(
            "msg-2",
            "Finish the current task. Don't pick up T-02.",
            "2027-01-01T10:05:00.000Z",
          ),
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished the current task.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Finding 2: common "no other work" limits and narrower non-increment follow-ups do not resume the increment.
    for (const limitedFollowup of [
      "Fix the tests. Don't start anything new.",
      "Fix the failing test. Do not start new tasks.",
      "Fix the failing test. Don't pick up any other tasks.",
      "Finish this one and check in before the next task",
      "Merge what you have and close the session",
      "Fix the typo in README and wrap it there.",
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
            personMsg("msg-1", "Build increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", limitedFollowup, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done with the requested fix.",
          defersToParent: false,
        }),
        limitedFollowup,
      ).toBeNull();
    }

    // Finding 3: finish-line stops and natural initial briefs naming the bound increment continue.
    for (const naturalBrief of [
      "Implement increment 2143. Stop when all tasks are done.",
      "Build increment 2143. Then stop.",
      "Use /sw-do to implement increment 2143.",
      "Your job is increment 2143.",
      "We need increment 2143 finished today.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", naturalBrief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      });
      expect(decision?.kind, naturalBrief).toBe("increment");
    }

    // Finding 4: replies asking the user to choose stop on both increment and admission paths.
    for (const choiceReply of [
      "T-01 is done. T-02 needs a decision on the price: A or B.",
      "I recommend option B for T-02; reply with A or B.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: choiceReply,
          defersToParent: false,
        }),
        `increment path: ${choiceReply}`,
      ).toBeNull();

      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Build the pricing page", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: `${choiceReply} The work is not finished yet.`,
          defersToParent: false,
        }),
        `admission path: ${choiceReply}`,
      ).toBeNull();
    }
  });

  it("defers postponed tasks, keeps ordinary follow-ups unblocked, scopes do-not-touch exclusions, and stops on login or expired-license blockers (review round 38)", () => {
    const threeTaskInc = (): ThreadIncrementProgress =>
      ({
        ...activeIncrement(),
        tasks: [
          { id: "T-01", title: "Task 1", status: "done", criteria: [], note: null, leased: false },
          {
            id: "T-02",
            title: "Task 2",
            status: "planned",
            criteria: [],
            note: null,
            leased: false,
          },
          {
            id: "T-03",
            title: "Task 3",
            status: "planned",
            criteria: [],
            note: null,
            leased: false,
          },
        ],
      }) as unknown as ThreadIncrementProgress;

    // Finding 1: tasks deferred to later/tomorrow are excluded and fail closed (both as first brief and follow-up),
    // while "Do T-02 now, T-03 later" continues only T-02.
    for (const deferred of [
      "Continue with T-02, T-03 later",
      "Do T-02, T-03 tomorrow",
      "Finish T-02 and T-03 later",
    ]) {
      expect([...extractAssignedIncrementTaskKeys(deferred)], deferred).toEqual([]);
      expect([...extractExcludedIncrementTaskKeys(deferred)], deferred).toEqual([
        "task:2",
        "task:3",
      ]);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", deferred, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Noted, deferring T-02 and T-03.",
          defersToParent: false,
        }),
        `initial deferred: ${deferred}`,
      ).toBeNull();
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", deferred, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Noted, deferring T-02 and T-03.",
          defersToParent: false,
        }),
        `followup deferred: ${deferred}`,
      ).toBeNull();
    }
    const splitDeferral = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Do T-02 now, T-03 later", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Started T-02.",
      defersToParent: false,
    });
    expect(splitDeferral?.kind).toBe("increment");
    if (splitDeferral?.kind === "increment") {
      expect(splitDeferral.remainingTaskIds).toEqual(["T-02"]);
    }

    // Finding 2: acknowledgments, go-aheads, early-stop complaints, and additive work keep both
    // increment and admission continuations active (without lifting a prior Stop).
    for (const safeFollowup of [
      "Thanks!",
      "ok",
      "Sounds good, go",
      "Yes please, go for it",
      "You did not finish",
      "Also make the logo blue",
      "Can you also add dark mode?",
    ]) {
      const incDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", safeFollowup, "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-02 is still open. The work remains unfinished.",
        defersToParent: false,
      });
      expect(incDecision?.kind, `increment followup: ${safeFollowup}`).toBe("increment");

      const admDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Build the landing page", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", safeFollowup, "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-02 is still open. The work remains unfinished.",
        defersToParent: false,
      });
      expect(admDecision?.kind, `admission followup: ${safeFollowup}`).toBe("admission");
    }

    // Finding 3: "Implement increment 2143. Do not touch T-03." excludes T-03 and continues T-02.
    const excludeT3 = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Do not touch T-03.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Completed T-01. T-02 remains unfinished.",
      defersToParent: false,
    });
    expect(excludeT3?.kind).toBe("increment");
    if (excludeT3?.kind === "increment") {
      expect(excludeT3.remainingTaskIds).toEqual(["T-02"]);
    }

    // Finding 5: missing login/password or expired license stops both admission and increment paths.
    for (const authOrLicenseReply of [
      "The task is incomplete: I could not log in, a password is required.",
      "The work remains unfinished because the license key expired.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Build the dashboard", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: authOrLicenseReply,
          defersToParent: false,
        }),
        `admission blocker: ${authOrLicenseReply}`,
      ).toBeNull();
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: authOrLicenseReply,
          defersToParent: false,
        }),
        `increment blocker: ${authOrLicenseReply}`,
      ).toBeNull();
    }

    // Round 39: steering prefixes with trailing stop/closing clauses respect the stop,
    // while pure steering follow-ups continue.
    for (const steeringWithStop of [
      "Use the old logo, I do not need the rest",
      "Use pnpm and call it done",
      "Use what we have and close it",
      "Make sure nothing else changes",
      "Use the old logo, we are all good",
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
            personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", steeringWithStop, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Updated as requested.",
          defersToParent: false,
        }),
        `steering with stop should hold: ${steeringWithStop}`,
      ).toBeNull();
    }
    const pureSteering = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Use pnpm, not yarn", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Switched to pnpm.",
      defersToParent: false,
    });
    expect(pureSteering?.kind).toBe("increment");

    // Round 39: negated user-need / negated blocker / rate-limit feature prose still continues.
    for (const nonBlockingReply of [
      "T-01 is done. No input from you is needed.",
      "T-01 is done. Nothing is blocked on you.",
      "T-01 is done; the rate limit handling works.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: nonBlockingReply,
        defersToParent: false,
      });
      expect(decision?.kind, `non-blocking reply should continue: ${nonBlockingReply}`).toBe(
        "increment",
      );
    }

    // Round 39 nits: "Remaining work: T-02, T-03." admission, finish-line report-back,
    // incidental "Use T-01 as the pattern.", and "Do not merge until CI is green."
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Build the dashboard.", "2027-01-01T10:00:00.000Z")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Remaining work: T-02, T-03.",
        defersToParent: false,
      })?.kind,
    ).toBe("admission");
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Build the dashboard.", "2027-01-01T10:00:00.000Z")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Remaining work: none.",
        defersToParent: false,
      }),
    ).toBeNull();
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg("msg-1", "Finish everything and report back to me", "2027-01-01T10:00:00.000Z"),
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      })?.kind,
    ).toBe("increment");
    const usePatternInc = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Use T-01 as the pattern.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "T-01 reviewed.",
      defersToParent: false,
    });
    expect(usePatternInc?.kind).toBe("increment");
    const mergeUntilGreen = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Do not merge until CI is green.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
    });
    expect(mergeUntilGreen?.kind).toBe("increment");
    expect(mergeUntilGreen?.preservesPublicationHold).toBe(false);

    // Round 40 Finding 1: routine-triggered and peer-triggered runs never start unfinished-work continuations.
    const routineMsg = {
      id: MessageId.make("msg-routine"),
      createdBy: "user" as const,
      creationSource: "server" as const,
      scheduledTaskId: "sched-1" as never,
      senderThreadId: undefined,
      peerMessage: undefined,
      text: "Review open increments and report status only. Do not change any code.",
      createdAt: "2027-01-01T10:00:00.000Z",
    };
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-routine" }],
        messages: [routineMsg],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "The migration is not complete yet.",
        defersToParent: false,
      }),
    ).toBeNull();
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-routine" },
        ],
        messages: [
          personMsg("msg-1", "Implement the migration", "2027-01-01T09:00:00.000Z"),
          routineMsg,
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Status collected. The migration is not complete yet.",
        defersToParent: false,
      }),
    ).toBeNull();
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-peer" }],
        messages: [
          {
            ...routineMsg,
            id: MessageId.make("msg-peer"),
            scheduledTaskId: undefined,
            peerMessage: {
              messageId: "pm-1",
              fromEnvironmentId: "env-1" as never,
              kind: "finding" as const,
              direction: "incoming" as const,
            },
          },
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "The migration is not complete yet.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Round 40 Finding 2: "T-03 is on hold" excludes T-03; unparsed "except the last task"
    // and unresolved initial hold clauses fail closed.
    const heldTask = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. T-03 is on hold.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
    });
    expect(heldTask?.kind).toBe("increment");
    if (heldTask?.kind === "increment") {
      expect(heldTask.remainingTaskIds).toEqual(["T-02"]);
    }
    for (const unparsedScope of [
      "Implement increment 2143 except the last task",
      "Implement increment 2143. The rollout task is on hold.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", unparsedScope, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskInc(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "T-01 is done.",
          defersToParent: false,
        }),
        `unparsed scope should fail closed: ${unparsedScope}`,
      ).toBeNull();
    }

    // Round 40 Finding 3: without/avoid/nothing-goes-live publication limits carry preservesPublicationHold=true.
    for (const holdBrief of [
      "Implement increment 2143 without merging",
      "Implement increment 2143 without publishing anything",
      "Implement increment 2143; avoid deploying",
      "Implement increment 2143. Nothing goes live before Monday.",
    ]) {
      const dec = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", holdBrief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(dec?.kind, `publication hold brief should continue: ${holdBrief}`).toBe("increment");
      expect(dec?.preservesPublicationHold, `preservesPublicationHold: ${holdBrief}`).toBe(true);
      expect(dec?.prompt).toContain("Keep any user-set restriction intact");
    }

    // Round 49: negated continue/start/move without approval, unpossessed per-task review gates,
    // plain-word user blockers on remaining tasks, and conditional merge mentions keeping merge holds.
    const decideRound49 = (texts: ReadonlyArray<string>, completedAssistantText: string) =>
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: texts.map((_, idx) => ({
          id: `run-${idx + 1}`,
          ordinal: idx + 1,
          status: "completed" as const,
          userMessageId: `msg-${idx + 1}`,
        })),
        messages: texts.map((text, idx) =>
          personMsg(`msg-${idx + 1}`, text, `2027-01-01T10:0${idx}:00.000Z`),
        ),
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: `run-${texts.length}`,
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText,
        defersToParent: false,
      });

    for (const gatedBrief of [
      "Implement increment 2143. Do not continue without my approval.",
      "Implement increment 2143. Do not start the next task without my approval.",
      "Implement increment 2143. Never move to the next task without asking me.",
      "Implement increment 2143. Get approval after each task.",
      "Implement increment 2143. Get approval between tasks.",
      "Implement increment 2143. Ask for approval after every task.",
      "Implement increment 2143. Ask before starting each task.",
      "Implement increment 2143. I will review after each task.",
      "Implement increment 2143. Show me the design before you build it.",
    ]) {
      expect(decideRound49([gatedBrief], "T-01 is done."), `gated brief: ${gatedBrief}`).toBeNull();
    }

    for (const blockerReply of [
      "T-01 is done. T-02 cannot start until you plug in the phone.",
      "T-01 is done. I could not finish T-02: the staging database password is not in the vault.",
    ]) {
      expect(
        decideRound49(["Implement increment 2143."], blockerReply),
        `plain-word blocker: ${blockerReply}`,
      ).toBeNull();
    }

    for (const conditionalMention of [
      "Before you are ready to merge, rebase it.",
      "When you are ready to merge, let me know.",
      "Make sure to rebase it before you are ready to merge.",
    ]) {
      expect(
        extractExplicitLiftPublicationHoldActions(conditionalMention).size,
        conditionalMention,
      ).toBe(0);
    }
    expect(
      decideRound49(
        ["Implement increment 2143. Do not merge.", "Before you are ready to merge, rebase it."],
        "Rebased and finished T-01.",
      ),
    ).toBeNull();
    const keptAfterContinue = decideRound49(
      [
        "Implement increment 2143. Do not merge.",
        "Before you are ready to merge, rebase it.",
        "Continue",
      ],
      "Rebased and finished T-01.",
    );
    expect(keptAfterContinue?.kind).toBe("increment");
    expect(keptAfterContinue?.preservesPublicationHold).toBe(true);
    const keptSteering = decideRound49(
      [
        "Implement increment 2143. Do not merge.",
        "Make sure to rebase it before you are ready to merge.",
      ],
      "Rebased and finished T-01.",
    );
    expect(keptSteering?.kind).toBe("increment");
    expect(keptSteering?.preservesPublicationHold).toBe(true);

    // Round 40 Finding 4: status/reporting initial requests never trigger admission implementation continuations.
    for (const statusReq of [
      "Give me the status of the migration",
      "I need a status report on the migration",
      "Run the tests and tell me the results",
      "Document the current state of the migration",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", statusReq, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "The migration is not complete yet.",
          defersToParent: false,
        }),
        `status request should not trigger implementation continuation: ${statusReq}`,
      ).toBeNull();
    }
  });
});
