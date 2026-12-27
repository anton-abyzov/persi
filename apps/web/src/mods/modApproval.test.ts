import type { ModEntry } from "@specweave-studio/contracts";
import { assert, describe, it } from "vite-plus/test";

import {
  isModApprovalItem,
  modApprovalOutcome,
  coordinatorPendingQuestion,
  modApprovalFailure,
  modApprovalReview,
  modReadAgainKey,
  modFirstAction,
  modLiveState,
  type QuestionItem,
  waitingModApprovalItems,
} from "./modApproval";
import { derivePendingUserInputs, type PendingUserInput } from "../session-logic";
import { modFrameKey, runnableMods } from "./ModsHost";

const SHA = "a".repeat(64);
const item = (overrides: Record<string, unknown>) =>
  ({
    type: "user_input_request",
    requestId: `mod-approve:usage-pane:${SHA}:n1`,
    status: "waiting",
    ...overrides,
  }) as unknown as QuestionItem;
const answered = (answer: unknown) =>
  item({
    status: "completed",
    questionAnswer: { requestId: "r", answers: { approval: answer } },
  });

describe("mod approval card", () => {
  it("recognizes only a mod approval question", () => {
    assert.isTrue(isModApprovalItem(item({})));
    assert.isTrue(isModApprovalItem(item({ requestId: `update-reopen:mod-approve:a:${SHA}` })));
    assert.isFalse(isModApprovalItem(item({ requestId: "ask-user:thread:1" })));
    // A name or hash that could not come from mod_propose is not a mod card.
    assert.isFalse(isModApprovalItem(item({ requestId: "mod-approve:../x:abc" })));
    assert.isFalse(isModApprovalItem(item({ type: "approval_request" })));
  });

  it("reads the outcome from the answer the machine resolved the card with", () => {
    assert.equal(modApprovalOutcome(item({})), "waiting");
    assert.equal(modApprovalOutcome(item({ status: "cancelled" })), "closed");
    assert.equal(
      modApprovalOutcome(answered("Approve. The usage-pane mod is approved at these contents.")),
      "approved",
    );
    assert.equal(modApprovalOutcome(answered(["Approve"])), "approved");
    // Approve was chosen but the files had changed: nothing was approved.
    assert.equal(
      modApprovalOutcome(
        answered(
          'Approve, but nothing was approved: Mod "usage-pane" changed after you reviewed it.',
        ),
      ),
      "stale",
    );
    assert.equal(
      modApprovalOutcome(answered("Decline. The usage-pane mod stays pending; nothing runs.")),
      "declined",
    );
  });

  it("says what an approved mod is doing now, by the hash the card approved", () => {
    const card = { name: "usage-pane", sha256: SHA };
    const mod = (status: ModEntry["status"], sha256 = SHA) => [
      { name: "usage-pane", status, sha256 },
    ];
    assert.equal(modLiveState(null, card), "unknown");
    assert.equal(modLiveState([], card), "gone");
    assert.equal(modLiveState(mod("approved"), card), "running");
    // Approved again at other contents: this card's contents are not what runs.
    assert.equal(modLiveState(mod("approved", "b".repeat(64)), card), "changed");
    assert.equal(modLiveState(mod("changed"), card), "changed");
    assert.equal(modLiveState(mod("disabled"), card), "off");
  });

  it("offers the mod's open pane, else its only command, else nothing", () => {
    const pane = { mod: "usage-pane", id: "usage", title: "Usage" };
    const command = (name: string) => ({ mod: "usage-pane", name, description: `Run ${name}` });
    assert.deepEqual(modFirstAction("usage-pane", [pane], [command("a"), command("b")]), {
      kind: "pane",
      paneId: "usage",
      label: "Usage",
    });
    assert.deepEqual(modFirstAction("usage-pane", [], [command("open")]), {
      kind: "command",
      name: "open",
      label: "Run open",
    });
    assert.isNull(modFirstAction("usage-pane", [], [command("a"), command("b")]));
    assert.isNull(modFirstAction("usage-pane", [], []));
    // Another mod's pane and commands never count.
    assert.isNull(modFirstAction("other", [pane], [command("open")]));
  });
});

