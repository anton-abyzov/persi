import * as DateTime from "effect/DateTime";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import {
  aggregateProjectAttention,
  type AttentionMember,
  type AttentionRoot,
  type ProjectAttention,
} from "@specweave-studio/client-runtime/state/projectAttention";
import { __resetProjectAttentionForTests } from "@specweave-studio/client-runtime/state/projectAttentionGroups";

import type { AttentionRaise } from "./attentionRaise";
import { attentionOf, projectAttentionRoots } from "./projectAttentionScope";

type Shell = EnvironmentThreadShell;
type Fields = Record<string, unknown>;
const MACHINES = ["one", "two", "three"];
const PROJECTS = ["big", "side", "tiny"];
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** Random thread lists, members and updates from a seed, so a failure can be run again. */
function world(seed: number) {
  let state = seed;
  let minute = 1;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (share: number) => random() < share;
  const below = (count: number) => Math.floor(random() * count);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
  const maybe = <T>(share: number, value: () => T) => (chance(share) ? value() : null);
  /** How often a lineage leaves its project in this world. */
  const crossing = chance(0.5) ? 0 : 0.3;
  const near = (list: readonly Shell[], environmentId: string, projectId: string) =>
    list.filter(
      (t) => t.environmentId === environmentId && (t.projectId === projectId || chance(crossing)),
    );
  const pageQuestion = (id: string) => ({
    creationSource: "provider",
    pendingRuntimeRequest: { id, kind: "user_input", createdAt: null, unreadablePage: true },
  });

  /** What a thread is doing: none of it decides which conversation it belongs to. */
  const activity = (): Fields => {
    minute += 1;
    const run = { runId: `run-${minute}`, startedAt: at(minute - 1), requestedAt: at(minute - 1) };
    return {
      title: `Title ${minute}`,
      updatedAt: at(minute),
      runtime: maybe(0.8, () => ({
        status: pick(["running", "waiting", "queued", "starting", "idle", "failed", "completed"]),
        activeRunId: maybe(0.5, () => run.runId),
        ...(chance(0.1) ? { lastErrorClass: "usage_limit", lastErrorAt: at(minute) } : {}),
      })),
      latestRun: maybe(0.7, () => ({
        ...run,
        status: pick(["completed", "failed", "running", "interrupted"]),
        completedAt: maybe(0.7, () => at(minute)),
      })),
      settledOverride: maybe(0.25, () => "settled"),
      settledAt: maybe(0.5, () => at(below(minute))),
      hasPendingUserInput: chance(0.1),
      hasPendingApprovals: chance(0.1),
      hasActionableProposedPlan: chance(0.08),
      reportedBlocker: maybe(0.15, () => pick(["Which key?", "None.", "Waiting for CI"])),
      reportedWait: maybe(0.1, () => "Waiting for CI"),
      pendingBackgroundTasks: chance(0.1) ? [{ kind: pick(["command", "subagent"]) }] : [],
      ...(chance(0.1) ? { ownerMachineId: pick(MACHINES) } : {}),
    };
  };
  const source = (): Fields => ({
    creationSource: pick(["mcp", "provider", "web"]),
    pendingRuntimeRequest: maybe(0.2, () => ({
      id: `ask-${minute}`,
      kind: pick(["user_input", "permission", "command", "auth_refresh"]),
      createdAt: maybe(0.7, () => DateTime.makeUnsafe(at(below(minute)))),
      ...(chance(0.2) ? { unreadablePage: true } : {}),
    })),
    activeWork: maybe(0.2, () => ({ label: "Waiting for CI", startedAt: at(1) })),
  });
  const row = (fields: Fields): Shell =>
    ({
      createdBy: "user",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: null },
      forkedFrom: null,
      archivedAt: null,
      deletedAt: null,
      ...activity(),
      source: source(),
      ...fields,
    }) as unknown as Shell;
  const worker = (
    id: string,
    environmentId: string,
    projectId: string,
    known: readonly Shell[],
  ) => {
    const mates = near(known, environmentId, projectId);
    const parentThreadId = chance(0.12)
      ? `project-coordinator:${projectId}`
      : mates.length > 0 && chance(0.7)
        ? pick(mates).id
        : maybe(0.02, () => "gone");
    const base = source();
    return row({
      id,
      environmentId,
      projectId,
      createdBy: pick(["user", "agent"]),
      lineage: {
        parentThreadId,
        relationshipToParent: parentThreadId && (chance(0.85) ? "subagent" : "fork"),
        rootThreadId: parentThreadId ?? id,
      },
      forkedFrom: parentThreadId
        ? maybe(0.3, () => ({ type: pick(["run", "message"]), threadId: parentThreadId }))
        : null,
      archivedAt: maybe(0.12, () => at(minute)),
      deletedAt: maybe(0.04, () => at(minute)),
      source: chance(0.1) ? { ...base, purpose: "advisor" } : base,
    });
  };

  const threads: Shell[] = [];
  for (const environmentId of MACHINES)
    for (const projectId of PROJECTS) {
      if (chance(0.8))
        threads.push(row({ id: `project-coordinator:${projectId}`, environmentId, projectId }));
      for (let i = below(8); i > 0; i -= 1)
        threads.push(
          worker(`${environmentId}-${projectId}-${i}`, environmentId, projectId, threads),
        );
    }

  const members = (places: readonly (readonly [string, string])[]) =>
    places.map(([environmentId, projectId]) => ({
      environmentId,
      projectId,
      coordinatorThreadId: maybe(0.8, () => `project-coordinator:${projectId}`),
      freshness: chance(0.85) ? "live" : pick(["offline", "synchronizing", "unauthorized"]),
      includeUserRoots: chance(0.7),
      remoteWorkersComplete: chance(0.9),
      remoteWorkers: chance(0.2)
        ? [1, 2].map((worker) => ({
            environmentId: pick(MACHINES),
            remoteThreadId: maybe(0.8, () => `${pick(MACHINES)}-${pick(PROJECTS)}-${1 + below(8)}`),
            state: pick(["following", "following", "idle", "paused_auth"]),
            lastStatus: pick(["waiting_on_you", "running"]),
            title: `Worker ${worker}`,
            reachable: chance(0.8),
            machineLabel: pick(MACHINES),
            ...(chance(0.5)
              ? {
                  asks: {
                    projectId: pick(PROJECTS),
                    pending: chance(0.5)
                      ? [{ id: `ask-${worker}`, kind: pick(["command", "user_input"]) }]
                      : [],
                    openDecision: maybe(0.5, () => ({ text: "Which key?", runId: "run" })),
                  },
                }
              : {}),
          }))
        : [],
    })) as AttentionMember[];

  let made = 0;
  /** The coordinator whose run answers a question its worker just asked. */
  let answering: Shell | null = null;
  /** The list after one update: a new array with one thing changed, as the store makes it. */
  const update = (list: readonly Shell[]): readonly Shell[] => {
    const place = below(list.length);
    const old = list[place]!;
    const mates = [old, ...near(list, old.environmentId, old.projectId)];
    const change = (fields: Fields) => list.with(place, { ...old, ...fields } as unknown as Shell);
    const relate = (fields: Fields) => change({ lineage: { ...old.lineage, ...fields } });
    const lead =
      answering === null
        ? -1
        : list.findIndex(
            (t) => t.id === answering!.id && t.environmentId === answering!.environmentId,
          );
    answering = null;
    if (lead >= 0) return list.with(lead, { ...list[lead]!, ...activity() } as unknown as Shell);
    const { purpose } = old.source as unknown as Fields;
    const parent = old.lineage?.parentThreadId ?? null;
    const forkedFrom = old.forkedFrom as { threadId: string } | null;
    const moves: readonly (() => readonly Shell[])[] = [
      () => {
        answering =
          list.find((t) => t.id === parent && t.environmentId === old.environmentId) ?? null;
        return change({
          runtime: null,
          settledOverride: null,
          source: pageQuestion(`ask-${(made += 1)}`),
        });
      },
      () =>
        relate({
          parentThreadId: parent && chance(0.5) ? null : (forkedFrom?.threadId ?? pick(mates).id),
        }),
      () => relate({ relationshipToParent: pick(["subagent", "fork", null]) }),
      () => relate({ rootThreadId: pick(mates).id }),
      () =>
        change({
          forkedFrom: maybe(0.8, () => ({
            type: pick(["run", "message"]),
            threadId: chance(0.3) ? "gone" : pick(mates).id,
          })),
        }),
      () => change({ createdBy: old.createdBy === "user" ? "agent" : "user" }),
      () => change({ archivedAt: old.archivedAt === null ? at(minute) : null }),
      () => change({ deletedAt: old.deletedAt === null ? at(minute) : null }),
      () => change({ source: { ...source(), purpose: purpose ? undefined : "advisor" } }),
      () => [...list, worker(`late-${(made += 1)}`, old.environmentId, old.projectId, list)],
      () => list.toSpliced(place, 1),
      // A thread goes and a sibling takes its place in the list.
      () => change({ id: `late-${(made += 1)}` }),
      // One id listed under two projects of a machine.
      () => [...list, { ...old, projectId: pick(PROJECTS) } as Shell],
    ];
    // Most real updates change what a thread is doing and nothing about where it belongs.
    return chance(0.4)
      ? change({ ...activity(), source: { ...source(), ...(purpose ? { purpose } : {}) } })
      : pick(moves)();
  };
  return { threads, members, update, chance, pick };
}

