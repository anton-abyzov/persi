import type { MachineResourceOwner, ThreadId } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chromeOwner,
  hotAppSummary,
  hotThreadSummary,
  previewThreadOwner,
  quietSummary,
  unavailableSummary,
} from "./machineResources.fixtures";
import {
  formatCoresOf,
  formatMemory,
  formatShare,
  leaderboardRows,
  machineScale,
  machineShare,
  meterFromTotals,
  nextPopoverState,
  ownerActionItems,
  ownerDetail,
  ownerKindBadge,
  ownerLabel,
  ownerThreadToOpen,
  pillState,
  POPOVER_CLOSED,
  popoverHeader,
  shareText,
  shouldSubscribeMachineResources,
  type ThreadPlace,
  workGroups,
} from "./machineResources.logic";

describe("pill state (AC-09)", () => {
  it("is quiet without a hot owner: CPU and memory in percent, cores in the accessible name", () => {
    const state = pillState(quietSummary)!;
    expect(state.tone).toBe("quiet");
    expect(state.text).toBe("8% CPU · 31% RAM");
    expect(state.ariaLabel).toContain("1.4 of 18 cores");
    expect(state.ariaLabel).toContain("physical footprint");
  });

  it("names a hot thread with its share of the machine, and its cores for a screen reader", () => {
    const state = pillState(hotThreadSummary)!;
    expect(state.tone).toBe("hot-persi");
    expect(state.text).toBe("Lighthouse Run preview · 69% CPU");
    expect(state.ariaLabel).toContain("uses 12.4 of 18 cores, 69%");
  });

  it("says a hot app is not Persi", () => {
    const state = pillState(hotAppSummary)!;
    expect(state.tone).toBe("hot-other");
    expect(state.text).toBe("Google Chrome · 33% CPU · not Persi");
    expect(state.ariaLabel).toContain("not started by Persi");
  });

  it("stays quiet when the hot owner is not among the top owners", () => {
    expect(pillState({ ...hotThreadSummary, hotOwnerId: "thread:gone" })!.tone).toBe("quiet");
  });

  it("shows nothing when the sample is unavailable, missing or has no machine size", () => {
    expect(pillState(null)).toBeNull();
    expect(pillState(unavailableSummary)).toBeNull();
    expect(pillState({ ...quietSummary, status: "unavailable" })).toBeNull();
  });
});

