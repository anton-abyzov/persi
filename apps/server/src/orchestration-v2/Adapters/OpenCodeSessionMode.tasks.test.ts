import { assert, describe, it } from "@effect/vitest";
import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import {
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { makeOpenCodeSessionLowering } from "./OpenCodeSessionMode.ts";

// Round 7, finding 3: OpenCode's task tool resumes any session by task_id,
// and a fork copies the task outputs that name them.
type Mode = ProviderAdapterV2RuntimePolicy["runtimeMode"];
const policy = (runtimeMode: Mode) =>
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
  });
const rules = (runtimeMode: Mode) => openCodePermissionRules(policy(runtimeMode));
const TASK_DENY = { permission: "task", pattern: "*", action: "deny" } as const;
const providerThreadId = ProviderThreadId.make("provider-thread:opencode:tasks");
const turn = {
  threadId: ThreadId.make("thread-tasks"),
  runId: RunId.make("run-tasks"),
  rootNodeId: NodeId.make("node-tasks"),
  providerThreadId,
  providerTurnId: ProviderTurnId.make("provider-turn-tasks"),
  startedAt: DateTime.makeUnsafe(0),
};
const taskHistory = [{ parts: [{ type: "tool", tool: "task", state: { status: "completed" } }] }];

const make = (
  input: {
    readonly messages?: ReadonlyArray<{ readonly parts: ReadonlyArray<unknown> }>;
    readonly messagesFail?: boolean;
    /** The server's Task children are not kept within the turn's rules, so Task is denied. */
    readonly uncontained?: boolean;
  } = {},
) => {
  const control = { abortFails: false };
  const log = {
    aborted: [] as Array<string>,
    narrowed: [] as Array<readonly [string, PermissionRuleset]>,
    read: [] as Array<string>,
  };
  const lowering = makeOpenCodeSessionLowering({
    driver: ProviderDriverKind.make("opencode"),
    rulesFor:
      input.uncontained === true
        ? (runtimePolicy) => [...openCodePermissionRules(runtimePolicy), TASK_DENY]
        : openCodePermissionRules,
    abortSessionTree: (rootId: string) =>
      Effect.suspend(() => {
        log.aborted.push(rootId);
        return control.abortFails ? Effect.fail("session.abort 502") : Effect.void;
      }),
    listChildren: () => Effect.succeed([]),
    narrowSession: (sessionId: string, permission: PermissionRuleset) =>
      Effect.sync(() => void log.narrowed.push([sessionId, permission])),
    listMessages: (sessionId: string) =>
      Effect.suspend(() => {
        log.read.push(sessionId);
        return input.messagesFail === true
          ? Effect.fail("session.messages 502")
          : Effect.succeed(input.messages ?? []);
      }),
    isNotFound: () => false,
    turnItemId: ({ nativeItemId }) => TurnItemId.make(nativeItemId),
    itemOrdinal: () => 0,
  });
  return { control, log, lowering };
};
const message = (event: ReturnType<ReturnType<typeof make>["lowering"]["takeNotice"]>) =>
  event?.type === "turn_item.updated" && event.turnItem.type === "system_notice"
    ? event.turnItem.message
    : undefined;

