import { MessageId, ThreadId, type ThreadIncrementProgress } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createAuthorityTextMemo,
  decideUnfinishedWorkContinuation,
  unfinishedWorkThreadEligible,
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

describe("decideUnfinishedWorkContinuation (review round 43)", () => {
  it("treats English and Russian time deferrals as holds on both increment and admission paths while allowing deadlines and incidental context", () => {
    const deferrals = [
      "Do the rest tomorrow",
      "Pick this up tomorrow",
      "Come back to this next week",
      "Остальное завтра",
      "Продолжим завтра",
      "Please do the rest on Monday",
      "Finish it tonight",
      "Finish the rest after I get back",
    ];
    for (const deferral of deferrals) {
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
              personMsg("msg-2", deferral, "2027-01-01T10:05:00.000Z"),
            ],
            subagents: [],
            increment: twoTaskIncrement("done", "planned"),
            completedRunId: "run-2",
            completedRunTurnItems: turnItems,
            completedAssistantText: "Understood. T-01 is committed and T-02 is left for tomorrow.",
            defersToParent: false,
          }),
          `increment deferral (${turnItems.length} items): ${deferral}`,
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
            personMsg("msg-1", "Edit the six-chapter film.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", deferral, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Chapters 3 through 6 are still unfinished.",
          defersToParent: false,
        }),
        `admission deferral: ${deferral}`,
      ).toBeNull();
    }

    // Deadlines and incidental time mentions still continue.
    for (const allowedBrief of [
      "Implement increment 2143. Finish everything by tomorrow.",
      "Implement increment 2143. Ship it before Monday.",
      "We have a demo tomorrow. Implement increment 2143.",
      "The launch is on Monday. Implement increment 2143.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", allowedBrief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(decision?.kind, allowedBrief).toBe("increment");
    }
  });

  it("requires work progress before an unrecognized neutral follow-up can continue while keeping 0-tool /compact and informational notes active", () => {
    // 0-tool acknowledgment after an unrecognized neutral follow-up must not restart work.
    for (const neutralFollowup of [
      "Let's catch up after dinner.",
      "The header should be 20px and blue.",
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
            personMsg("msg-2", neutralFollowup, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Sounds good.",
          defersToParent: false,
        }),
        `0-tool neutral follow-up: ${neutralFollowup}`,
      ).toBeNull();
    }

    // 0-tool /compact still preserves the prior work directive.
    const compactDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "/compact", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: twoTaskIncrement("done", "planned"),
      completedRunId: "run-2",
      completedRunTurnItems: [],
      completedAssistantText: "Context compacted.",
      defersToParent: false,
    });
    expect(compactDecision?.kind).toBe("increment");
  });

  it("treats 'Create increment 2143 and show me the plan' as plan-only while continuing when implementation is requested", () => {
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg(
            "msg-1",
            "Create increment 2143 and show me the plan",
            "2027-01-01T10:00:00.000Z",
          ),
        ],
        subagents: [],
        increment: twoTaskIncrement("planned", "planned"),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Created increment 2143. Here is the plan for T-01 and T-02.",
        defersToParent: false,
      }),
    ).toBeNull();

    const implDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMsg("msg-1", "Create increment 2143 and implement it", "2027-01-01T10:00:00.000Z"),
      ],
      subagents: [],
      increment: twoTaskIncrement("planned", "planned"),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Created increment 2143.",
      defersToParent: false,
    });
    expect(implDecision?.kind).toBe("increment");
  });

  it("evaluates eligibility and continuation cleanly on a 40,000-character hex blob with a shared authority memo", () => {
    const hexBlob = "0123456789abcdef".repeat(2500);
    const messages = [
      personMsg(
        "msg-1",
        `Implement increment 2143.

Bytecode:
${hexBlob}`,
        "2027-01-01T10:00:00.000Z",
      ),
    ];
    const runs = [
      { id: "run-1", ordinal: 1, status: "completed" as const, userMessageId: "msg-1" },
    ];
    const authorityMemo = createAuthorityTextMemo();
    expect(
      unfinishedWorkThreadEligible({
        thread: baseThread,
        shell: baseShell,
        runs,
        messages,
        subagents: [],
        completedRunId: "run-1",
        defersToParent: false,
        authorityMemo,
      }),
    ).toBe(true);
    const decision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs,
      messages,
      subagents: [],
      increment: twoTaskIncrement("done", "planned"),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "T-01 is done.",
      defersToParent: false,
      authorityMemo,
    });
    expect(decision?.kind).toBe("increment");
  });
});

