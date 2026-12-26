import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/guard-refuses-unknown", { filename: "fixture.ts" });

describe("studio/guard-refuses-unknown", () => {
  rule.invalid(
    "reports a refusal that passes without a limit",
    `
    export function spendRefusal(input: { limit?: number; spent: number }): string | null {
      if (input.limit === undefined) return null;
      return input.spent > input.limit ? "Over the limit." : null;
    }
  `,
  );

  rule.invalid(
    "reports a permission that defaults to yes",
    `
    const canDelete = (role: string | undefined, owner: boolean) => {
      if (role === undefined) return true;
      return owner || role === "admin";
    };
  `,
  );

  rule.valid(
    "allows a permission that defaults to no",
    `
    const canDelete = (role: string | undefined, owner: boolean) => {
      if (role === undefined) return false;
      return owner || role === "admin";
    };
  `,
  );

  rule.valid(
    "allows a refusal that says it could not tell",
    `
    export function spendRefusal(input: { limit?: number; spent: number }): string | null {
      if (input.limit === undefined) return "The limit could not be read.";
      return input.spent > input.limit ? "Over the limit." : null;
    }
  `,
  );

  rule.valid(
    "allows a lookup",
    `
    const labelFor = (name: string | undefined) => {
      if (name === undefined) return null;
      return name.trim();
    };
  `,
  );
});