describe("a share of the whole machine", () => {
  const usage = (cpuCores: number, memoryBytes: number) => ({ cpuCores, memoryBytes });
  const GIB = 1024 ** 3;
  const totals = (byKind: Record<"thread" | "persi" | "app" | "system", number[]>, used = 64) => ({
    cpuCount: 18,
    memoryTotalBytes: 128 * GIB,
    memoryUsedBytes: used * GIB,
    byKind: {
      thread: usage(byKind.thread[0]!, byKind.thread[1]! * GIB),
      persi: usage(byKind.persi[0]!, byKind.persi[1]! * GIB),
      app: usage(byKind.app[0]!, byKind.app[1]! * GIB),
      system: usage(byKind.system[0]!, byKind.system[1]! * GIB),
    },
  });

  it("is cores over the machine's cores and bytes over its memory while everything fits", () => {
    const scale = machineScale(
      totals({ thread: [14.7, 24], persi: [1.3, 3.6], app: [1, 20], system: [1, 16.4] }),
    );
    expect(scale.cpu).toEqual({ capacity: 18, factor: 1 });
    expect(scale.memory.factor).toBe(1);
    expect(machineShare(12.5, "cpu", scale)).toBeCloseTo(12.5 / 18);
    expect(shareText(12.5, "cpu", scale)).toBe("69%");
    expect(shareText(2.2, "cpu", scale)).toBe("12%");
    expect(shareText(20.1 * GIB, "memory", scale)).toBe("16%");
  });

  it("scales with the bar when more is attributed than the machine has", () => {
    // 31.15 cores attributed on 18: plain division would say 167% for the tasks alone.
    const over = totals({ thread: [30, 0], persi: [0.53, 0], app: [0.5, 0], system: [0.12, 0] });
    const scale = machineScale(over);
    expect(scale.cpu.factor).toBeCloseTo(18 / 31.15);
    const shares = [30, 0.53, 0.5, 0.12].map((cores) => machineShare(cores, "cpu", scale)!);
    expect(shares[0]).toBeCloseTo(30 / 31.15);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1);
    const meter = meterFromTotals({ totals: over as never, memoryMetric: "footprint" }, "cpu");
    expect(shares[0]).toBeCloseTo(meter.segments[0]!.share);
  });

  it("keeps memory inside the host's used memory when shared pages are counted twice", () => {
    // 39.7 GB attributed, 16 GB really in use: the bar shows 12.5%, and so do the rows together.
    const shared = totals(
      { thread: [0, 6.9], persi: [0, 4.1], app: [0, 20.7], system: [0, 8] },
      16,
    );
    const scale = machineScale(shared);
    expect(scale.memory.factor).toBeCloseTo(16 / 39.7);
    const rows = [6.9, 4.1, 20.7, 8].map((gb) => machineShare(gb * GIB, "memory", scale)!);
    expect(rows.reduce((sum, share) => sum + share, 0)).toBeCloseTo(16 / 128);
    // Any owners that do not overlap stay under the bar.
    expect(rows[0]! + rows[1]!).toBeLessThanOrEqual(16 / 128);
  });

  it("has no percent for a machine whose size is unknown", () => {
    const scale = machineScale({
      ...totals({ thread: [1, 1], persi: [0, 0], app: [0, 0], system: [0, 0] }),
      cpuCount: 0,
      memoryTotalBytes: 0,
    });
    expect(machineShare(1, "cpu", scale)).toBeNull();
    expect(shareText(1, "cpu", scale)).toBe("");
    expect(shareText(GIB, "memory", scale)).toBe("");
  });

  it("prints whole percents, and <1% for a small share that is not nothing", () => {
    expect(formatShare(0.69)).toBe("69%");
    expect(formatShare(0.004)).toBe("<1%");
    expect(formatShare(0.005)).toBe("1%");
    expect(formatShare(0)).toBe("0%");
    expect(formatShare(1.4)).toBe("100%");
    expect(formatShare(null)).toBe("");
    expect(formatShare(Number.NaN)).toBe("");
  });
});