const SCOPES = [
  [
    ["one", "big"],
    ["two", "big"],
    ["three", "big"],
    ["one", "side"],
  ],
  [["two", "side"]],
  [
    ["one", "tiny"],
    ["three", "tiny"],
  ],
  [],
] as const;

describe("attention kept between updates", () => {
  beforeEach(() => __resetProjectAttentionForTests());

  it("says what a full reading says after every kind of update", () => {
    // A run of seeds that between them reach every rule the kept reading follows.
    for (let seed = 155; seed < 395; seed += 1) {
      __resetProjectAttentionForTests();
      const { threads, members, update, chance, pick } = world(seed);
      const scopes = SCOPES.map((places) => members(places));
      const rules: readonly (AttentionRaise | undefined)[] = [
        undefined,
        () => true,
        (thread, owner) => (thread.environmentId.length + owner.length) % 2 === 0,
      ];
      let raises = pick(rules);
      let list: readonly Shell[] = threads;
      let shown: { attention: ProjectAttention; roots: readonly AttentionRoot[] }[] = [];
      const archived = threads
        .slice(0, 3)
        .map((t) => ({ ...t, id: `old-${t.id}`, archivedAt: at(1) }) as unknown as Shell);
      for (let step = 0; step < 16 && list.length > 0; step += 1) {
        const where = `seed ${seed}, step ${step}`;
        const next = scopes.flatMap((scope, which) =>
          // The project page reads the same threads after archived rows of its own.
          (which === 0 ? [list, [...archived, ...list]] : [list]).map((read) => {
            const attention = attentionOf(scope, read, raises);
            const roots = projectAttentionRoots(read, scope);
            expect(attention, `${where}, scope ${which}`).toStrictEqual(
              aggregateProjectAttention({ members: scope, roots, threads: read, raises }),
            );
            return { attention, roots: [...attention.roots] };
          }),
        );
        for (const { attention, roots } of shown)
          expect(attention.roots, `${where} changed an earlier answer`).toStrictEqual(roots);
        shown = next;
        if (chance(0.15)) scopes[step % 3] = members(SCOPES[step % 3]!);
        if (chance(0.1)) raises = pick(rules);
        list = update(list);
      }
    }
  });

  it("follows a lead that another project holds", () => {
    const { threads } = world(1);
    const row = threads.find((t) => t.id.startsWith("project-coordinator:"))!;
    const place = {
      environmentId: "one",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
    };
    const lead = {
      ...row,
      ...place,
      id: "project-coordinator:side",
      projectId: "side",
      runtime: null,
    };
    const asker = {
      ...lead,
      id: "asker",
      projectId: "big",
      createdBy: "agent",
      lineage: { parentThreadId: lead.id, relationshipToParent: "subagent", rootThreadId: null },
      source: {
        creationSource: "provider",
        pendingRuntimeRequest: {
          id: "q",
          kind: "user_input",
          createdAt: null,
          unreadablePage: true,
        },
      },
    };
    const members = [
      {
        environmentId: "one",
        projectId: "big",
        coordinatorThreadId: null,
        freshness: "live",
        includeUserRoots: true,
      },
    ] as AttentionMember[];
    const read = (runtime: unknown) =>
      attentionOf(members, [{ ...lead, runtime }, asker] as unknown as Shell[]).roots[0]!;
    // The lead's own run settles the question, so its row reads differently while it runs.
    expect(read(null)).not.toStrictEqual(read({ status: "running" }));
  });
});