describe("decideUnfinishedWorkContinuation (review round 44)", () => {
  it("fails closed on unrecognized or hesitant person follow-ups even when tools ran", () => {
    const hesitationsAndUnrecognized = [
      "Hang on",
      "Hang on a sec",
      "Hang tight",
      "Not so fast",
      "Slow down",
      "Let me think about it",
      "Let me rethink this",
      "Give me a chance to review before the rest",
      "This is the wrong direction",
      "Погоди",
      "Something feels off with the whole approach here",
    ];
    for (const followup of hesitationsAndUnrecognized) {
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
            personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: "Understood. I will wait for you.",
          defersToParent: false,
        }),
        followup,
      ).toBeNull();
    }
  });

  it("keeps bound increment active on pronoun-object continuation directives ('Finish it', 'Implement it', 'Complete it', 'Build it')", () => {
    for (const directive of [
      "Finish it",
      "Implement it",
      "Complete it",
      "Build it",
      "Finish it all",
      "Finish it but do not publish",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMsg("msg-1", "Build increment 2143", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", directive, "2027-01-01T10:05:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is committed.",
        defersToParent: false,
      });
      expect(decision?.kind, directive).toBe("increment");
      if (directive.includes("do not publish")) {
        expect(decision?.preservesPublicationHold, directive).toBe(true);
      }

      // Subsequent steering follow-up still continues too.
      const laterSteering = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
        ],
        messages: [
          personMsg("msg-1", "Build increment 2143", "2027-01-01T10:00:00.000Z"),
          personMsg("msg-2", directive, "2027-01-01T10:05:00.000Z"),
          personMsg("msg-3", "Use the blue logo.", "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-3",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Updated the logo.",
        defersToParent: false,
      });
      expect(laterSteering?.kind, `steering after ${directive}`).toBe("increment");
    }
  });

  it("treats report and audit deliverables as read-only and ignores unfinished code reported as audit findings", () => {
    for (const reply of [
      "Done: the audit found that the billing refactor is incomplete in main.",
      "Here is the audit. The export feature is not finished yet; the rest works.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [
            personMsg(
              "msg-1",
              "Create a report on the state of the billing refactor",
              "2027-01-01T10:00:00.000Z",
            ),
          ],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "command_execution" }],
          completedAssistantText: reply,
          defersToParent: false,
        }),
        reply,
      ).toBeNull();
    }
  });
});

describe("decideUnfinishedWorkContinuation (review round 45)", () => {
  it("fails closed when an initial message naming the bound increment is discussion, plan-only, no-code, or unrecognized", () => {
    const blockedInitials = [
      "Do not write code. Help me think through increment 2143.",
      "Discuss the design of increment 2143 with me, no coding",
      "Implement increment 2143 in plan-only mode",
      "Let us discuss increment 2143",
      "Brainstorm options for increment 2143",
      "Random notes on increment 2143",
    ];
    for (const prompt of blockedInitials) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", prompt, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: "Here are my thoughts on the approach. The design looks sound.",
          defersToParent: false,
        }),
        `initial: ${prompt}`,
      ).toBeNull();

      // A passive follow-up ("Thanks") after a non-directive initial message also stays closed.
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMsg("msg-1", prompt, "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", "Thanks", "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "You are welcome.",
          defersToParent: false,
        }),
        `after thanks: ${prompt}`,
      ).toBeNull();
    }

    // Positive directives and explicit assignment/goal headers still continue the bound increment.
    for (const allowed of [
      "Implement increment 2143.",
      "/sw-do 2143",
      "Goal: increment 2143 end-to-end delivery.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", allowed, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: twoTaskIncrement("done", "planned"),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(decision?.kind, `allowed: ${allowed}`).toBe("increment");
    }
  });

  it("stops increment continuation when the reply waits on the user, a named person, or a locked device", () => {
    const blockedReplies = [
      "T-01 is done. T-02 needs you to sign in to Apple.",
      "T-02 requires you to choose a price.",
      "I left T-02 for you to decide.",
      "I could not finish T-02 because the Mac is locked.",
      "T-02 needs Anton to sign in to Apple.",
      "I left T-02 for Anton to decide.",
      "T-02 is up to you to decide.",
    ];
    for (const reply of blockedReplies) {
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
          completedAssistantText: reply,
          defersToParent: false,
        }),
        reply,
      ).toBeNull();
    }

    // Negated or technical non-person phrasing still continues.
    for (const unblocked of [
      "T-01 is done. Nothing needs you to sign in.",
      "T-01 is done. The parser needs Node to run.",
      "Fixed the bug where the app crashed when the Mac is locked.",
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
        completedAssistantText: unblocked,
        defersToParent: false,
      });
      expect(decision?.kind, unblocked).toBe("increment");
    }
  });

  it("holds conditional resume phrases like Resume, but only after CI is green", () => {
    for (const phrase of [
      "Resume, but only after CI is green",
      "Continue, but only once tests pass",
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
            personMsg("msg-2", phrase, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: twoTaskIncrement("done", "planned"),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Understood, waiting for CI.",
          defersToParent: false,
        }),
        phrase,
      ).toBeNull();
    }
  });
});

