// @effect-diagnostics nodeBuiltinImport:off - disposable real Git fixtures only.
/**
 * Threads started by other threads (2068): each carries its parent's id inside
 * its own, so its run ids and turn keys outgrow what a handoff may send. They
 * move all the same, to this release and to an earlier one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  HandoffPlanRow,
  HandoffTransferDocument,
  HandoffTransferTrigger,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { worktreeSetManifestPath } from "../worktreeSet.ts";
import { threadTurnKey, TURN_KEY_MAX, triggerRunId } from "./handoffIds.ts";
import { HandoffDocument } from "./handoffState.ts";
import { makeRig, type RigMachine } from "./handoffTransfer.test.fixture.ts";
import { HANDOFF_CAPABILITIES, HANDOFF_CONTEXT_FIT_CAPABILITY } from "./handoffWire.ts";
import { automaticStartRefusal } from "./HandoffTransferRunner.ts";

const temporary: Array<string> = [];
afterEach(() => {
  for (const path of temporary.splice(0))
    NodeFS.rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const encodeDocument = Schema.encodeSync(HandoffDocument);
const encodeTransfers = Schema.encodeSync(HandoffTransferDocument);
const encodeTrigger = Schema.encodeSync(HandoffTransferTrigger);
const encodePlanRow = Schema.encodeSync(HandoffPlanRow);

const machineCall = "00000000-0000-4000-8000-000000000000";
const delegated = (request: string) =>
  `thread:delegated-task:${encodeURIComponent(`command:mcp:${machineCall}:${request}`)}`;
const runOf = (threadId: string, ordinal = 1) =>
  `run:thread:${encodeURIComponent(threadId)}:ordinal:${ordinal}`;

/** The shapes and lengths of real ones that could not move. */
const worker = delegated("delegate-task:release-notes-video-proof-to-pages-20261226");
const advisor = delegated(`advisor-consult:${encodeURIComponent(runOf(worker, 24))}:1`);

/** An earlier build of the same handoff, which keeps the bounds this one sends within. */
const earlier = HANDOFF_CAPABILITIES.filter((name) => name !== HANDOFF_CONTEXT_FIT_CAPABILITY);

describe("a thread started by another thread", () => {
  it.effect.each([
    ["one level down", worker, false],
    ["one level down, to an earlier release", worker, true],
    ["an advisor inside a delegated task", advisor, false],
    ["an advisor inside a delegated task, to an earlier release", advisor, true],
  ] as const)("moves: %s", ([, id, older]) =>
    Effect.gen(function* () {
      const rig = yield* makeRig(temporary, [
        { name: "a" },
        { name: "b", ...(older ? { capabilities: earlier } : {}) },
      ]);
      const [a, b] = rig.machines as [RigMachine, RigMachine];
      const threadId = ThreadId.make(id);
      const runId = runOf(id);
      expect(`${id}/${runId}`.length).toBeGreaterThan(TURN_KEY_MAX);
      rig.addThread(a, threadId);
      const thread = a.threads.get(threadId)!;
      thread.latestRunId = runId;
      const key = threadTurnKey(threadId, runId);
      thread.sideEffects = [
        {
          turnKey: key,
          kind: "git-push",
          target: "owner/repo#branch",
          epoch: 1,
          environmentId: a.environmentId,
          at: "2026-11-19T14:00:00.000Z",
          result: "done",
        },
      ];
      const moved = yield* a.moves.handOff({
        threadId,
        destinationEnvironmentId: b.environmentId,
      });
      expect(a.document.threads[threadId]?.continuedOn?.threadId).toBe(moved.threadId);
      // What the turn already did is found again there, under the same key.
      expect(
        b.document.threads[moved.threadId]?.sideEffects.map((effect) => effect.turnKey),
      ).toEqual([key]);
      // Both machines can save what they hold.
      for (const machine of [a, b]) {
        encodeDocument(machine.document);
        encodeTransfers(machine.transfers.document);
      }
    }),
  );

  it("keeps short keys as they were, and tells long ones apart", () => {
    expect(threadTurnKey("thread:one", "run-1")).toBe("thread:one/run-1");
    const key = threadTurnKey(advisor, runOf(advisor, 1));
    expect(key).toHaveLength(TURN_KEY_MAX);
    expect(key).toBe(threadTurnKey(advisor, runOf(advisor, 1)));
    expect(key).not.toBe(threadTurnKey(advisor, runOf(advisor, 2)));
  });

  it("is matched to the run an automatic move was decided for", () => {
    const runId = runOf(advisor);
    expect(runId.length).toBeGreaterThan(256);
    const trigger = { kind: "automatic" as const, runId: triggerRunId(runId) };
    encodeTrigger(trigger);
    const refusal = (current: string) =>
      automaticStartRefusal({ trigger, mode: "on", runId: current, disposition: "resume" });
    expect(refusal(runId)).toBeNull();
    expect(refusal(runOf(advisor, 2))).not.toBeNull();
  });

  it("is listed in the plan under its own id", () => {
    const row = {
      kind: "thread" as const,
      id: advisor,
      title: "Release notes",
      projectId: "project-a" as HandoffPlanRow["projectId"],
      group: "running" as const,
      ticked: true,
      canTick: true,
      disposition: "resume" as const,
      stay: null,
      reason: null,
    };
    expect(advisor.length).toBeGreaterThan(256);
    expect(encodePlanRow(row).id).toBe(advisor);
  });
});