describe("meters", () => {
  it("splits CPU into Persi tasks, the Persi app and other apps plus the system", () => {
    const meter = meterFromTotals(hotThreadSummary, "cpu");
    const values = Object.fromEntries(meter.segments.map((s) => [s.key, s.value]));
    expect(values.task).toBeCloseTo(15.97);
    expect(values.app).toBeCloseTo(0.2);
    expect(values.other).toBeCloseTo(0.31);
    expect(values.free).toBeCloseTo(18 - 16.48);
    expect(meter.caption).toBe("16.5 of 18 cores");
    expect(meter.description).toContain("Persi tasks 16.0 cores, 89%");
  });

  it("gives every part of a bar a whole percent, and the four always add up to 100", () => {
    const over = {
      ...quietSummary,
      totals: {
        ...quietSummary.totals,
        byKind: { ...quietSummary.totals.byKind, thread: { cpuCores: 30, memoryBytes: 0 } },
      },
    };
    const shared = {
      ...quietSummary,
      totals: { ...quietSummary.totals, memoryUsedBytes: 16 * 1024 ** 3 },
    };
    for (const frame of [quietSummary, hotThreadSummary, hotAppSummary, over, shared]) {
      for (const resource of ["cpu", "memory"] as const) {
        const meter = meterFromTotals(frame, resource);
        const [task, app, other, free] = meter.segments.map((part) => part.percent);
        expect(task! + app! + other! + free!).toBe(100);
        expect(task! + app! + other!).toBe(meter.percent);
      }
    }
    const hot = meterFromTotals(hotThreadSummary, "cpu");
    expect(hot.segments.map((part) => part.percentText)).toEqual(["89%", "1%", "2%", "8%"]);
    // A part that is there but rounds to nothing is not printed as 0%.
    const tiny = meterFromTotals(
      {
        ...quietSummary,
        totals: {
          ...quietSummary.totals,
          byKind: { ...quietSummary.totals.byKind, persi: { cpuCores: 0.01, memoryBytes: 0 } },
        },
      },
      "cpu",
    );
    expect(tiny.segments.find((part) => part.key === "app")!.percentText).toBe("<1%");
    // 8.3 cores attributed on 8: the parts fill the machine, and what floating point leaves
    // over is not free capacity.
    const full = meterFromTotals(
      {
        memoryMetric: "footprint",
        totals: {
          cpuCount: 8,
          memoryTotalBytes: 16 * 1024 ** 3,
          memoryUsedBytes: 8 * 1024 ** 3,
          byKind: {
            thread: { cpuCores: 0.3, memoryBytes: 0 },
            persi: { cpuCores: 0.5, memoryBytes: 0 },
            app: { cpuCores: 7.5, memoryBytes: 0 },
            system: { cpuCores: 0, memoryBytes: 0 },
          },
        },
      },
      "cpu",
    );
    expect(full.percent).toBe(100);
    expect(full.segments.find((part) => part.key === "free")!.percentText).toBe("0%");
  });

  it("never overflows the machine", () => {
    const over = {
      ...quietSummary,
      totals: {
        ...quietSummary.totals,
        byKind: { ...quietSummary.totals.byKind, thread: { cpuCores: 30, memoryBytes: 0 } },
      },
    };
    const meter = meterFromTotals(over, "cpu");
    const sum = meter.segments.reduce((total, s) => total + s.value, 0);
    expect(sum).toBeCloseTo(18);
    expect(meter.percent).toBe(100);
  });

  it("uses host RAM for the meter when several processes share the same pages", () => {
    const frame = {
      ...quietSummary,
      totals: { ...quietSummary.totals, memoryUsedBytes: 16 * 1024 ** 3 },
    };
    const meter = meterFromTotals(frame, "memory");
    expect(meter.caption).toBe("16.0 of 128 GB");
    expect(meter.segments.reduce((sum, part) => sum + part.share, 0)).toBeCloseTo(1);
  });

  it("names the memory metric", () => {
    expect(meterFromTotals(quietSummary, "memory").metric).toBe("physical footprint");
    expect(formatMemory(2 * 1024 ** 3, "resident")).toBe("2.0 GB resident memory");
    expect(formatMemory(2 * 1024 ** 3, "private")).toBe("2.0 GB private bytes");
  });
});

// The macOS helper process keeps its bundle name. The interface must display Persi.
const helperProcessName = "SpecWithCode Helper"; // persi-rename-keep

describe("owners", () => {
  it("badges each kind and labels the Persi app itself", () => {
    expect(ownerKindBadge("thread")).toBe("Task");
    expect(ownerKindBadge("persi")).toBe("Persi");
    expect(ownerKindBadge("app")).toBe("Other");
    expect(ownerKindBadge("system")).toBe("Other");
    expect(ownerLabel({ kind: "persi", label: helperProcessName })).toBe("Persi app");
  });

  it("flags a hidden preview tab as warning text and offers its thread", () => {
    const detail = ownerDetail(previewThreadOwner);
    expect(detail.warnings).toEqual(["Hidden preview tab still drawing"]);
    expect(detail.text).toBe("Lighthouse Run · idle · 11 processes");
    expect(ownerDetail({ ...previewThreadOwner, flags: ["paused-preview"] }).warnings).toEqual([
      "Preview paused",
    ]);
    expect(ownerThreadToOpen(previewThreadOwner)).toBe("thread-light");
    expect(ownerThreadToOpen(chromeOwner)).toBeUndefined();
  });

  it("does not offer a thread for a shared preview browser", () => {
    const { threadId: _dropped, ...shared } = previewThreadOwner;
    expect(ownerThreadToOpen({ ...shared, shared: true })).toBeUndefined();
  });
});

