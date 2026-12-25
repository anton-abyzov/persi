import { assert, describe, it } from "@effect/vitest";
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
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import {
  makeOpenCodeSessionLowering,
  openCodeSessionLowering,
  openCodeSessionTier,
} from "./OpenCodeSessionMode.ts";

type Mode = ProviderAdapterV2RuntimePolicy["runtimeMode"];

const rules = (runtimeMode: Mode, override: Partial<ProviderAdapterV2RuntimePolicy> = {}) =>
  openCodePermissionRules(
    ProviderAdapterV2RuntimePolicy.make({
      runtimeMode,
      interactionMode: "default",
      cwd: "/workspace",
      ...override,
    }),
  );

const lowering = (held: ReturnType<typeof rules> | undefined, mode: Mode) =>
  openCodeSessionLowering({ sessionRules: held, turnRules: rules(mode), runtimeMode: mode });

describe("OpenCode 1.x session tier", () => {
  it("reads the tier from the rules the adapter writes for each mode", () => {
    assert.equal(openCodeSessionTier(rules("full-access")), "full-access");
    assert.equal(openCodeSessionTier(rules("auto-accept-edits")), "auto-accept-edits");
    assert.equal(openCodeSessionTier(rules("auto")), "approval-required");
    assert.equal(openCodeSessionTier(rules("approval-required")), "approval-required");
  });

  it("reads Full access with asking rules and the advisor's read-only rules as narrower", () => {
    const granular = rules("full-access", { approvalPolicy: { granular: {} } });
    assert.equal(openCodeSessionTier(granular), "approval-required");
    const advisor = rules("full-access", {
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
    });
    assert.equal(openCodeSessionTier(advisor), "approval-required");
    const workspaceWrite = rules("approval-required", {
      approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: true },
    });
    assert.equal(openCodeSessionTier(workspaceWrite), "auto-accept-edits");
  });

  it("reads the rules in order: OpenCode applies the last rule that matches", () => {
    assert.equal(openCodeSessionTier(rules("full-access").toReversed()), "full-access");
    const edits = rules("auto-accept-edits");
    assert.equal(openCodeSessionTier(edits.toReversed()), "approval-required");
  });

  it("reads a session without rules as Full access: OpenCode's default agent allows", () => {
    assert.equal(openCodeSessionTier(undefined), "full-access");
    assert.equal(openCodeSessionTier([]), "full-access");
  });

  it("reads an explicit bash allow as Full access", () => {
    const bash = [
      ...rules("approval-required"),
      { permission: "bash", pattern: "*", action: "allow" as const },
    ];
    assert.equal(openCodeSessionTier(bash), "full-access");
  });
});

