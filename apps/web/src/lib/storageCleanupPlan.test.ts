import {
  EnvironmentId,
  type StorageCleanupFreed,
  type StorageCleanupPlan,
  type StorageCleanupRunResult,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeStorageCleanupFreed,
  describeStorageCleanupReason,
  noteStorageCleanupRunFreed,
  pickStorageCleanupFreed,
  readStorageCleanupRunFreed,
  storageCleanupPlanFailure,
} from "./storageCleanupPlan";

const SENTENCES = {
  merged: "Its pull request merged.",
  closed: "Its pull request closed and every commit is on the remote.",
  resolved: "Its chats are resolved or archived and everything is pushed.",
  deleted: "Its chat was deleted.",
  inactive: "Its chats are resolved or archived and it has been inactive.",
  unchanged: "Its branch has no commits of its own.",
  "interrupted-downloads": "Leftover files of stopped downloads.",
  running: "Work in it has not finished.",
  open: "A chat that is still open works in it or near it.",
  recent: "It was used less than 2 days ago.",
  changes: "It has uncommitted changes.",
  untracked: "It has files Git does not track.",
  unpushed: "It has commits that exist only on this machine.",
  stash: "A stash was made on its branch.",
  "ignored-files":
    "It has ignored files outside verified build outputs (dist, dist-electron, .astro, .build, .generated, plugins/*/lib, *.tsbuildinfo) that may hold data.",
  media: "It holds more media than is copied automatically.",
  "in-use": "Something is working in it, or it is locked.",
  "broken-registration": "Its Git registration is broken. Check it by hand.",
  "nested-work": "Another repository or hidden changes sit inside it.",
  "no-rule": "No cleanup rule covers it.",
  unknown: "It could not be fully checked, so it is kept.",
} as const;

const plan = (
  items: ReadonlyArray<Pick<StorageCleanupPlan["items"][number], "action" | "path">>,
  removableBytes = 0,
): StorageCleanupPlan => ({
  checkedAt: "2026-11-16T12:00:00.000Z",
  items: items.map((item) => ({
    kind: "worktree",
    reason: item.action === "remove" ? "merged" : "open",
    detail: null,
    bytes: null,
    threadId: null,
    threadTitle: null,
    threadCount: 1,
    ...item,
  })),
  removableBytes,
  complete: true,
});

describe("storageCleanupReasonSentence", () => {
  it("leaves out a detail that only repeats the sentence", () => {
    // The server's details for these say what the sentence already says.
    for (const [reason, detail] of [
      ["merged", "Its pull request merged."],
      ["closed", "Its pull request closed and every commit is on the remote."],
      ["deleted", "Its chat was deleted."],
      ["unchanged", "No commits of its own."],
      ["no-rule", "No cleanup rule that is switched on covers it."],
      ["unknown", "It could not be checked."],
      ["unknown", "It could not be fully checked."],
    ] as const) {
      expect(describeStorageCleanupReason({ reason, detail }), detail).toBe(SENTENCES[reason]);
    }
    // Translated, the English detail would otherwise follow its own translation.
    expect(
      describeStorageCleanupReason(
        { reason: "deleted", detail: "Its chat was deleted." },
        (english) => `[${english}]`,
      ),
    ).toBe("[Its chat was deleted.]");
    // A detail that adds a fact stays.
    expect(
      describeStorageCleanupReason({
        reason: "unknown",
        detail: "It is reached through a symbolic link.",
      }),
    ).toBe(
      "It could not be fully checked, so it is kept. (It is reached through a symbolic link.)",
    );
  });

  it("shows a Git removal failure's detail alone, untranslated", () => {
    const detail =
      "Git could not remove it: fatal: 'app/1370' contains modified or untracked files. Open files: node (4512).";
    expect(describeStorageCleanupReason({ reason: "unknown", detail })).toBe(detail);
    const bracket = (english: string) => `[${english}]`;
    expect(
      describeStorageCleanupReason({ reason: "unknown", detail: `  ${detail}\n` }, bracket),
    ).toBe(detail);
    // Only for reason "unknown": another reason keeps its sentence.
    expect(describeStorageCleanupReason({ reason: "in-use", detail })).toBe(
      `Something is working in it, or it is locked. (${detail})`,
    );
  });
});

