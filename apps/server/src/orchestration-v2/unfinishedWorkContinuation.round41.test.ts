import { MessageId, ThreadId, type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideUnfinishedWorkContinuation,
  type UnfinishedWorkShellSlice,
  type UnfinishedWorkThreadSlice,
} from "./unfinishedWorkContinuation.ts";

const baseThread: UnfinishedWorkThreadSlice = {
  id: "thread-round41",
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

const personMsg = (id: string, text: string, createdAt: string) => ({
  id: MessageId.make(id),
  createdBy: "user" as const,
  creationSource: "web" as const,
  scheduledTaskId: undefined,
  senderThreadId: undefined,
  peerMessage: undefined,
  text,
  createdAt,
});

function twoTaskIncrement(
  t1Status: "done" | "planned",
  t2Status: "done" | "planned",
): ThreadIncrementProgress {
  return {
    incrementId: "2143-prevent-premature-unblocked-stops",
    incrementPath: ".specweave/increments/2143-prevent-premature-unblocked-stops",
    specPath: ".specweave/increments/2143-prevent-premature-unblocked-stops/spec.md",
    title: "Prevent premature unblocked stops",
    status: "active",
    binding: "manual",
    boundTaskId: null,
    boundAt: "2027-01-01T10:00:00.000Z",
    threadId: ThreadId.make("thread-round41"),
    readable: true,
    criteria: [{ id: "AC-01", text: "Continue unblocked work", met: false }],
    verify: null,
    tasks: [
      {
        id: "T-01",
        title: "First task",
        status: t1Status,
        criteria: [],
        note: null,
        leased: false,
        changedAt: "2027-01-01T10:01:00.000Z",
      },
      {
        id: "T-02",
        title: "Second task",
        status: t2Status,
        criteria: [],
        note: null,
        leased: false,
        changedAt: "2027-01-01T10:02:00.000Z",
      },
    ],
  };
}

describe("decideUnfinishedWorkContinuation (review round 41)", () => {
  it("does not restart a stopped bound increment through the admission path", () => {
    for (const stopText of ["Stop.", "Stop working on increment 2143."]) {
      for (const replyText of [
        "The login bug is fixed. T-02 is still pending.",
        "The login bug is fixed, and increment 2143 remains unfinished.",
        "The login bug is fixed. The increment still has remaining tasks.",
      ]) {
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
              personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
              personMsg("msg-2", stopText, "2027-01-01T10:05:00.000Z"),
              personMsg("msg-3", "Fix the login bug on the site", "2027-01-01T10:10:00.000Z"),
            ],
            subagents: [],
            increment: twoTaskIncrement("done", "planned"),
            completedRunId: "run-3",
            completedRunTurnItems: [{ type: "file_change" }],
            completedAssistantText: replyText,
            defersToParent: false,
          }),
          `${stopText} -> ${replyText}`,
        ).toBeNull();
      }
    }

    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", "Fix the login bug on the site", "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        allTurnItems: [
          {
            type: "run_interrupt_request",
            runId: "run-1",
            cause: "user",
            startedAt: "2027-01-01T10:05:00.000Z",
            updatedAt: "2027-01-01T10:05:00.000Z",
          },
        ],
        completedAssistantText: "The login bug is fixed. T-02 is still pending.",
        defersToParent: false,
      }),
    ).toBeNull();

    for (const genuineUnfinished of [
      "The login bug fix is not finished yet; I still need to fix the Safari redirect.",
      "The login bug is still unfinished; T-02 is still pending.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", "Stop.", "2027-01-01T10:05:00.000Z"),
          personMsg("msg-3", "Fix the login bug on the site", "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-3",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: genuineUnfinished,
        defersToParent: false,
      });
      expect(decision?.kind, genuineUnfinished).toBe("admission");
    }
  });

  it("excludes per-task approval gates ('only after I approve', 'only when I say so', 'needs Elena's sign-off')", () => {
    for (const brief of [
      "Implement increment 2143. Start T-02 only after I approve the design.",
      "Implement increment 2143. Begin T-02 only when I say so.",
      "Implement increment 2143. Only start T-02 after I approve the design.",
      "Implement increment 2143. T-02 needs Elena's sign-off first.",
      "Implement increment 2143. Wait for my approval before starting T-02.",
    ]) {
      for (const reply of [
        "T-01 is done and verified.",
        "T-01 is done. T-02 has not started: the design is not approved.",
      ]) {
        expect(
          decideUnfinishedWorkContinuation({
            thread: baseThread,
            shell: baseShell,
            runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
            messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
            subagents: [],
            increment: twoTaskIncrement("done", "planned"),
            completedRunId: "run-1",
            completedRunTurnItems: [{ type: "file_change" }],
            completedAssistantText: reply,
            defersToParent: false,
          }),
          `${brief} | ${reply}`,
        ).toBeNull();
      }
    }

    const t1Only = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Start T-02 only after I approve the design.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: twoTaskIncrement("planned", "planned"),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Started exploring the repo.",
      defersToParent: false,
    });
    expect(t1Only?.kind).toBe("increment");
    if (t1Only?.kind === "increment") {
      expect(t1Only.remainingTaskIds).toEqual(["T-01"]);
    }

    const taskDep = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg(
          "msg-1",
          "Implement increment 2143. Start T-02 only after T-01 is done.",
          "2027-01-01T10:00:00.000Z",
        ),
      ],
      subagents: [],
      increment: twoTaskIncrement("done", "planned"),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "T-01 is done and verified.",
      defersToParent: false,
    });
    expect(taskDep?.kind).toBe("increment");
    if (taskDep?.kind === "increment") {
      expect(taskDep.remainingTaskIds).toEqual(["T-02"]);
    }
  });

  it("does not turn ordinary informational notes into a stop while keeping prior stops held", () => {
    for (const note of [
      "I renamed the assets folder to media.",
      "The logo file is in media/logo.png",
      "FYI: the staging URL is https://staging.example.com.",
    ]) {
      for (const turnItems of [[{ type: "file_change" as const }], [] as const]) {
        const decision = decideUnfinishedWorkContinuation({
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
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-2",
          completedRunTurnItems: turnItems,
          completedAssistantText: "Noted, I will use media/logo.png.",
          defersToParent: false,
        });
        expect(decision?.kind, `${note} (${turnItems.length} items)`).toBe("increment");
      }
    }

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
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", "Put a pin in this", "2027-01-01T10:05:00.000Z"),
          personMsg("msg-3", "I renamed the assets folder to media.", "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-3",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Noted.",
        defersToParent: false,
      }),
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
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg(
            "msg-2",
            "I renamed the assets folder to media. Put a pin in this.",
            "2027-01-01T10:05:00.000Z",
          ),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Noted.",
        defersToParent: false,
      }),
    ).toBeNull();
  });
});

