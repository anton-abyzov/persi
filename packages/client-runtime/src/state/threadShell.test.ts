import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import { createBackgroundGate, type BackgroundGate } from "./backgroundGate.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

function makeHarness(
  environmentIds: ReadonlyArray<EnvironmentId> = [environmentId],
  listGate?: BackgroundGate,
) {
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    catalogValueAtom,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      ...(listGate === undefined ? {} : { listGate }),
    }),
  };
}

describe("v2 thread shell lists", () => {
  it("preserves ordered reference arrays when a middle thread changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.threadRefsAtom);
    const before = registry.get(threads.threadRefsAtom);
    registry.set(
      snapshotAtom(environmentId),
      applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...snapshot.threads[1]!, title: "Updated" },
      }),
    );
    expect(registry.get(threads.threadRefsAtom)).toBe(before);
    dispose();
    registry.dispose();
  });

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const disposeLineage = registry.mount(threads.threadLineageShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    const lineageBefore = registry.get(threads.threadLineageShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming", lineage: { ...child.lineage } }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    // Ancestry readers skip a streamed update that copies the lineage values.
    expect(registry.get(threads.threadLineageShellsAtom)).toBe(lineageBefore);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, lineage: { ...child.lineage, parentThreadId: fork.id } }, fork],
    });
    expect(registry.get(threads.threadLineageShellsAtom)[1]?.lineage.parentThreadId).toBe(fork.id);
    disposeLineage();
    dispose();
    registry.dispose();
  });

  it("shares point and list values without retaining an atom for every listed thread", () => {
    const harness = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: Array.from({ length: 200 }, (_, index) => ({
        ...v2ThreadShell,
        id: ThreadId.make(`thread-${index}`),
      })),
    };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const listAtom = harness.threads.threadShellsAtom;
    const projectListAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    const disposeProjectList = harness.registry.mount(projectListAtom);
    try {
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(200);
      expect(harness.registry.get(projectListAtom)).toEqual(before);
      expect(harness.registry.getNodes().size).toBeLessThan(20);
      const firstAtom = harness.threads.threadShellAtom({
        environmentId,
        threadId: snapshot.threads[0]!.id,
      });
      expect(harness.registry.get(firstAtom)).toBe(before[0]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        snapshotSequence: 1,
        threads: snapshot.threads.map((thread, index) =>
          index === 199 ? { ...thread, title: "Updated last thread" } : thread,
        ),
      });
      const after = harness.registry.get(listAtom);
      expect(after[0]).toBe(before[0]);
      expect(after.at(-1)).not.toBe(before.at(-1));
      expect(after.at(-1)?.title).toBe("Updated last thread");
      expect(harness.registry.get(projectListAtom).at(-1)).toBe(after.at(-1));
      expect(harness.registry.get(firstAtom)).toBe(after[0]);
      expect(harness.registry.getNodes().size).toBeLessThan(20);
    } finally {
      disposeProjectList();
      disposeList();
      harness.registry.dispose();
    }
  });

  it("keeps link targets while only live state changes, and follows a rename", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const targetsAtom = threads.environmentThreadLinkTargetsAtom(environmentId);
    const dispose = registry.mount(targetsAtom);
    try {
      const before = registry.get(targetsAtom);
      expect(before.map((target) => target.id)).toEqual(["a", "b"]);
      registry.set(snapshotAtom(environmentId), {
        ...snapshot,
        threads: [snapshot.threads[0]!, { ...snapshot.threads[1]!, status: "running" as const }],
      });
      expect(registry.get(targetsAtom)).toBe(before);
      registry.set(snapshotAtom(environmentId), {
        ...snapshot,
        threads: [snapshot.threads[0]!, { ...snapshot.threads[1]!, title: "Renamed" }],
      });
      const renamed = registry.get(targetsAtom);
      expect(renamed).not.toBe(before);
      expect(renamed[1]?.title).toBe("Renamed");
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("keeps a project's list on updates elsewhere and the same thread separate per environment", () => {
    const harness = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [v2ThreadShell, otherThread] };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const listAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    try {
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }],
      });
      expect(harness.registry.get(listAtom)).toBe(before);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread],
      });
      expect(harness.registry.get(listAtom)).toEqual([before[0]]);
      harness.registry.set(harness.snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [],
      });
      expect(harness.registry.get(listAtom)).toEqual([]);
    } finally {
      disposeList();
      harness.registry.dispose();
    }
  });
});

