import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import type { ThreadDelegationState } from "@specweave-studio/client-runtime/state/thread-delegation";
import { describe, expect, it } from "vite-plus/test";

import {
  FAILED_FOLD_AFTER_MS,
  failureTimeMs,
  failureTimeResolver,
  foldOlderFailures,
  OLDER_FAILED_KEY,
} from "./failedThreadFold";
import { buildThreadPaneGroups, type ThreadPaneGroup } from "./shellModel";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const thread = (id: string, patch: Partial<EnvironmentThreadShell> = {}) =>
  ({
    id,
    environmentId: "host",
    projectId: "p",
    title: id,
    settledOverride: null,
    archivedAt: null,
    pullRequests: [],
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    runtime: null,
    latestRun: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    deletedAt: null,
    createdAt: ago(40 * DAY),
    updatedAt: ago(40 * DAY),
    modelSelection: { instanceId: "claude", model: "model" },
    ...patch,
  }) as unknown as EnvironmentThreadShell;

/** A thread whose run failed `ms` before NOW. */
const failed = (id: string, ms: number, patch: Partial<EnvironmentThreadShell> = {}) =>
  thread(id, {
    runtime: { status: "failed", activeRunId: null, lastError: "boom" },
    latestRun: {
      runId: `${id}-run`,
      status: "failed",
      requestedAt: ago(ms + 60_000),
      startedAt: ago(ms + 60_000),
      completedAt: ago(ms),
    },
    ...patch,
  } as unknown as Partial<EnvironmentThreadShell>);

const pane = (threads: readonly EnvironmentThreadShell[], query = "") =>
  buildThreadPaneGroups(
    threads,
    "activity",
    query,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    NOW,
  );
const fold = (groups: readonly ThreadPaneGroup[], showAll = false) =>
  foldOlderFailures(groups, { nowMs: NOW, showAll }).filter((entry) => entry.group === "Failed");
const ids = (entry: { threads: readonly EnvironmentThreadShell[] } | undefined) =>
  entry?.threads.map((item) => item.id);

describe("foldOlderFailures", () => {
  it("leaves a group of recent failures whole", () => {
    const sections = fold(pane([failed("a", DAY), failed("b", 2 * DAY)]));
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ key: "Failed", total: 2, older: false });
    expect(ids(sections[0])).toEqual(["a", "b"]);
  });

  it("keeps the heading and the total when every failure is old", () => {
    const [group, older, ...rest] = fold(pane([failed("a", 8 * DAY), failed("b", 30 * DAY)]));
    expect(rest).toEqual([]);
    expect(group).toMatchObject({ key: "Failed", total: 2, older: false, threads: [] });
    expect(older).toMatchObject({ key: OLDER_FAILED_KEY, group: "Failed", total: 2, older: true });
    expect(ids(older)).toEqual(["a", "b"]);
  });

  it("splits a mixed group and counts every failure in the heading", () => {
    const [group, older] = fold(
      pane([failed("old", 9 * DAY), failed("new", DAY), failed("older", 20 * DAY)]),
    );
    expect(group).toMatchObject({ total: 3, older: false });
    expect(ids(group)).toEqual(["new"]);
    expect(older).toMatchObject({ total: 2, older: true });
    expect(ids(older)).toEqual(["old", "older"]);
  });

  it("keeps a failure exactly 7 days old and folds one a millisecond older", () => {
    const [group, older] = fold(
      pane([failed("edge", FAILED_FOLD_AFTER_MS), failed("past", FAILED_FOLD_AFTER_MS + 1)]),
    );
    expect(ids(group)).toEqual(["edge"]);
    expect(ids(older)).toEqual(["past"]);
  });

  it("folds nothing for a search, the unplanned list or a missing clock", () => {
    const threads = [failed("old build", 9 * DAY), failed("new build", DAY)];
    const searched = fold(pane(threads, "build"), true);
    expect(searched).toHaveLength(1);
    expect(ids(searched[0])).toEqual(["new build", "old build"]);
    const unclocked = foldOlderFailures(pane(threads), { nowMs: undefined });
    expect(unclocked.filter((entry) => entry.older)).toEqual([]);
  });

  it("passes every other group through in the pane's order", () => {
    const groups = pane([failed("old", 9 * DAY), thread("idle")]);
    const sections = foldOlderFailures(groups, { nowMs: NOW });
    expect(sections.map((entry) => entry.key)).toEqual([
      "Needs you",
      "Failed",
      OLDER_FAILED_KEY,
      "Working",
      "Waiting",
      "Stopped",
      "Planned",
      "Unknown",
      "Finished",
      "Resolved",
    ]);
    expect(sections.find((entry) => entry.key === "Planned")).toMatchObject({
      total: 1,
      older: false,
    });
  });
});

