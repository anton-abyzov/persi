import { assert, describe, it } from "@effect/vitest";

import { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";
import { sessionPolicyChange } from "./checkoutTrustSessions.ts";

const policy = (
  runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"],
  untrusted: boolean,
): ProviderAdapterV2RuntimePolicy =>
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    ...(untrusted ? { projectSettingsUntrusted: true } : {}),
  });

describe("why a reused session must restart", () => {
  it("is nothing when neither mode nor trust changed", () => {
    assert.isNull(
      sessionPolicyChange(
        { runtimeMode: "auto", projectSettingsUntrusted: true },
        policy("auto", true),
      ),
    );
  });

  it("is the mode when only the mode changed", () => {
    assert.equal(
      sessionPolicyChange(
        { runtimeMode: "auto", projectSettingsUntrusted: false },
        policy("full-access", false),
      ),
      "runtime_mode",
    );
  });

  it("is the trust whenever trust changed, with or without a mode change", () => {
    // A trust change waits for background work, so a mode change in the same
    // visit to Settings must not skip that wait.
    for (const runtimeMode of ["auto", "approval-required"] as const)
      assert.equal(
        sessionPolicyChange(
          { runtimeMode: "auto", projectSettingsUntrusted: false },
          policy(runtimeMode, true),
        ),
        "checkout_trust",
        runtimeMode,
      );
  });
});