describe("no old product name (AC-14)", () => {
  it("writes Persi in every name of its own, and the Persi app by its fixed name", () => {
    const summaries = [hotThreadSummary, hotAppSummary, quietSummary].map((summary) => ({
      ...summary,
      // Whatever the server calls the app's own processes.
      topOwners: summary.topOwners.map((owner) =>
        owner.kind === "persi" ? { ...owner, label: helperProcessName, detail: "" } : owner,
      ),
    }));
    const strings = summaries.flatMap((summary) => {
      const state = pillState(summary)!;
      return [
        state.text,
        state.ariaLabel,
        state.cpu.description,
        state.memory.description,
        popoverHeader("Work Mac", summary.totals),
        ...summary.topOwners.flatMap((owner) => [ownerLabel(owner), ownerDetail(owner).text]),
      ];
    });
    for (const text of strings) expect(text).not.toMatch(/spec\s*with\s*code|studio/i);
    expect(formatCoresOf(12.4, 18)).toBe("12.4 of 18 cores");
  });
});

describe("popover pinning", () => {
  it("opens on hover, pins on a press, ignores the pointer leaving once pinned", () => {
    let state = nextPopoverState(POPOVER_CLOSED, { open: true, reason: "trigger-hover" });
    expect(state).toEqual({ open: true, pinned: false });
    state = nextPopoverState(state, { open: false, reason: "trigger-press" });
    expect(state).toEqual({ open: true, pinned: true });
    state = nextPopoverState(state, { open: false, reason: "trigger-hover" });
    expect(state).toEqual({ open: true, pinned: true });
    expect(nextPopoverState(state, { open: false, reason: "escape-key" })).toEqual(POPOVER_CLOSED);
    expect(nextPopoverState(state, { open: false, reason: "trigger-press" })).toEqual(
      POPOVER_CLOSED,
    );
  });

  it("closes an unpinned popover when the pointer leaves", () => {
    const open = nextPopoverState(POPOVER_CLOSED, { open: true, reason: "trigger-hover" });
    expect(nextPopoverState(open, { open: false, reason: "trigger-hover" })).toEqual(
      POPOVER_CLOSED,
    );
  });
});

describe("subscription gate (AC-08)", () => {
  const base = {
    environmentId: "m",
    supported: true,
    canReadDiagnostics: true,
    visible: true,
  };
  it("holds the stream only while visible, supported and allowed", () => {
    expect(shouldSubscribeMachineResources(base)).toBe(true);
    expect(shouldSubscribeMachineResources({ ...base, visible: false })).toBe(false);
    expect(shouldSubscribeMachineResources({ ...base, supported: false })).toBe(false);
    expect(shouldSubscribeMachineResources({ ...base, canReadDiagnostics: false })).toBe(false);
    expect(shouldSubscribeMachineResources({ ...base, environmentId: null })).toBe(false);
  });
});

describe("a thread whose only preview tab runs in a shared browser", () => {
  const tabOnly: MachineResourceOwner = {
    id: "thread:t-2",
    kind: "thread",
    label: "Docs site",
    threadId: "t-2" as ThreadId,
    threadWorking: false,
    detail: "Preview tab in a shared browser",
    cpuCores: 0,
    memoryBytes: 0,
    processCount: 0,
    flags: ["paused-preview"],
    actions: ["open-thread", "close-preview", "resume-preview"],
  };
  const sharedBrowser: MachineResourceOwner = {
    id: "preview-shared:400",
    kind: "thread",
    label: "Shared preview browser",
    shared: true,
    sharedThreadIds: ["t-1" as ThreadId, "t-2" as ThreadId],
    cpuCores: 2,
    memoryBytes: 10,
    processCount: 4,
    flags: ["hidden-preview"],
    actions: [],
  };

  it("lists the zero-process owner with its thread-wide preview buttons and no process rows", () => {
    const rows = leaderboardRows(
      { owners: [sharedBrowser, tabOnly], totals: hotThreadSummary.totals },
      "cpu",
      "all",
    );
    expect(rows.map((row) => row.owner.id)).toEqual(["preview-shared:400", "thread:t-2"]);
    expect(rows[1]!.share).toBe(0);
    const items = ownerActionItems(tabOnly, [], true);
    expect(items.map((item) => item.key)).toEqual([
      "close-preview",
      "resume-preview",
      "open-thread",
    ]);
    expect(items.every((item) => item.previewTabId === undefined)).toBe(true);
    expect(ownerDetail(tabOnly)).toEqual({
      text: "idle · Preview tab in a shared browser · 0 processes",
      warnings: ["Preview paused"],
    });
    expect(ownerThreadToOpen(tabOnly)).toBe("t-2");
  });

  it("gives the shared browser no buttons", () => {
    expect(ownerActionItems(sharedBrowser, [], true)).toEqual([]);
  });
});

