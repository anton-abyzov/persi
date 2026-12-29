import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import {
  createThreadAnswers,
  isShownInsideParent,
  threadKeyOf,
  type ThreadAnswersInput,
  type ThreadsAround,
} from "./threadAnswers.ts";
import { buildThreadDependencyGraph, createThreadDependencyGraph } from "./threadStatusEngine.ts";

type Shell = EnvironmentThreadShell;
const MACHINES = ["one", "two"];
const LEAD = "lead";

const shell = (environmentId: string, id: string, parentThreadId: string | null = null): Shell =>
  ({
    environmentId,
    id,
    title: `${id} 0`,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    runtime: null,
    latestRun: null,
    lineage: { rootThreadId: id, parentThreadId, relationshipToParent: "subagent" },
  }) as unknown as Shell;
const changed = (thread: Shell, fields: Partial<Shell>): Shell => ({ ...thread, ...fields });
const input = (
  shells: readonly Shell[],
  rest: Partial<ThreadAnswersInput> = {},
): ThreadAnswersInput => ({
  threads: shells,
  shells,
  coordinatorIds: new Set(),
  unreachable: undefined,
  nowMs: 0,
  ...rest,
});

/** Says every thread it was handed, so an answer kept too long reads differently. */
function told(thread: Shell, around: ThreadsAround, { unreachable, nowMs }: ThreadAnswersInput) {
  const inside = (key: string, depth: number): string =>
    around
      .childrenOf(key)
      .map((child) => `${child.title}(${depth < 3 ? inside(threadKeyOf(child), depth + 1) : ""})`)
      .join();
  const children = inside(threadKeyOf(thread), 0);
  const itself = around.parentShell(threadKeyOf(thread));
  const peer = around.peerOf(thread, "peer");
  if (children === "" && peer === undefined) return undefined;
  const away = unreachable?.has("two");
  return [itself?.title, children, peer?.title, away, nowMs].join("|");
}

/** Random threads and updates from a seed, so a failure can be run again. */
function world(seed: number) {
  let state = seed;
  const below = (count: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 4_294_967_296) * count);
  };
  const pick = <T>(items: readonly T[]) => items[below(items.length)]!;
  let made = 0;
  const born = (known: readonly Shell[]) => {
    made += 1;
    const machine = pick(MACHINES);
    // Two machines may have a thread by the same id; one machine never does.
    const peers = known.some(({ environmentId, id }) => environmentId === machine && id === "peer");
    const id = !peers && below(5) === 0 ? "peer" : `t${made}`;
    return shell(machine, id, pick([null, ...known.map((thread) => thread.id)]));
  };
  const renamed = (list: readonly Shell[], place: number) =>
    list.with(place, changed(list[place]!, { title: `${list[place]!.id} ${(made += 1)}` }));
  const listed = (now: ThreadAnswersInput, shells: readonly Shell[]): ThreadAnswersInput => ({
    ...now,
    shells,
    threads: shells.filter(
      (thread) => thread.deletedAt === null && !isShownInsideParent(thread, now.coordinatorIds),
    ),
  });
  const update = (now: ThreadAnswersInput): ThreadAnswersInput => {
    const { shells, coordinatorIds, unreachable, nowMs } = now;
    const place = below(shells.length);
    const other = below(shells.length);
    const old = shells[place]!;
    const replace = (fields: Partial<Shell>) =>
      listed(now, shells.with(place, changed(old, fields)));
    const parentThreadId = pick([null, ...shells.map((thread) => thread.id)]);
    const moves: readonly (() => ThreadAnswersInput)[] = [
      () => listed(now, renamed(renamed(shells, place), other)),
      () => replace({ lineage: { ...old.lineage, parentThreadId } }),
      () => replace({ deletedAt: old.deletedAt === null ? "now" : null }),
      () => listed(now, [born(shells), ...shells]),
      () => listed(now, shells.length < 5 ? shells : shells.toSpliced(place, 1)),
      () => listed(now, shells.with(place, shells[other]!).with(other, old)),
      () => ({ ...now, coordinatorIds: new Set(coordinatorIds.size > 0 ? [] : [LEAD]) }),
      () => ({ ...now, unreachable: unreachable ? undefined : new Set(["two"]) }),
      () => ({ ...now, nowMs: nowMs + 1 }),
    ];
    // Most updates replace one thread where it stands.
    return below(2) === 0 ? listed(now, renamed(shells, place)) : pick(moves)();
  };
  const start = MACHINES.map((machine) => shell(machine, LEAD));
  while (start.length < 16) start.push(born(start));
  return { start: listed(input([]), start), update };
}

describe("answers kept between updates", () => {
  it("are the ones a fresh look gives, whatever the update did", () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { start, update } = world(seed);
      const answers = createThreadAnswers(told);
      const graph = createThreadDependencyGraph();
      let now = start;
      for (let step = 0; step < 60; step += 1) {
        const roots = { ...now, roots: now.threads };
        const at = `seed ${seed}, step ${step}`;
        expect(new Set(answers(now)), at).toEqual(new Set(createThreadAnswers(told)(now)));
        expect(graph(roots), at).toEqual(buildThreadDependencyGraph(roots));
        now = update(now);
      }
    }
  });

  it("are made again only for threads that read a replaced one", () => {
    const asked: string[] = [];
    const answers = createThreadAnswers((thread, around) => {
      asked.push(thread.id);
      return around.childrenOf(threadKeyOf(thread)).length || undefined;
    });
    const shells = [
      ...Array.from({ length: 50 }, (_, place) => shell("one", `t${place}`)),
      shell("one", "child", "t7"),
    ];
    const before = answers(input(shells));
    expect(before).toEqual(new Map([["one:t7", 1]]));
    asked.length = 0;
    const after = answers(input(shells.with(50, changed(shells[50]!, { title: "Renamed" }))));
    expect(asked.toSorted()).toEqual(["child", "t7"]);
    // No answer changed, so what is drawn from them need not be drawn again.
    expect(after).toBe(before);
  });
});