describe("OpenCode fork whose history names Task sessions", () => {
  it.effect("denies Task in a Supervised user fork and keeps the deny on later writes", () =>
    Effect.gen(function* () {
      const { log, lowering } = make({ messages: taskHistory });
      const forked = yield* lowering.forkRules({
        forkId: "ses_fork",
        runtimePolicy: policy("approval-required"),
        imported: false,
      });
      assert.deepEqual(forked, [...rules("approval-required"), TASK_DENY]);
      assert.deepEqual(log.read, ["ses_fork"]);
      // A later lowering narrows the fork with the deny again.
      yield* Effect.exit(
        lowering.refuseWiderSession({
          providerThreadId,
          session: { id: "ses_fork", permission: rules("full-access") },
          runtimePolicy: policy("approval-required"),
        }),
      );
      assert.deepEqual(log.narrowed, [["ses_fork", [...rules("approval-required"), TASK_DENY]]]);
      // So does a rewind of it, which is then the thread's own.
      assert.deepEqual(
        lowering.rewindRules({
          sourceId: "ses_fork",
          forkId: "ses_rewound",
          runtimePolicy: policy("auto"),
        }),
        [...rules("auto"), TASK_DENY],
      );
      assert.isTrue(lowering.ownsTask("ses_rewound", "ses_fork"));
    }),
  );

  it.effect("refuses an imported fork below Full access so a fresh session starts", () =>
    Effect.gen(function* () {
      const { lowering } = make({ messages: taskHistory });
      const exit = yield* Effect.exit(
        lowering.forkRules({
          forkId: "ses_import",
          runtimePolicy: policy("approval-required"),
          imported: true,
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) assert.include(String(exit.cause), "OpenCodeSessionLoweredError");
    }),
  );

  it.effect("denies Task when the fork's history could not be read", () =>
    Effect.gen(function* () {
      const { lowering } = make({ messagesFail: true });
      const forked = yield* lowering.forkRules({
        forkId: "ses_fork",
        runtimePolicy: policy("auto-accept-edits"),
        imported: false,
      });
      assert.deepEqual(forked.at(-1), TASK_DENY);
    }),
  );

  it.effect("keeps the turn's rules for a fork without tasks or with Full access", () =>
    Effect.gen(function* () {
      const plain = make({ messages: [{ parts: [{ type: "text" }] }] });
      assert.deepEqual(
        yield* plain.lowering.forkRules({
          forkId: "ses_fork",
          runtimePolicy: policy("approval-required"),
          imported: true,
        }),
        rules("approval-required"),
      );
      const full = make({ messages: taskHistory });
      assert.deepEqual(
        yield* full.lowering.forkRules({
          forkId: "ses_fork",
          runtimePolicy: policy("full-access"),
          imported: true,
        }),
        rules("full-access"),
      );
      assert.deepEqual(full.log.read, []);
      assert.deepEqual(
        plain.lowering.rewindRules({
          sourceId: "ses_root",
          forkId: "ses_rewound",
          runtimePolicy: policy("approval-required"),
        }),
        rules("approval-required"),
      );
    }),
  );

  it.effect("carries a deny the rewound session holds into its fork", () =>
    Effect.gen(function* () {
      // The deny is stored in OpenCode, so it outlives this runtime's memory.
      const { lowering } = make();
      yield* lowering.windDownRewound({
        providerThreadId,
        sessionId: "ses_old",
        runtimePolicy: policy("approval-required"),
        getSession: (id: string) =>
          Effect.succeed({ id, permission: [...rules("approval-required"), TASK_DENY] }),
      });
      assert.deepEqual(
        lowering.rewindRules({
          sourceId: "ses_old",
          forkId: "ses_rewound",
          runtimePolicy: policy("approval-required"),
        }),
        [...rules("approval-required"), TASK_DENY],
      );
    }),
  );
});

describe("OpenCode Task child of another thread", () => {
  it("owns only the root's children and those of sessions it rewound from", () => {
    const { lowering } = make();
    assert.isTrue(lowering.ownsTask("ses_root", "ses_root"));
    assert.isFalse(lowering.ownsTask("ses_root", "ses_other_root"));
    assert.isFalse(lowering.ownsTask("ses_root", undefined));
  });

  it.effect("stops the turn that resumed a wider child it does not own, and leaves its rules", () =>
    Effect.gen(function* () {
      // A backstop: Task is denied where the server does not keep children
      // within the turn's rules, so it only fires if one ran anyway.
      const { log, lowering } = make({ uncontained: true });
      yield* lowering.foreignTask({
        providerThreadId,
        rootId: "ses_root",
        child: { id: "ses_foreign", permission: rules("full-access") },
        childRules: rules("approval-required"),
        runtimePolicy: policy("approval-required"),
      });
      assert.deepEqual(log.aborted, ["ses_root"]);
      assert.deepEqual(log.narrowed, []);
      assert.include(message(lowering.takeNotice(turn, "ses_root")), "another thread");
    }),
  );

  it.effect("leaves a foreign child alone when it holds no more than the turn would give", () =>
    Effect.gen(function* () {
      const { log, lowering } = make({ uncontained: true });
      yield* lowering.foreignTask({
        providerThreadId,
        rootId: "ses_root",
        child: { id: "ses_foreign", permission: rules("approval-required") },
        childRules: rules("full-access"),
        runtimePolicy: policy("full-access"),
      });
      assert.deepEqual(log.aborted, []);
      assert.isUndefined(lowering.takeNotice(turn, "ses_root"));
    }),
  );

  it.effect("stops the turn on a wider foreign child even where the turn allows Task", () =>
    Effect.gen(function* () {
      // Round 9, finding A: OpenCode 1.17 and later keep a resumed session's
      // stored rules, so a server's config does not hold it within the turn.
      const { log, lowering } = make();
      const failed = yield* lowering.foreignTask({
        providerThreadId,
        rootId: "ses_root",
        child: { id: "ses_foreign", permission: [TASK_DENY] },
        childRules: rules("approval-required"),
        runtimePolicy: policy("approval-required"),
      });
      assert.isUndefined(failed);
      assert.deepEqual(log.aborted, ["ses_root"]);
      assert.include(message(lowering.takeNotice(turn, "ses_root")), "another thread");
    }),
  );

  it.effect("writes only on its own child, and treats a foreign child's children as foreign", () =>
    Effect.gen(function* () {
      const { lowering } = make();
      const writes: Array<string> = [];
      const child = (id: string, parentID: string, related = false) =>
        lowering.taskChild({
          providerThreadId,
          rootId: "ses_root",
          related,
          child: { id, parentID, permission: rules("approval-required") },
          childRules: rules("approval-required"),
          runtimePolicy: policy("approval-required"),
          write: Effect.sync(() => void writes.push(id)),
        });
      yield* child("ses_own", "ses_root");
      yield* child("ses_own_grandchild", "ses_own", true);
      yield* child("ses_foreign", "ses_other_root");
      // Registered as related once seen, but another thread's all the same.
      yield* child("ses_foreign_child", "ses_foreign", true);
      assert.deepEqual(writes, ["ses_own", "ses_own_grandchild"]);
    }),
  );
});

describe("OpenCode Task backstop whose stop fails", () => {
  // Round 9, finding B: the turn fails, and the stop runs again before the
  // next prompt, since a warm runtime skips the resume check.
  const foreign = { id: "ses_foreign", permission: rules("full-access") };
  const root = { providerThread: { id: providerThreadId }, nativeSessionId: "ses_root" };

  it.effect("fails the turn and stops again before the next prompt until it succeeds", () =>
    Effect.gen(function* () {
      const { control, log, lowering } = make();
      control.abortFails = true;
      const failed = yield* lowering.foreignTask({
        providerThreadId,
        rootId: "ses_root",
        child: foreign,
        childRules: rules("approval-required"),
        runtimePolicy: policy("approval-required"),
      });
      assert.include(failed?.message, "could not be stopped");
      const recheck = lowering.recheck(root, policy("approval-required"));
      assert.include((yield* recheck)?.message, "could not be stopped");
      assert.deepEqual(log.aborted, ["ses_root", "ses_root"]);
      control.abortFails = false;
      assert.isUndefined(yield* recheck);
      // Done once it succeeded.
      assert.isUndefined(yield* recheck);
      assert.deepEqual(log.aborted, ["ses_root", "ses_root", "ses_root"]);
    }),
  );

  it.effect(
    "fails the turn when a child its turn denies cannot be stopped, and writes nothing",
    () =>
      Effect.gen(function* () {
        const { control, log, lowering } = make({ uncontained: true });
        control.abortFails = true;
        const writes: Array<string> = [];
        const failed = yield* lowering.taskChild({
          providerThreadId,
          rootId: "ses_root",
          related: false,
          child: { id: "ses_child", parentID: "ses_root" },
          childRules: rules("approval-required"),
          runtimePolicy: policy("approval-required"),
          write: Effect.sync(() => void writes.push("ses_child")),
        });
        assert.include(failed?.message, "could not be stopped");
        assert.deepEqual(writes, []);
        assert.deepEqual(log.aborted, ["ses_root"]);
        assert.include(
          (yield* lowering.recheck(root, policy("approval-required")))?.message,
          "could not be stopped",
        );
      }),
  );

  it.effect("leaves Full access turns as they are", () =>
    Effect.gen(function* () {
      const { control, log, lowering } = make();
      control.abortFails = true;
      const failed = yield* lowering.foreignTask({
        providerThreadId,
        rootId: "ses_root",
        child: foreign,
        childRules: rules("full-access"),
        runtimePolicy: policy("full-access"),
      });
      assert.isUndefined(failed);
      assert.isUndefined(yield* lowering.recheck(root, policy("full-access")));
      assert.deepEqual(log.aborted, []);
    }),
  );
});

describe("OpenCode sessions below another thread's Task child", () => {
  it("counts every session below a foreign one as foreign", () => {
    const { lowering } = make();
    lowering.relate(["ses_kid"], "ses_root");
    assert.isFalse(lowering.isForeign("ses_kid"));
    return Effect.runPromise(
      lowering
        .foreignTask({
          providerThreadId,
          rootId: "ses_root",
          child: { id: "ses_foreign", permission: rules("approval-required") },
          childRules: rules("approval-required"),
          runtimePolicy: policy("approval-required"),
        })
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              lowering.relate(["ses_foreign_kid", "ses_foreign_grandkid"], "ses_foreign");
              assert.isTrue(lowering.isForeign("ses_foreign_kid"));
              assert.isTrue(lowering.isForeign("ses_foreign_grandkid"));
              assert.isFalse(lowering.ownsTask("ses_root", "ses_foreign_kid", true));
            }),
          ),
        ),
    );
  });
});