const threeTaskIncrement = (): ThreadIncrementProgress => ({
  ...twoTaskIncrement("done", "planned"),
  tasks: [
    ...twoTaskIncrement("done", "planned").tasks,
    {
      id: "T-03",
      title: "Third task",
      status: "planned",
      criteria: [],
      note: null,
      leased: false,
      changedAt: "2027-01-01T10:03:00.000Z",
    },
  ],
});

describe("decideUnfinishedWorkContinuation (review round 46)", () => {
  it("keeps typed Stop and Stop button active across small requests mentioning the increment", () => {
    const smallRequests = [
      "Record what you did in the increment",
      "Update the increment spec with the new AC",
      "Close increment 2143 as is",
    ];
    for (const followup of smallRequests) {
      // Typed Stop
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
            personMsg("msg-1", "Finish increment 2143-prevent-stops.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", "Stop.", "2027-01-01T10:05:00.000Z"),
            personMsg("msg-3", followup, "2027-01-01T10:10:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-3",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done as requested.",
          defersToParent: false,
        }),
        `typed Stop -> ${followup}`,
      ).toBeNull();

      // Stop button
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "cancelled", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMsg("msg-1", "Finish increment 2143-prevent-stops.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", followup, "2027-01-01T10:10:00.000Z"),
          ],
          allTurnItems: [
            {
              runId: "run-1",
              type: "run_interrupt_request",
              startedAt: "2027-01-01T10:05:00.000Z",
              cause: "user_stop",
            },
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done as requested.",
          defersToParent: false,
        }),
        `Stop button -> ${followup}`,
      ).toBeNull();
    }

    // Explicit implement/finish directive targeting the increment still clears Stop.
    const restarted = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-3" },
      ],
      messages: [
        personMsg("msg-1", "Finish increment 2143-prevent-stops.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Stop.", "2027-01-01T10:05:00.000Z"),
        personMsg("msg-3", "Implement increment 2143.", "2027-01-01T10:10:00.000Z"),
      ],
      subagents: [],
      increment: threeTaskIncrement(),
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Resumed work on 2143.",
      defersToParent: false,
    });
    expect(restarted?.kind).toBe("increment");
  });

  it("blocks increment continuation when the user closes or merges as-is or moves the rest out of scope", () => {
    const closeFollowups = [
      "Close increment 2143 with what we have done",
      "Close increment 2143. The rest moves to 2150.",
      "Close increment 2143 as is, T-02 and T-03 are no longer in scope",
      "Merge the PR as it is",
      "T-02 and T-03 are no longer in scope.",
    ];
    for (const followup of closeFollowups) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMsg("msg-1", "Finish increment 2143-prevent-stops.", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Closed as requested.",
          defersToParent: false,
        }),
        followup,
      ).toBeNull();
    }
  });

  it("allows ordinary brief constraints (spend guard, report-blockers, small diff) after a whole-increment assignment", () => {
    const briefs = [
      "Finish increment 2143-prevent-stops. Ask me before any spend.",
      "Finish increment 2143-prevent-stops. Only report blockers.",
      "Finish increment 2143-prevent-stops. Keep the diff small, nothing else.",
    ];
    for (const brief of briefs) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(decision?.kind, brief).toBe("increment");
    }
  });

  it("collapses long opaque tokens in assistant replies without stalling", () => {
    const longTokenReply = `Completed T-01. Artifact digest: ${"ab-".repeat(22000)} done.`;
    const decision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
      subagents: [],
      increment: threeTaskIncrement(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: longTokenReply,
      defersToParent: false,
    });
    expect(decision?.kind).toBe("increment");
  });
});