describe("failureTimeMs", () => {
  it("is the failed run's completion", () => {
    expect(failureTimeMs(failed("a", 3 * DAY))).toBe(NOW - 3 * DAY);
  });

  it("is never earlier than the activity the pane sorts by", () => {
    const written = failed("a", 9 * DAY, { latestUserMessageAt: ago(DAY) });
    expect(failureTimeMs(written)).toBe(NOW - DAY);
    expect(ids(fold(pane([written]))[0])).toEqual(["a"]);
  });

  it("falls back to activity without a run, and dates nothing from a bad time", () => {
    expect(failureTimeMs(thread("a", { createdAt: ago(2 * DAY) }))).toBe(NOW - 2 * DAY);
    const undated = thread("b", { createdAt: "not a date" });
    expect(failureTimeMs(undated)).toBeNaN();
    const group: ThreadPaneGroup = { group: "Failed", threads: [undated] };
    expect(foldOlderFailures([group], { nowMs: NOW })).toHaveLength(1);
  });

  it("dates a stalled parent by its loaded child's last activity", () => {
    const parent = thread("parent", {
      latestRun: {
        runId: "r",
        status: "completed",
        requestedAt: ago(10 * DAY),
        startedAt: ago(10 * DAY),
        completedAt: ago(10 * DAY),
      },
    } as unknown as Partial<EnvironmentThreadShell>);
    const child = thread("child", { activeRunActivityAt: ago(2 * DAY) });
    const delegation = new Map<string, ThreadDelegationState>([
      [
        "host:parent",
        { working: [], stalled: [{ threadId: "child", title: "child" }], unread: [] },
      ],
    ]);
    expect(failureTimeResolver([parent, child], delegation)(parent)).toBe(NOW - 2 * DAY);
    // The child is not loaded in this window: nothing dates the stall, so it is not folded.
    expect(failureTimeResolver([parent], delegation)(parent)).toBeNaN();
    const group: ThreadPaneGroup = { group: "Failed", threads: [parent] };
    expect(
      foldOlderFailures([group], {
        nowMs: NOW,
        timeOf: failureTimeResolver([parent], delegation),
      }),
    ).toHaveLength(1);
    // The child is listed for a stall below it: the grandchild's activity dates the parent.
    const quietChild = thread("child", { updatedAt: ago(10 * DAY) });
    const grandchild = thread("grandchild", {
      lineage: {
        parentThreadId: "child",
        relationshipToParent: "subagent",
        rootThreadId: "parent",
      },
      activeRunActivityAt: ago(DAY),
    } as unknown as Partial<EnvironmentThreadShell>);
    expect(failureTimeResolver([parent, quietChild, grandchild], delegation)(parent)).toBe(
      NOW - DAY,
    );
    // A fork of the child, or a grandchild already put away, dates nothing.
    const lineage = (relationshipToParent: string) => ({
      parentThreadId: "child",
      relationshipToParent,
      rootThreadId: "parent",
    });
    const fork = thread("fork", {
      lineage: lineage("fork"),
      activeRunActivityAt: ago(DAY),
    } as unknown as Partial<EnvironmentThreadShell>);
    const archived = thread("archived", {
      lineage: lineage("subagent"),
      archivedAt: ago(DAY),
      activeRunActivityAt: ago(DAY),
    } as unknown as Partial<EnvironmentThreadShell>);
    expect(failureTimeResolver([parent, quietChild, fork, archived], delegation)(parent)).toBe(
      NOW - 10 * DAY,
    );
    // A failed run is dated by itself, whatever a child did since.
    const failedParent = failed("parent", 10 * DAY);
    expect(failureTimeResolver([failedParent, child], delegation)(failedParent)).toBe(
      NOW - 10 * DAY,
    );
  });
});
