import { assert, describe, it } from "@effect/vitest";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { openCodeSessionLowering, openCodeSessionTier } from "./OpenCodeSessionMode.ts";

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

  it("keeps the session on a raise, the same mode or an unknown tier", () => {
    assert.isNull(lowering(rules("auto-accept-edits"), "auto"));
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