describe("plan helpers", () => {
  it("tells a check that could not finish from one with nothing to remove", () => {
    expect(storageCleanupPlanFailure(plan([]))).toBeNull();
    expect(storageCleanupPlanFailure({ ...plan([]), complete: false })).toEqual({ reason: null });
    // Items with some sizes missing are a real answer, only with lower-bound totals.
    expect(
      storageCleanupPlanFailure({ ...plan([{ action: "keep", path: "/a" }]), complete: false }),
    ).toBeNull();
    // The server's reason is shown whenever it sends one, even next to download rows.
    const failed = {
      ...plan([{ action: "remove", path: "/a" }]),
      complete: false,
      failed: "The chat list could not be read.",
    };
    expect(storageCleanupPlanFailure(failed)).toEqual({
      reason: "The chat list could not be read.",
    });
    const noReason = { ...plan([]), complete: false, failed: null };
    expect(storageCleanupPlanFailure(noReason)).toEqual({ reason: null });
  });
});

describe("describeStorageCleanupFreed", () => {
  const freed = (
    apparentBytes: number,
    removed: number,
    unmeasured: number,
  ): StorageCleanupFreed => ({
    days: 30,
    apparentBytes,
    removed,
    unmeasured,
    rules: [],
  });
  const NOTE =
    " This is the apparent size: copies that share disk space count in full, so the disk gained less.";

  it("claims nothing when the server sent nothing, and says so when nothing was removed", () => {
    expect(describeStorageCleanupFreed(undefined)).toBeNull();
    // A total this build could not read.
    expect(describeStorageCleanupFreed(null)).toBeNull();
    expect(describeStorageCleanupFreed(freed(0, 0, 0))).toBe(
      "Cleanup removed nothing in the last 30 days.",
    );
  });

  it("labels a size as apparent, a lower bound when some items were unmeasured, and absent when none were measured", () => {
    expect(describeStorageCleanupFreed(freed(2_400_000_000, 5, 0))).toBe(
      `Cleanup removed 2.4 GB in the last 30 days, 5 items.${NOTE}`,
    );
    expect(describeStorageCleanupFreed(freed(2_400_000_000, 5, 2))).toBe(
      `Cleanup removed at least 2.4 GB in the last 30 days, 5 items. Some sizes could not be measured.${NOTE}`,
    );
    expect(describeStorageCleanupFreed(freed(0, 3, 3))).toBe(
      "Cleanup removed 3 items in the last 30 days. Their sizes could not be measured.",
    );
  });
});

describe("pickStorageCleanupFreed", () => {
  const total = (apparentBytes: number): StorageCleanupFreed => ({
    days: 30,
    apparentBytes,
    removed: 1,
    unmeasured: 0,
    rules: [],
  });
  const usage = { checkedAt: "2026-11-20T06:00:00.000Z", cleanupFreed: total(0) };

  it("shows a run's total until the next measurement, which carries the run itself", () => {
    const run = { freed: total(12_000_000_000), measurementCheckedAt: usage.checkedAt };
    expect(pickStorageCleanupFreed(usage, run)).toEqual(total(12_000_000_000));
    expect(
      pickStorageCleanupFreed({ ...usage, checkedAt: "2026-11-20T12:00:00.000Z" }, run),
    ).toEqual(total(0));
    expect(pickStorageCleanupFreed(usage, undefined)).toEqual(total(0));
  });

  it("notes a run's total only when the server sent one", () => {
    const environmentId = EnvironmentId.make("machine-a");
    const result = (freed?: StorageCleanupFreed) =>
      ({
        removed: [],
        removedBytes: 0,
        plan: {} as StorageCleanupPlan,
        ...(freed === undefined ? {} : { freed }),
      }) satisfies StorageCleanupRunResult;
    expect(readStorageCleanupRunFreed(environmentId)).toBeUndefined();
    noteStorageCleanupRunFreed(environmentId, result(total(5)), usage.checkedAt);
    // An older server's run sends no total and leaves the last one.
    noteStorageCleanupRunFreed(environmentId, result(), usage.checkedAt);
    expect(readStorageCleanupRunFreed(environmentId)).toEqual({
      freed: total(5),
      measurementCheckedAt: usage.checkedAt,
    });
    expect(readStorageCleanupRunFreed(EnvironmentId.make("machine-b"))).toBeUndefined();
  });
});