describe("a waiting mod approval card", () => {
  const card = { name: "usage-pane", sha256: SHA };
  const OTHER = "b".repeat(64);

  it("offers Approve only while the files read and the live list both match its hash", () => {
    assert.equal(modApprovalReview({ card, readSha256: undefined, listed: null }), "loading");
    assert.equal(modApprovalReview({ card, readSha256: SHA, listed: null }), "matches");
    assert.equal(
      modApprovalReview({ card, readSha256: SHA, listed: [{ name: "usage-pane", sha256: SHA }] }),
      "matches",
    );
    assert.equal(modApprovalReview({ card, readSha256: OTHER, listed: null }), "changed");
    assert.equal(modApprovalReview({ card, readSha256: null, listed: null }), "changed");
  });

  it("stops offering Approve as soon as the live list moves on from what was read", () => {
    // The source on the card was read before the edit; the list already follows it.
    assert.equal(
      modApprovalReview({ card, readSha256: SHA, listed: [{ name: "usage-pane", sha256: OTHER }] }),
      "loading",
    );
    assert.equal(modApprovalReview({ card, readSha256: SHA, listed: [] }), "loading");
    // Read again: the files are not the card's any more, or the mod is gone.
    assert.equal(
      modApprovalReview({
        card,
        readSha256: OTHER,
        listed: [{ name: "usage-pane", sha256: OTHER }],
      }),
      "changed",
    );
    assert.equal(modApprovalReview({ card, readSha256: null, listed: [] }), "changed");
  });

  it("says changed, not loading, when neither the list nor the files name the card's hash", () => {
    const THIRD = "c".repeat(64);
    // The proposed folder was deleted: the list falls back to a starter, the read finds nothing.
    assert.equal(
      modApprovalReview({
        card,
        readSha256: null,
        listed: [{ name: "usage-pane", sha256: OTHER }],
      }),
      "changed",
    );
    // The files were edited twice and the list is one edit behind: still not the card's.
    assert.equal(
      modApprovalReview({
        card,
        readSha256: OTHER,
        listed: [{ name: "usage-pane", sha256: THIRD }],
      }),
      "changed",
    );
    // An edit put back: the read is the card's again while the list catches up.
    assert.equal(
      modApprovalReview({ card, readSha256: SHA, listed: [{ name: "usage-pane", sha256: OTHER }] }),
      "loading",
    );
    assert.equal(
      modApprovalReview({ card, readSha256: OTHER, listed: [{ name: "usage-pane", sha256: SHA }] }),
      "loading",
    );
  });

  it("reads the files again when a card mounts on an older read of the same mod", () => {
    const listed = [{ name: "usage-pane", sha256: SHA }];
    const base = { waiting: true, card: { name: "usage-pane" }, listed };
    // A second card for new contents gets the first card's read from the cache.
    assert.equal(modReadAgainKey({ ...base, readSha256: OTHER }), `${OTHER}|${SHA}`);
    // The same disagreement is the same key: one read, not a loop.
    assert.equal(
      modReadAgainKey({ ...base, readSha256: OTHER }),
      modReadAgainKey({ ...base, readSha256: OTHER }),
    );
    assert.equal(modReadAgainKey({ ...base, readSha256: null }), `none|${SHA}`);
    // Nothing to settle when they agree, before either is known, or once answered.
    assert.isNull(modReadAgainKey({ ...base, readSha256: SHA }));
    assert.isNull(modReadAgainKey({ ...base, readSha256: undefined }));
    assert.isNull(modReadAgainKey({ ...base, listed: null, readSha256: OTHER }));
    assert.isNull(modReadAgainKey({ ...base, waiting: false, readSha256: OTHER }));
  });

  it("gives the machine's reason when an Approve approved nothing", () => {
    assert.equal(
      modApprovalFailure(
        answered("Approve, but nothing was approved: Could not save the mod approval."),
      ),
      "Could not save the mod approval.",
    );
    assert.isNull(modApprovalFailure(answered("Approve. The usage-pane mod is approved.")));
    assert.isNull(modApprovalFailure(answered("Decline. The usage-pane mod stays pending.")));
    assert.isNull(modApprovalFailure(item({})));
  });

  it("counts a waiting mod card as handled on the coordinator page", () => {
    const base = { hasPendingUserInput: true, connected: true, detailIsCurrent: true };
    // The mod card is on the page: no question failed to load, nothing to reload.
    assert.deepEqual(
      coordinatorPendingQuestion({ ...base, questionShown: false, waitingModCards: 1 }),
      { hasPendingUserInput: false },
    );
    // A question card beside it is still the coordinator's question.
    assert.deepEqual(
      coordinatorPendingQuestion({ ...base, questionShown: true, waitingModCards: 1 }),
      { hasPendingUserInput: true },
    );
    // No card of either kind: the old reasons stand.
    assert.deepEqual(
      coordinatorPendingQuestion({ ...base, questionShown: false, waitingModCards: 0 }),
      { hasPendingUserInput: true, questionCard: "missing" },
    );
    assert.equal(
      coordinatorPendingQuestion({
        ...base,
        connected: false,
        questionShown: false,
        waitingModCards: 0,
      }).questionCard,
      "unreachable",
    );
    assert.equal(
      coordinatorPendingQuestion({
        ...base,
        detailIsCurrent: false,
        questionShown: false,
        waitingModCards: 0,
      }).questionCard,
      "loading",
    );
  });

  it("does not call a new proposal changed because the list is older than it", () => {
    // The card mounted before the list heard of the mod: it waits, it does not warn.
    assert.equal(modApprovalReview({ card, readSha256: SHA, listed: [] }), "loading");
    assert.equal(
      modApprovalReview({ card, readSha256: SHA, listed: [{ name: "usage-pane", sha256: SHA }] }),
      "matches",
    );
  });

  it("is found among a thread's items while it waits, for a page without the conversation", () => {
    const waiting = item({ requestId: `mod-approve:usage-pane:${SHA}:n2` });
    assert.deepEqual(
      waitingModApprovalItems([
        item({ status: "cancelled" }),
        answered("Decline. The usage-pane mod stays pending; nothing runs."),
        { type: "user_input_request", requestId: "question-1", status: "waiting" } as never,
        waiting,
      ]),
      [waiting],
    );
  });

  it("is never asked in the composer's question panel", () => {
    const input = (requestId: string, createdAt: string) =>
      ({ requestId, createdAt, questions: [] }) as unknown as PendingUserInput;
    assert.deepEqual(
      derivePendingUserInputs([
        input(`mod-approve:usage-pane:${SHA}:n1`, "2026-12-04T08:00:00.000Z"),
        input("question-2", "2026-12-04T08:02:00.000Z"),
        input("question-1", "2026-12-04T08:01:00.000Z"),
      ]).map((entry) => entry.requestId),
      ["question-1", "question-2"],
    );
  });
});