describe("by work (1920)", () => {
  const owner = (
    id: string,
    kind: MachineResourceOwner["kind"],
    cpuCores: number,
    memoryBytes: number,
    extra: Partial<MachineResourceOwner> = {},
  ): MachineResourceOwner => ({
    id,
    kind,
    label: id,
    cpuCores,
    memoryBytes,
    processCount: 2,
    flags: [],
    actions: [],
    ...extra,
  });
  const thread = (id: string, projectId: string, cpu: number, memory: number) =>
    owner(`thread:${id}`, "thread", cpu, memory, {
      threadId: id as ThreadId,
      projectId: projectId as MachineResourceOwner["projectId"] & string,
    });
  const owners = [
    thread("a1", "app-repo", 1, 100),
    thread("a2", "app-repo", 3, 300),
    thread("s1", "site-repo", 0.5, 50),
    thread("c1", "scratch", 2, 200),
    thread("p1", "personal", 0.25, 25),
    thread("x1", "gone", 0.1, 10),
    owner("preview-shared:9", "thread", 4, 400, { shared: true, sharedThreadIds: [] }),
    owner("persi", "persi", 0.2, 20),
    owner("account:b", "persi", 0.6, 60, { accountId: "b" }),
    owner("app:Chrome", "app", 5, 500),
    owner("system", "system", 1, 100, { label: "Windows and other users" }),
  ];
  const places: Record<string, ThreadPlace> = {
    "app-repo": { kind: "project", key: "app", label: "persi" },
    "site-repo": { kind: "project", key: "site", label: "persi-site" },
    scratch: { kind: "chats" },
    personal: { kind: "assistant" },
  };
  const groups = workGroups(owners, (projectId) => places[projectId]);

  it.each([
    ["project:app", "persi", 4, 400, ["thread:a2", "thread:a1"]],
    ["project:site", "persi-site", 0.5, 50, ["thread:s1"]],
    ["chats", "Chats", 2, 200, ["thread:c1"]],
    ["assistant", "Personal assistant", 0.25, 25, ["thread:p1"]],
    ["other-threads", "Other threads", 0.1, 10, ["thread:x1"]],
    ["shared", "Shared by several threads", 4, 400, ["preview-shared:9"]],
    ["persi", "Persi app", 0.2, 20, ["persi"]],
    ["accounts", "Other Persi accounts", 0.6, 60, ["account:b"]],
    ["apps", "Other apps", 5, 500, ["app:Chrome"]],
    ["system", "Windows and other users", 1, 100, ["system"]],
  ] as const)("%s: %s", (key, label, cpu, memory, ids) => {
    const group = groups.find((candidate) => candidate.key === key);
    expect(group?.label).toBe(label);
    expect(group?.cpuCores).toBeCloseTo(cpu);
    expect(group?.memoryBytes).toBe(memory);
    expect(group?.owners.map((entry) => entry.id)).toEqual(ids);
  });

  it("puts every owner in one group, busiest project first, so totals add up to the machine", () => {
    expect(groups.map((group) => group.key)).toEqual([
      "project:app",
      "project:site",
      "chats",
      "assistant",
      "other-threads",
      "shared",
      "persi",
      "accounts",
      "apps",
      "system",
    ]);
    expect(groups.flatMap((group) => group.owners)).toHaveLength(owners.length);
    const sum = (list: ReadonlyArray<{ cpuCores: number }>) =>
      list.reduce((total, entry) => total + entry.cpuCores, 0);
    const threadGroups = groups.filter((group) =>
      ["project", "chats", "assistant", "other-threads", "shared"].includes(group.kind),
    );
    expect(sum(threadGroups)).toBeCloseTo(sum(owners.filter((entry) => entry.kind === "thread")));
    expect(sum(groups)).toBeCloseTo(sum(owners));
  });
});