describe("decideUnfinishedWorkContinuation (review round 42)", () => {
  it("continues when the worker only asks permission to continue assigned work, while stopping on real decisions", () => {
    for (const reply of [
      "T-01 is done. Want me to continue with T-02?",
      "T-01 is done. Should I go on?",
      "T-01 is done. Should I proceed with the remaining tasks?",
      "T-01 is done. Would you like me to move on to T-02?",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: reply,
        defersToParent: false,
      });
      expect(decision?.kind, reply).toBe("increment");
      if (decision?.kind === "increment") {
        expect(decision.remainingTaskIds, reply).toEqual(["T-02"]);
      }
    }

    const admissionWithPermissionQuestion = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMsg("msg-1", "Fix the login bug.", "2027-01-01T10:00:00.000Z")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "The login bug fix is not finished yet. Want me to continue?",
      defersToParent: false,
    });
    expect(admissionWithPermissionQuestion?.kind).toBe("admission");

    for (const realQuestion of [
      "T-01 is done. Should I use Stripe or Paddle for T-02?",
      "T-01 is done. Should I deploy to production now?",
      "T-01 is done. Should I publish the release?",
      "T-01 is done. Do you approve this design?",
      "T-01 is done. Which approach do you prefer?",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: realQuestion,
          defersToParent: false,
        }),
        realQuestion,
      ).toBeNull();
    }
  });

  it("skips provider commands and treats ordinary neutral follow-ups as non-stopping while keeping prior stops held", () => {
    for (const followup of [
      "/compact",
      "The header should be 20px and blue.",
      "The save button on the settings page does nothing when I click it.",
    ]) {
      // Admission path immediately after the follow-up.
      const direct = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Build the settings page.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "The page is not finished yet.",
        defersToParent: false,
      });
      expect(direct?.kind, `direct admission after: ${followup}`).toBe("admission");

      // Subsequent steering message after the follow-up still continues too.
      const afterSteering = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
        ],
        messages: [
          personMsg("msg-1", "Build the settings page.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
          personMsg("msg-3", "Keep the sidebar as it is.", "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        completedRunId: "run-3",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "The page is not finished yet.",
        defersToParent: false,
      });
      expect(afterSteering?.kind, `steering after: ${followup}`).toBe("admission");

      // Bound increment path also stays active.
      const incDecision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(incDecision?.kind, `increment after: ${followup}`).toBe("increment");
    }

    // Prior stop stays held across /compact or neutral follow-ups.
    for (const afterStop of ["/compact", "The header should be 20px and blue."]) {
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
            personMsg("msg-1", "Build the settings page.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", "Put a pin in this", "2027-01-01T10:05:00.000Z"),
            personMsg("msg-3", afterStop, "2027-01-01T10:10:00.000Z"),
          ],
          subagents: [],
          completedRunId: "run-3",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "The page is not finished yet.",
          defersToParent: false,
        }),
        `prior stop held after: ${afterStop}`,
      ).toBeNull();
    }
  });

  it("does not restart finished work on scheduled releases, tasks for another named person, or known limitations", () => {
    for (const finishedReply of [
      "Merged. The release is not yet complete; it ships at 17:07 UTC.",
      "Shipped. Two tasks remain for Elena.",
      "The bug is fixed and merged. Known limitation: dark mode is not yet done.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Fix the login bug.", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: finishedReply,
          defersToParent: false,
        }),
        finishedReply,
      ).toBeNull();
    }

    for (const stillUnfinished of [
      "Started fixing the login bug. Two tasks remain for Phase 2.",
      "The login bug fix is not finished yet; I still need to fix the Safari redirect.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Fix the login bug.", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: stillUnfinished,
          defersToParent: false,
        })?.kind,
        stillUnfinished,
      ).toBe("admission");
    }
  });
});