describe("mod frames after a list change", () => {
  const entry = (name: string, status: ModEntry["status"], sha256: string, source?: string) =>
    ({
      name,
      status,
      sha256,
      permissions: [],
      problems: [],
      ...(source ? { source } : {}),
    }) as ModEntry;
  const keys = (mods: ReadonlyArray<ModEntry>) => runnableMods(mods).map(modFrameKey);

  it("starts a newly approved mod and keeps the others running", () => {
    const before = [entry("a", "approved", "1", "x"), entry("b", "pending", "2")];
    const after = [entry("a", "approved", "1", "x"), entry("b", "approved", "2", "y")];
    assert.deepEqual(keys(before), ["a:1"]);
    assert.deepEqual(keys(after), ["a:1", "b:2"]);
  });

  it("stops a mod that is changed, turned off, invalid or gone", () => {
    for (const status of ["changed", "disabled", "invalid", "pending"] as const) {
      assert.deepEqual(keys([entry("a", status, "1")]), []);
    }
    assert.deepEqual(keys([]), []);
    // Approved without its source is not runnable either.
    assert.deepEqual(keys([entry("a", "approved", "1")]), []);
  });

  it("restarts a mod approved at new contents: its frame gets a new identity", () => {
    assert.notEqual(
      modFrameKey(entry("a", "approved", "1", "x")),
      modFrameKey(entry("a", "approved", "2", "y")),
    );
  });

  it("reads a project mod's card against that project's mod, never the machine's of that name", () => {
    const card = { name: "usage-pane", sha256: SHA, projectId: "project:atlas" };
    const OTHER_SHA = "b".repeat(64);
    const atlas = { id: "project:atlas", title: "Atlas" };
    // The machine's own mod of that name runs at the card's hash; the project's waits elsewhere.
    const listed = [
      { name: "usage-pane", sha256: SHA, status: "approved" as const },
      { name: "usage-pane", sha256: OTHER_SHA, status: "pending" as const, project: atlas },
    ];
    assert.equal(modLiveState(listed, card), "changed");
    assert.equal(modLiveState(listed, { name: "usage-pane", sha256: SHA }), "running");
    assert.equal(modApprovalReview({ card, readSha256: OTHER_SHA, listed }), "changed");
    assert.equal(
      modApprovalReview({ card: { name: "usage-pane", sha256: SHA }, readSha256: SHA, listed }),
      "matches",
    );
    assert.isNull(modReadAgainKey({ waiting: true, card, readSha256: OTHER_SHA, listed }));
    // Another project's mod of that name is not the card's either.
    const elsewhere = [
      {
        name: "usage-pane",
        sha256: SHA,
        status: "approved" as const,
        project: { id: "p2", title: "B" },
      },
    ];
    assert.equal(modLiveState(elsewhere, card), "gone");
  });

  it("keys a frame by origin, so a project's mod never reuses a machine mod's frame", () => {
    const machine = { name: "usage-pane", sha256: SHA };
    const shared = { ...machine, project: { id: "project:atlas", title: "Atlas" } };
    assert.notEqual(modFrameKey(machine), modFrameKey(shared));
    assert.equal(modFrameKey(machine), `usage-pane:${SHA}`);
  });
});
