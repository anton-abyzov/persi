import { MessageId, ThreadId, type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideUnfinishedWorkContinuation,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
} from "./unfinishedWorkContinuation.ts";
import {
  detectUnfinishedWorkAdmission,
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
});