describe("OpenCode 1.x session lowering", () => {
  it("reports a turn mode below the session's tier", () => {
    assert.deepEqual(lowering(rules("full-access"), "approval-required"), {
      from: "full-access",
      to: "approval-required",
    });
    assert.deepEqual(lowering(rules("full-access"), "auto"), { from: "full-access", to: "auto" });
    assert.deepEqual(lowering(rules("auto-accept-edits"), "approval-required"), {
      from: "auto-accept-edits",
      to: "approval-required",
    });
  });

  it("reports Auto-accept edits to Auto as lowered: OpenCode asks before every edit in Auto", () => {
    assert.deepEqual(lowering(rules("auto-accept-edits"), "auto"), {
      from: "auto-accept-edits",
      to: "auto",
    });
  });

  it("compares the rules, not the mode's name, and names the rules a Full access turn gets", () => {
    const granular = rules("full-access", { approvalPolicy: { granular: {} } });
    assert.deepEqual(
      openCodeSessionLowering({
        sessionRules: rules("full-access"),
        turnRules: granular,
        runtimeMode: "full-access",
      }),
      { from: "full-access", to: "approval-required" },
    );
  });

  it("keeps the session on a raise or the same mode", () => {
    assert.isNull(lowering(rules("approval-required"), "full-access"));
    assert.isNull(lowering(rules("auto"), "approval-required"));
    assert.isNull(lowering(rules("full-access"), "full-access"));
    assert.isNull(lowering(undefined, "full-access"));
    assert.isNull(lowering([], "full-access"));
  });

  it("lowers a session without rules for any turn that is not Full access", () => {
    assert.deepEqual(lowering(undefined, "approval-required"), {
      from: "full-access",
      to: "approval-required",
    });
    assert.deepEqual(lowering([], "auto-accept-edits"), {
      from: "full-access",
      to: "auto-accept-edits",
    });
  });

  it("lowers a session with any allow rule the turn's rules do not grant", () => {
    const allow = (permission: string, pattern = "*") => ({
      permission,
      pattern,
      action: "allow" as const,
    });
    for (const extra of [
      allow("bash"),
      allow("webfetch"),
      allow("websearch"),
      allow("codesearch"),
      allow("external_directory"),
      allow("external_directory", "/elsewhere/*"),
      allow("doom_loop"),
    ]) {
      const held = [...rules("approval-required"), extra];
      assert.isNotNull(lowering(held, "approval-required"), `${extra.permission} ${extra.pattern}`);
    }
    // Network access lost under the same writable workspace.
    const workspace = (networkAccess: boolean) =>
      rules("approval-required", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess },
      });
    assert.isNotNull(
      openCodeSessionLowering({
        sessionRules: workspace(true),
        turnRules: workspace(false),
        runtimeMode: "approval-required",
      }),
    );
    assert.isNull(
      openCodeSessionLowering({
        sessionRules: workspace(false),
        turnRules: workspace(true),
        runtimeMode: "approval-required",
      }),
    );
  });

  it("keeps the session when the turn's own rules reach its tier", () => {
    const override = {
      approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    };
    const held = rules("approval-required", override);
    assert.isNull(
      openCodeSessionLowering({
        sessionRules: held,
        turnRules: rules("approval-required", override),
        runtimeMode: "approval-required",
      }),
    );
  });
});

