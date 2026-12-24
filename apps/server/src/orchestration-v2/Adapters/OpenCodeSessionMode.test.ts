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
  const make = (abortSessionTree: (rootId: string) => Effect.Effect<void, string>) =>
    makeOpenCodeSessionLowering({
      driver: ProviderDriverKind.make("opencode"),
      rulesFor: openCodePermissionRules,
      abortSessionTree,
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
        yield* unreadable(lowering, () => Effect.fail("session.get 502"), path);
        const notice = message(lowering.takeNotice(turn, "ses_new"));
        assert.include(notice, "could not read the old session's permissions");
        assert.include(notice, "could not be stopped and may still be running");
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
});