describe("lists behind a background gate", () => {
  /** Two machines with two threads each, and what a list on screen was given to render. */
  function screen({ onFirstRender = () => {} } = {}) {
    vi.useFakeTimers();
    const tab = { hidden: false };
    const gate = createBackgroundGate(() => (tab.hidden ? 5_000 : 1_000));
    const harness = makeHarness([environmentId, remoteEnvironmentId], gate);
    const { registry, snapshotAtom, threads } = harness;
    const snapshots = new Map<EnvironmentId, OrchestrationV2ShellSnapshot>();
    const put = (id: EnvironmentId, snapshot: OrchestrationV2ShellSnapshot) => {
      snapshots.set(id, snapshot);
      registry.set(snapshotAtom(id), snapshot);
    };
    for (const id of [environmentId, remoteEnvironmentId]) {
      registry.mount(snapshotAtom(id));
      put(id, {
        ...v2ShellSnapshot,
        threads: ["a", "b"].map((thread) => ({ ...v2ThreadShell, id: ThreadId.make(thread) })),
      });
    }
    const shown: Array<ReadonlyArray<string>> = [];
    const row = (thread: EnvironmentThreadShell) =>
      `${thread.id} ${thread.title} ${thread.visibleItemCount}`;
    const openList = () => {
      const first = registry.get(threads.threadShellsAtom).map(row);
      const closeList = registry.subscribe(threads.threadShellsAtom, (list) => {
        shown.push(list.map(row));
        if (shown.length === 1) onFirstRender();
      });
      return { first, closeList };
    };
    const { closeList } = openList();
    return {
      shown,
      tab,
      gate,
      openList,
      closeList,
      update: (id: EnvironmentId, thread: string, change: Partial<OrchestrationV2ThreadShell>) => {
        const snapshot = snapshots.get(id)!;
        const before = snapshot.threads.find((entry) => entry.id === thread)!;
        put(
          id,
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...before, ...change },
          }),
        );
      },
      remove: (id: EnvironmentId, thread: string) => {
        const snapshot = snapshots.get(id)!;
        put(id, { ...snapshot, threads: snapshot.threads.filter((entry) => entry.id !== thread) });
      },
      open: (id: EnvironmentId, thread: string) => {
        const atom = threads.threadShellAtom({
          environmentId: id,
          threadId: ThreadId.make(thread),
        });
        const page = [row(registry.get(atom)!)];
        registry.subscribe(atom, (shell) => page.push(shell === null ? "gone" : row(shell)));
        return page;
      },
      close: () => {
        registry.dispose();
        vi.useRealTimers();
      },
    };
  }
  const title = v2ThreadShell.title;
  const items = v2ThreadShell.visibleItemCount;

  it("shows progress together, with nothing lost", () => {
    const { shown, update, open, close } = screen();
    update(environmentId, "a", { visibleItemCount: 11 });
    expect(shown).toEqual([
      [`a ${title} 11`, `b ${title} ${items}`, `a ${title} ${items}`, `b ${title} ${items}`],
    ]);
    for (const count of [12, 13, 14]) update(environmentId, "a", { visibleItemCount: count });
    update(remoteEnvironmentId, "b", { visibleItemCount: 21 });
    expect(shown).toHaveLength(1);
    expect(open(environmentId, "a")).toEqual([`a ${title} 14`]);
    vi.advanceTimersByTime(1_000);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toEqual([
      `a ${title} 14`,
      `b ${title} ${items}`,
      `a ${title} ${items}`,
      `b ${title} 21`,
    ]);
    vi.advanceTimersByTime(60_000);
    expect(shown).toHaveLength(2);
    close();
  });

  it("shows the progress of an open thread with the lists, and anything else at once", () => {
    const { update, open, close } = screen();
    const page = open(environmentId, "a");
    update(environmentId, "a", { visibleItemCount: 11 });
    for (const count of [12, 13]) update(environmentId, "a", { visibleItemCount: count });
    expect(page).toEqual([`a ${title} ${items}`, `a ${title} 11`]);
    vi.advanceTimersByTime(1_000);
    expect(page.slice(2)).toEqual([`a ${title} 13`]);
    update(environmentId, "a", { visibleItemCount: 14 });
    update(environmentId, "a", { title: "Renamed" });
    expect(page.slice(3)).toEqual(["a Renamed 14"]);
    vi.advanceTimersByTime(60_000);
    expect(page).toHaveLength(4);
    close();
  });

  it("rests longer after an update that took long to render", async () => {
    // As React does it: the render runs in a microtask, after the publish has returned.
    const slow = { onFirstRender: () => queueMicrotask(() => vi.advanceTimersByTime(300)) };
    const { shown, update, close } = screen(slow);
    update(environmentId, "a", { visibleItemCount: 11 });
    // Held before that render has run, so before anybody knows that it is slow.
    update(environmentId, "a", { visibleItemCount: 12 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shown).toHaveLength(1);
    // A change that cannot wait is quick to show, and does not end the rest.
    update(remoteEnvironmentId, "a", { title: "Renamed" });
    expect(shown).toHaveLength(2);
    update(environmentId, "a", { visibleItemCount: 13 });
    vi.advanceTimersByTime(1_600);
    expect(shown).toHaveLength(2);
    vi.advanceTimersByTime(100);
    expect(shown.map(([first]) => first)).toEqual([11, 12, 13].map((n) => `a ${title} ${n}`));
    close();
  });

  it("shows any other change at once, with the progress that waited", () => {
    const { shown, update, remove, close } = screen();
    update(environmentId, "a", { visibleItemCount: 11 });
    update(environmentId, "a", { visibleItemCount: 12 });
    update(remoteEnvironmentId, "a", { title: "Renamed" });
    expect(shown.at(-1)).toEqual([
      `a ${title} 12`,
      `b ${title} ${items}`,
      `a Renamed ${items}`,
      `b ${title} ${items}`,
    ]);
    // Progress of a thread that is then removed must not bring it back.
    update(environmentId, "b", { visibleItemCount: 31 });
    remove(environmentId, "b");
    expect(shown).toHaveLength(3);
    vi.advanceTimersByTime(60_000);
    expect(shown).toHaveLength(3);
    expect(shown[2]).toEqual([`a ${title} 12`, `a Renamed ${items}`, `b ${title} ${items}`]);
    close();
  });

  it("shows what waited when the window comes back, and in a list opened again", async () => {
    const { shown, tab, gate, update, openList, closeList, close } = screen();
    const counts = () => shown.map(([first]) => Number(first?.split(" ").at(-1)));
    tab.hidden = true;
    update(environmentId, "a", { visibleItemCount: 11 });
    update(environmentId, "a", { visibleItemCount: 12 });
    vi.advanceTimersByTime(4_900);
    expect(counts()).toEqual([11]);
    tab.hidden = false;
    gate.release();
    expect(counts()).toEqual([11, 12]);
    // Coming back with nothing to show does not leave the lists on the slow pace.
    vi.advanceTimersByTime(5_000);
    tab.hidden = true;
    update(environmentId, "a", { visibleItemCount: 13 });
    expect(counts()).toEqual([11, 12, 13]);
    tab.hidden = false;
    gate.release();
    update(environmentId, "a", { visibleItemCount: 14 });
    expect(counts()).toEqual([11, 12, 13, 14]);
    // The list closes while progress waits for it.
    update(environmentId, "a", { visibleItemCount: 15 });
    expect(vi.getTimerCount()).toBe(1);
    closeList();
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shown).toHaveLength(4);
    expect(openList().first[0]).toBe(`a ${title} 15`);
    close();
  });
});