describe("OpenCode 1.x lowering notice", () => {
  const providerThreadId = ProviderThreadId.make("provider-thread:opencode:notice");
  const turn = {
    threadId: ThreadId.make("thread-notice"),
    runId: RunId.make("run-notice"),
    rootNodeId: NodeId.make("node-notice"),
    providerThreadId,
    providerTurnId: ProviderTurnId.make("provider-turn-notice"),
    startedAt: DateTime.makeUnsafe(0),
  };
  type Session = { readonly id: string; readonly permission?: ReturnType<typeof rules> };
  const make = (
    abortSessionTree: (rootId: string) => Effect.Effect<void, string>,
    tree: {
      readonly children?: Readonly<Record<string, ReadonlyArray<Session>>>;
      readonly narrowed?: Array<readonly [string, ReturnType<typeof rules>]>;
      readonly listed?: Array<string>;
      readonly listFails?: boolean;
      readonly narrowFails?: ReadonlyArray<string>;
      readonly messages?: Readonly<
        Record<string, ReadonlyArray<{ readonly parts: ReadonlyArray<unknown> }>>
      >;
      readonly messagesFail?: boolean;
    } = {},
  ) =>
    makeOpenCodeSessionLowering({
      driver: ProviderDriverKind.make("opencode"),
      rulesFor: openCodePermissionRules,
      abortSessionTree,
      listChildren: (sessionId: string) =>
        Effect.suspend(() => {
          tree.listed?.push(sessionId);
          return tree.listFails === true
            ? Effect.fail("session.children 502")
            : Effect.succeed(tree.children?.[sessionId] ?? []);
        }),
      narrowSession: (sessionId: string, permission: ReturnType<typeof rules>) =>
        Effect.suspend(() => {
          tree.narrowed?.push([sessionId, permission]);
          return tree.narrowFails?.includes(sessionId) === true
            ? Effect.fail("session.update 502")
            : Effect.void;
        }),
      listMessages: (sessionId: string) =>
        tree.messagesFail === true
          ? Effect.fail("session.messages 502")
          : Effect.succeed(tree.messages?.[sessionId] ?? []),
      isNotFound: (cause) => cause === "404",
      turnItemId: ({ nativeItemId }) => TurnItemId.make(nativeItemId),
      itemOrdinal: () => 0,
    });
  const refuse = (lowering: ReturnType<typeof make>) =>
    Effect.exit(
      lowering.refuseWiderSession({
        providerThreadId,
        session: { id: "ses_old", permission: rules("full-access") },
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      }),
    );
  const message = (event: ReturnType<ReturnType<typeof make>["takeNotice"]>) =>
    event?.type === "turn_item.updated" && event.turnItem.type === "system_notice"
      ? event.turnItem.message
      : undefined;

  it.effect("says the old session's tasks may still run when stopping them failed", () =>
    Effect.gen(function* () {
      const lowering = make(() => Effect.fail("session.children timed out"));
      yield* refuse(lowering);
      assert.equal(
        message(lowering.takeNotice(turn, "ses_new")),
        "Permissions were lowered from Full access to Supervised, so OpenCode started a new session. It got a summary of this thread, not its full history. The old session and its background tasks could not be stopped and may still be running.",
      );
    }),
  );

  it.effect("trusts the rules it wrote when the server omits a session's rules", () =>
    Effect.gen(function* () {
      const lowering = make(() => Effect.void);
      const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: "/workspace",
      });
      lowering.remember("ses_mine", rules("approval-required"));
      const kept = yield* Effect.exit(
        lowering.refuseWiderSession({
          providerThreadId,
          session: { id: "ses_mine" },
          runtimePolicy,
        }),
      );
      assert.isTrue(Exit.isSuccess(kept));
      const refused = yield* Effect.exit(
        lowering.refuseWiderSession({
          providerThreadId,
          session: { id: "ses_unknown" },
          runtimePolicy,
        }),
      );
      assert.isTrue(Exit.isFailure(refused));
    }),
  );

  it.effect("forgets a lowering when a turn starts on the refused session", () =>
    Effect.gen(function* () {
      const lowering = make(() => Effect.void);
      yield* refuse(lowering);
      assert.isUndefined(lowering.takeNotice(turn, "ses_old"));
      // A later replacement for another reason must not claim a lowering.
      assert.isUndefined(lowering.takeNotice(turn, "ses_later"));
    }),
  );

  const supervisedPolicy = ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const unreadable = (
    lowering: ReturnType<typeof make>,
    getSession: () => Effect.Effect<never, string>,
    path: "replaced" | "rewound",
  ) =>
    path === "replaced"
      ? lowering.windDownReplaced({
          providerThreadId,
          replacedSessionId: "ses_old",
          runtimePolicy: supervisedPolicy,
          getSession,
        })
      : lowering.windDownRewound({
          providerThreadId,
          sessionId: "ses_old",
          runtimePolicy: supervisedPolicy,
          getSession,
        });

  for (const path of ["replaced", "rewound"] as const) {
    it.effect(`stops a ${path} session whose rules could not be read`, () =>
      Effect.gen(function* () {
        const aborted: Array<string> = [];
        const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)));
        yield* unreadable(lowering, () => Effect.fail("session.get 502"), path);
        assert.deepEqual(aborted, ["ses_old"]);
        const notice = message(lowering.takeNotice(turn, "ses_new"));
        assert.include(notice, "could not read the old session's permissions");
        assert.include(notice, "the old session and its background tasks were stopped");
      }),
    );

    it.effect(`warns when a ${path} session could be neither read nor stopped`, () =>
      Effect.gen(function* () {
        const lowering = make(() => Effect.fail("session.abort 502"));
        const exit = yield* Effect.exit(
          unreadable(lowering, () => Effect.fail("session.get 502"), path),
        );
        if (path === "rewound") {
          // The rewind is refused at once, so the warning is never lost and
          // the old session stays the thread's, to be stopped on its next turn.
          assert.isTrue(Exit.isFailure(exit));
          assert.isUndefined(lowering.takeNotice(turn, "ses_new"));
          return;
        }
        const notice = message(lowering.takeNotice(turn, "ses_new"));
        assert.include(notice, "could not read the old session's permissions");
        assert.include(notice, "could not be stopped and may still be running");
      }),
    );

    it.effect(`leaves a ${path} session's rules alone when it could not be stopped`, () =>
      Effect.gen(function* () {
        // Narrowing an unstopped session would hide it from the next check
        // while its running loop keeps the wide rules it read (2026 round 4 recheck).
        const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
        const lowering = make(() => Effect.fail("session.abort 502"), {
          narrowed,
          children: { ses_old: [{ id: "ses_child", permission: rules("full-access") } as Session] },
        });
        yield* Effect.exit(unreadable(lowering, () => Effect.fail("session.get 502"), path));
        assert.deepEqual(narrowed, []);
      }),
    );

    it.effect(`stops a ${path} session whose read timed out`, () =>
      Effect.gen(function* () {
        const aborted: Array<string> = [];
        const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)));
        const fiber = yield* Effect.forkChild(unreadable(lowering, () => Effect.never, path));
        yield* TestClock.adjust("16 seconds");
        yield* Fiber.join(fiber);
        assert.deepEqual(aborted, ["ses_old"]);
        assert.include(
          message(lowering.takeNotice(turn, "ses_new")),
          "could not read the old session's permissions",
        );
      }),
    );

    it.effect(`leaves a ${path} session alone when OpenCode no longer has it`, () =>
      Effect.gen(function* () {
        const aborted: Array<string> = [];
        const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)));
        yield* unreadable(lowering, () => Effect.fail("404"), path);
        assert.deepEqual(aborted, []);
        assert.isUndefined(lowering.takeNotice(turn, "ses_new"));
      }),
    );
  }

  it.effect("leaves an unreadable session alone for a Full access turn", () =>
    Effect.gen(function* () {
      const aborted: Array<string> = [];
      const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)));
      yield* lowering.windDownReplaced({
        providerThreadId,
        replacedSessionId: "ses_old",
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
        getSession: () => Effect.fail("session.get 502"),
      });
      assert.deepEqual(aborted, []);
      assert.isUndefined(lowering.takeNotice(turn, "ses_new"));
    }),
  );
  it.effect("narrows a lowered session and its Task children to the turn's rules", () =>
    Effect.gen(function* () {
      // OpenCode's task tool resumes any session by its task_id with the
      // rules it holds, so a stopped wider session must not keep them.
      const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
      const lowering = make(() => Effect.void, {
        children: { ses_old: [{ id: "ses_task" }] },
        narrowed,
      });
      yield* refuse(lowering);
      assert.deepEqual(narrowed, [
        ["ses_old", rules("approval-required")],
        ["ses_task", rules("approval-required")],
      ]);
    }),
  );

  const keptRoot = (lowering: ReturnType<typeof make>) =>
    Effect.exit(
      lowering.refuseWiderSession({
        providerThreadId,
        session: { id: "ses_root", permission: rules("approval-required") },
        runtimePolicy: supervisedPolicy,
      }),
    );

  it.effect("stops and narrows a Task child wider than the turn when the root is kept", () =>
    Effect.gen(function* () {
      // Raised to Full access, then lowered: the root kept its Supervised
      // rules, a Task child got Full access rules.
      const aborted: Array<string> = [];
      const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
      const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)), {
        children: {
          ses_root: [
            { id: "ses_full_child", permission: rules("full-access") },
            { id: "ses_supervised_child", permission: rules("approval-required") },
          ],
          ses_full_child: [{ id: "ses_grandchild", permission: rules("full-access") }],
        },
        narrowed,
      });
      assert.isTrue(Exit.isSuccess(yield* keptRoot(lowering)));
      assert.deepEqual(aborted, ["ses_full_child"]);
      assert.deepEqual(narrowed, [
        ["ses_full_child", rules("approval-required")],
        ["ses_grandchild", rules("approval-required")],
      ]);
      assert.equal(
        message(lowering.takeNotice(turn, "ses_root")),
        "Background tasks that held wider permissions than Supervised were stopped and now have Supervised permissions.",
      );
      assert.isUndefined(lowering.takeNotice(turn, "ses_root"));
    }),
  );

  it.effect("warns when a wider Task child of a kept root could not be stopped", () =>
    Effect.gen(function* () {
      const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
      const lowering = make(() => Effect.fail("session.abort 502"), {
        narrowed,
        children: { ses_root: [{ id: "ses_full_child", permission: rules("full-access") }] },
      });
      // The resume is refused, so it is never marked loaded: the turn starts
      // a new session and the old one is checked again (round 7, finding 2).
      assert.isTrue(Exit.isFailure(yield* keptRoot(lowering)));
      assert.equal(
        message(lowering.takeNotice(turn, "ses_root")),
        "Background tasks that held wider permissions than Supervised could not be stopped and may still be running.",
      );
      // Left wide, so the next turn finds it again and retries the stop.
      assert.deepEqual(narrowed, []);
    }),
  );

  it.effect("leaves a kept root's Task children alone when none is wider", () =>
    Effect.gen(function* () {
      const aborted: Array<string> = [];
      const listed: Array<string> = [];
      const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)), {
        children: { ses_root: [{ id: "ses_child", permission: rules("approval-required") }] },
        listed,
      });
      assert.isTrue(Exit.isSuccess(yield* keptRoot(lowering)));
      assert.deepEqual(aborted, []);
      assert.deepEqual(listed, ["ses_root", "ses_child"]);
      assert.isUndefined(lowering.takeNotice(turn, "ses_root"));
      // Nothing is wider than Full access, so a Full access turn lists nothing.
      const full: Array<string> = [];
      const raised = make(() => Effect.void, { listed: full });
      yield* raised.refuseWiderSession({
        providerThreadId,
        session: { id: "ses_root", permission: rules("approval-required") },
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        }),
      });
      assert.deepEqual(full, []);
    }),
  );
  const fullChildren = {
    ses_root: [
      { id: "ses_child_1", permission: rules("full-access") },
      { id: "ses_child_2", permission: rules("full-access") },
    ],
  };

  it.effect("tries to stop every wider Task child when one stop fails", () =>
    Effect.gen(function* () {
      const aborted: Array<string> = [];
      const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
      const lowering = make(
        (rootId) =>
          Effect.suspend(() => {
            aborted.push(rootId);
            return rootId === "ses_child_1" ? Effect.fail("session.abort 500") : Effect.void;
          }),
        { children: fullChildren, narrowed },
      );
      assert.isTrue(Exit.isFailure(yield* keptRoot(lowering)));
      assert.sameMembers(aborted, ["ses_child_1", "ses_child_2"]);
      // Nothing is narrowed while one of them may still run.
      assert.deepEqual(narrowed, []);
    }),
  );

  it.effect("refuses a kept root whose Task children could not be listed, after a retry", () =>
    Effect.gen(function* () {
      const listed: Array<string> = [];
      const lowering = make(() => Effect.void, { listFails: true, listed });
      const exit = yield* keptRoot(lowering);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(listed, ["ses_root", "ses_root"]);
      assert.include(
        message(lowering.takeNotice(turn, "ses_new")),
        "could not check this session's background tasks",
      );
    }),
  );

  it.effect("narrows every stopped Task child when one narrow fails, and refuses", () =>
    Effect.gen(function* () {
      const narrowed: Array<readonly [string, ReturnType<typeof rules>]> = [];
      const lowering = make(() => Effect.void, {
        children: fullChildren,
        narrowed,
        narrowFails: ["ses_child_1"],
      });
      assert.isTrue(Exit.isFailure(yield* keptRoot(lowering)));
      assert.sameMembers(
        narrowed.map(([id]) => id),
        ["ses_child_1", "ses_child_2"],
      );
    }),
  );

  it.effect("remembers the rules it narrowed a child to, for a server that omits them", () =>
    Effect.gen(function* () {
      // Round 7, finding 5: without the record each check stops it again.
      const aborted: Array<string> = [];
      const lowering = make((rootId) => Effect.sync(() => void aborted.push(rootId)), {
        children: { ses_root: [{ id: "ses_child_1" }] },
      });
      lowering.remember("ses_root", rules("approval-required"));
      const check = lowering.refuseWiderSession({
        providerThreadId,
        session: { id: "ses_root" },
        runtimePolicy: supervisedPolicy,
      });
      yield* check;
      yield* check;
      assert.deepEqual(aborted, ["ses_child_1"]);
    }),
  );
});
