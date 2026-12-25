import { assert, describe, it } from "@effect/vitest";
import type { PermissionRuleset } from "@opencode-ai/sdk/v2";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { openCodeRuleAction, openCodeRulesWider } from "./OpenCodePermissionEval.ts";

const supervised = openCodePermissionRules(
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/workspace",
  }),
);
const allowRead = (pattern: string, permission = "read") =>
  ({ permission, pattern, action: "allow" }) as const;

describe("OpenCode rules with ? wildcards", () => {
  // Each `?` stands for one character, which may need to be a specific one
  // of the turn's patterns: sampling with `x` misses it (2026 round 7, finding 4).
  for (const [pattern, witness] of [
    ["app/.???", "app/.env"],
    ["??????", "ab.env"],
    ["a?.env?b", "ax.env.b"],
    ["????.???", ".env.prd"],
  ] as const) {
    it(`reads a session that also allows reading ${pattern} as wider than Supervised`, () => {
      const session: PermissionRuleset = [...supervised, allowRead(pattern)];
      // The witness: the session allows what the turn asks for.
      assert.equal(openCodeRuleAction(session, "read", witness), "allow");
      assert.equal(openCodeRuleAction(supervised, "read", witness), "ask");
      assert.isTrue(openCodeRulesWider(session, supervised));
    });
  }

  it("reads an ask with ? after a later catch-all as shadowed", () => {
    // A narrowed session: the old rule, then the turn's rules appended.
    const narrowed: PermissionRuleset = [allowRead("app/.???"), ...supervised];
    assert.isFalse(openCodeRulesWider(narrowed, supervised));
  });

  it("ignores a deny with ? and a ? rule the turn holds too", () => {
    const deny = { permission: "read", pattern: "?.env", action: "deny" } as const;
    assert.isFalse(openCodeRulesWider([...supervised, deny], supervised));
    const turn: PermissionRuleset = [...supervised, allowRead("?.txt")];
    assert.isFalse(openCodeRulesWider(turn, turn));
  });
});