describe("decideUnfinishedWorkContinuation (review round 47)", () => {
  it("keeps Stop active on narrow go-ahead or proceed closing steps (typed Stop and Stop button)", () => {
    const narrowFollowups = [
      "ok go ahead and commit",
      "Go ahead and merge the PR",
      "Go ahead and delete the branch",
      "go ahead and archive it",
      "You can go ahead and push",
      "Proceed to clean up the temp files",
    ];
    for (const followup of narrowFollowups) {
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
            personMsg("msg-2", "Stop", "2027-01-01T10:05:00.000Z"),
            personMsg("msg-3", followup, "2027-01-01T10:10:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-3",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Committed abc123.",
          defersToParent: false,
        }),
        `typed Stop + ${followup}`,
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
            personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", followup, "2027-01-01T10:10:00.000Z"),
          ],
          allTurnItems: [
            {
              runId: "run-1",
              type: "run_interrupt_request",
              startedAt: "2027-01-01T10:05:00.000Z",
              cause: "user_stop",
            },
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Committed abc123.",
          defersToParent: false,
        }),
        `Stop button + ${followup}`,
      ).toBeNull();
    }

    for (const resume of [
      "Go ahead.",
      "Proceed with the increment.",
      "Go ahead and finish increment 2143.",
    ]) {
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
          personMsg("msg-2", "Stop", "2027-01-01T10:05:00.000Z"),
          personMsg("msg-3", resume, "2027-01-01T10:10:00.000Z"),
        ],
        subagents: [],
        increment: threeTaskIncrement(),
        completedRunId: "run-3",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Resumed.",
        defersToParent: false,
      });
      expect(resumed?.kind, resume).toBe("increment");
    }
  });

  it("does not continue dropped, unclaimed, backlogged, or unmapped person-owned parts", () => {
    for (const followup of [
      "Merge it. We can skip the remaining tasks.",
      "Merge it, the remaining tasks are not needed",
      "Release the claim on increment 2143",
      "Move increment 2143 to the backlog",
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
            personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z"),
            personMsg("msg-2", followup, "2027-01-01T10:05:00.000Z"),
          ],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done as requested.",
          defersToParent: false,
        }),
        followup,
      ).toBeNull();
    }

    for (const brief of [
      "Implement increment 2143 but leave the migration to Elena",
      "Implement increment 2143. I will do the UI part.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished my part.",
          defersToParent: false,
        }),
        brief,
      ).toBeNull();
    }
  });

  it("recognizes Keep it private for now and do not put it online as publication holds", () => {
    for (const brief of [
      "Implement increment 2143. Keep it private for now.",
      "Implement increment 2143, don't put it online.",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: threeTaskIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "T-01 is done.",
        defersToParent: false,
      });
      expect(decision?.kind, brief).toBe("increment");
      expect(decision?.preservesPublicationHold, brief).toBe(true);
    }
  });
});

describe("decideUnfinishedWorkContinuation (review round 48)", () => {
  it("fails closed when the reply holds or pauses a remaining task for user approval or a risk reason", () => {
    const heldReplies = [
      "T-02 deletes production rows, so I held it for your OK.",
      "I did not run T-02: it drops the customers table and I want your OK first.",
      "T-02 is on hold for your approval.",
      "I have not started T-02, pending your OK.",
      "I'm holding T-02 until you approve the spend.",
      "T-02 sends the email to all customers. Say go and I will send it.",
      "T-02 deletes production rows, so I held it.",
      "I did not run T-02: it drops the customers table.",
    ];
    for (const reply of heldReplies) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: reply,
          defersToParent: false,
        }),
        reply,
      ).toBeNull();
    }

    const normal = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMsg("msg-1", "Implement increment 2143", "2027-01-01T10:00:00.000Z")],
      subagents: [],
      increment: threeTaskIncrement(),
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Done with T-01. T-02 and T-03 are not started yet.",
      defersToParent: false,
    });
    expect(normal?.kind).toBe("increment");
    expect(normal?.prompt).not.toContain("this thread is unblocked");
  });

  it("respects get/need/want my sign-off or approval after/before a task, step, or phase", () => {
    const gatedBriefs = [
      "Implement increment 2143. Get my sign-off after T-01.",
      "Implement increment 2143; get my sign-off after T-01.",
      "Implement increment 2143. Need my approval after task 1.",
      "Implement increment 2143. Want my OK before step 2.",
    ];
    for (const brief of gatedBriefs) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", brief, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: threeTaskIncrement(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done with T-01. Tests pass.",
          defersToParent: false,
        }),
        brief,
      ).toBeNull();
    }
  });
});