describe("a thread whose worktree is gone", () => {
  const git = (cwd: string, ...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
  const lost = ThreadId.make("thread:lost");
  const next = ThreadId.make("thread:next");

  it.effect.each([
    ["another checkout of the repository still holds it", true, true],
    ["the same, and the thread no longer names the folder", true, false],
    ["nothing here holds it", false, true],
  ] as const)("never stops the other threads' copies: %s", ([, kept, named]) =>
    Effect.gen(function* () {
      const rig = yield* makeRig(temporary);
      const [a, b] = rig.machines as [RigMachine, RigMachine];
      const folder = NodePath.join(a.root, "..", "lost");
      if (kept) git(a.root, "worktree", "add", "-q", "-b", "lost", folder);
      else NodeChildProcess.execFileSync("git", ["clone", "-q", a.root, folder]);
      rig.addThread(a, lost);
      rig.addThread(a, next);
      const thread = a.threads.get(lost)!;
      thread.worktreePath = folder;
      NodeFS.writeFileSync(NodePath.join(folder, "app.ts"), "export const a = 2;\n");
      // Each has a checkpoint that no machine has a copy of.
      rig.network.rule = () => "lose-request";
      for (const threadId of [lost, next]) {
        yield* a.moves
          .preflight({ destinationEnvironmentId: b.environmentId, threadIds: [threadId] })
          .pipe(Effect.exit);
      }
      yield* rig.restart(a);
      rig.network.rule = null;
      NodeFS.rmSync(folder, { recursive: true, force: true });
      if (!named) thread.worktreePath = null;
      const copies = () =>
        Object.values(b.document.incoming).map((replica) => replica.sourceThreadId);
      expect(copies()).toEqual([]);

      yield* a.moves.replicate;
      expect(copies().toSorted()).toEqual(kept ? [lost, next] : [next]);
      const tried = rig.callsOf("negotiate").length;
      // What failed waits for its retry instead of failing again on every tick.
      yield* a.moves.replicate;
      expect(rig.callsOf("negotiate")).toHaveLength(tried);
    }),
  );

  it.effect("waits for its retry when the copy is refused before anything is sent", () =>
    Effect.gen(function* () {
      const rig = yield* makeRig(temporary);
      const [a, b] = rig.machines as [RigMachine, RigMachine];
      const folder = NodePath.join(a.root, "..", "lost");
      git(a.root, "worktree", "add", "-q", "-b", "lost", folder);
      rig.addThread(a, lost);
      a.threads.get(lost)!.worktreePath = folder;
      rig.network.rule = () => "lose-request";
      yield* a.moves
        .preflight({ destinationEnvironmentId: b.environmentId, threadIds: [lost] })
        .pipe(Effect.exit);
      yield* rig.restart(a);
      rig.network.rule = null;
      const tried = rig.callsOf("negotiate").length;
      const manifest = worktreeSetManifestPath(folder, NodePath);
      NodeFS.writeFileSync(manifest, "not a list of repositories");
      yield* a.moves.replicate;
      NodeFS.rmSync(manifest);

      yield* a.moves.replicate;
      expect(rig.callsOf("negotiate")).toHaveLength(tried);
      // A restart forgets the wait, so the copy is made: only the wait held it back.
      yield* rig.restart(a);
      yield* a.moves.replicate;
      expect(Object.values(b.document.incoming).map((replica) => replica.sourceThreadId)).toEqual([
        lost,
      ]);
    }),
  );
});
