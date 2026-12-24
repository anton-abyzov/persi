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

  it("does not depend on rule order", () => {
    assert.equal(openCodeSessionTier(rules("full-access").toReversed()), "full-access");
    const edits = rules("auto-accept-edits");
    assert.equal(openCodeSessionTier(edits.toReversed()), "auto-accept-edits");
  });

  it("has no tier for a session without rules", () => {
    assert.isUndefined(openCodeSessionTier(undefined));
    assert.isUndefined(openCodeSessionTier([]));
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

  it("keeps the session on a raise, the same mode or an unknown tier", () => {
    assert.isNull(lowering(rules("approval-required"), "full-access"));
    assert.isNull(lowering(rules("auto"), "approval-required"));
    assert.isNull(lowering(rules("full-access"), "full-access"));
    assert.isNull(lowering(undefined, "approval-required"));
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
  const make = (abortDescendants: () => Effect.Effect<void, string>) =>
    makeOpenCodeSessionLowering({
      driver: ProviderDriverKind.make("opencode"),
      rulesFor: openCodePermissionRules,
      abortDescendants,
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
        "Permissions were lowered from Full access to Supervised, so OpenCode started a new session. It got a summary of this thread, not its full history. The old session's background tasks could not be stopped and may still be running.",
      );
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
});
