import { MessageId, ThreadId, type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideUnfinishedWorkContinuation,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
} from "./unfinishedWorkContinuation.ts";
import {
  detectUnfinishedWorkAdmission,
  isInformationalNoteFollowupText,
  isStopOrPauseText,
} from "./unfinishedWorkStopPolicy.ts";

const baseThread: UnfinishedWorkThreadSlice = {
  id: "thread-round50",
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
};

function personMsg(id: string, text: string, createdAt: string) {
  return {
    id: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "web" as const,
    scheduledTaskId: undefined,
    senderThreadId: undefined,
    text,
    createdAt,
  };
}

function threeTaskInc(): ThreadIncrementProgress {
  return {
    incrementId: "2143-prevent-premature-unblocked-stops",
    incrementPath: ".specweave/increments/2143-prevent-premature-unblocked-stops",
    specPath: ".specweave/increments/2143-prevent-premature-unblocked-stops/spec.md",
    title: "Prevent premature unblocked stops",
    status: "active",
    binding: "manual",
    boundTaskId: null,
    boundAt: "2027-01-01T10:00:00.000Z",
    threadId: ThreadId.make("thread-round50"),
    readable: true,
    criteria: [{ id: "AC-01", text: "Continue unblocked work", checked: false }],
    verify: null,
    tasks: [
      {
        id: "T-01",
        title: "First",
        status: "done",
        criteria: [],
        note: null,
        leased: false,
        changedAt: undefined,
      },
      {
        id: "T-02",
        title: "Second",
        status: "planned",
        criteria: [],
        note: null,
        leased: false,
        changedAt: undefined,
      },
      {
        id: "T-03",
        title: "Third",
        status: "planned",
        criteria: [],
        note: null,
        leased: false,
        changedAt: undefined,
      },
    ],
  } as unknown as ThreadIncrementProgress;
}

describe("decideUnfinishedWorkContinuation (review round 50)", () => {
  it("fails closed on takeover, reschedule, rejection, or wrong-approach follow-up notes and stop-acknowledging replies", () => {
    // Sanity check: a harmless path note still continues when the reply does not hand work back.
    const harmless = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "I renamed the assets folder to media.", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: threeTaskInc(),
      completedRunId: "run-2",
      completedRunTurnItems: [],
      completedAssistantText: "Noted, I will use media/.",
      defersToParent: false,
    });
    expect(harmless?.kind).toBe("increment");

    for (const note of [
      "FYI I am working on the rest",
      "The work is mine now",
      "Note the rest is mine",
      "FYI Elena is taking over this",
      "I moved this to next month",
      "The feature was rejected by the client",
      "The approach is wrong",
    ]) {
      expect(isInformationalNoteFollowupText(note), `not a harmless note: ${note}`).toBe(false);
      for (const turnItems of [[] as const, [{ type: "file_change" as const }]]) {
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
              personMsg("msg-2", note, "2027-01-01T10:05:00.000Z"),
            ],
            subagents: [],
            increment: threeTaskInc(),
            completedRunId: "run-2",
            completedRunTurnItems: turnItems,
            completedAssistantText: "Understood. I will leave the rest to you.",
            defersToParent: false,
          }),
          `should halt on "${note}" (${turnItems.length} items)`,
        ).toBeNull();
      }
    }

    for (const stopNote of [
      "FYI I am working on the rest",
      "The work is mine now",
      "Note the rest is mine",
      "FYI Elena is taking over this",
      "I moved this to next month",
    ]) {
      expect(isStopOrPauseText(stopNote), `explicit handoff/deferral stop: ${stopNote}`).toBe(true);
    }

    // Even after a harmless path note, a reply saying it will leave the remaining work to the user halts.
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
          personMsg("msg-2", "I renamed the assets folder to media.", "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Understood. I will leave the rest to you.",
        defersToParent: false,
      }),
    ).toBeNull();
  });

  it("keeps increment continuation active when an initial brief sets protected-action approval limits", () => {
    for (const [brief, expectsPubHold] of [
      ["Implement increment 2143. Get my approval before any public post.", true],
      ["Implement increment 2143. Get my approval before any payment.", false],
      ["Implement increment 2143. Ask me before you delete anything.", false],
      ["Take increment 2143 end to end. Ask me before spending money.", false],
    ] as const) {
      expect(isStopOrPauseText(brief), `not a whole-work stop: ${brief}`).toBe(false);
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskInc(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
      });
      expect(decision?.kind, `should continue: ${brief}`).toBe("increment");
      expect(decision?.preservesPublicationHold, `pubHold for: ${brief}`).toBe(expectsPubHold);
    }

    // Per-task and non-protected approval gates still halt.
    for (const realGate of [
      "Implement increment 2143. Ask me before you continue.",
      "Implement increment 2143. Show me the design before you build it.",
      "Implement increment 2143. Ask me before you delete anything and stop after T-01.",
    ]) {
      expect(isStopOrPauseText(realGate), `real gate must stop: ${realGate}`).toBe(true);
    }
  });

  it("ignores UI/sample-data descriptions while detecting plain-English unfinished admissions", () => {
    for (const nonAdmission of [
      "Shipped. The progress bar shows 2 tasks remaining until the last one ends.",
      "Done. Tasks are still pending in the sample data.",
    ]) {
      expect(
        detectUnfinishedWorkAdmission(nonAdmission).matched,
        `UI/sample description should not match: ${nonAdmission}`,
      ).toBe(false);
    }

    for (const admission of ["I did not finish the tests.", "Remaining: signup page, tests."]) {
      expect(
        detectUnfinishedWorkAdmission(admission).matched,
        `unfinished admission should match: ${admission}`,
      ).toBe(true);
    }
  });
});
