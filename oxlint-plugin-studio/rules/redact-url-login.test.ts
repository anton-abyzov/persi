import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/redact-url-login", { filename: "fixture.ts" });

describe("studio/redact-url-login", () => {
  rule.invalid(
    "reports a hidden query beside a visible login",
    `
    export const line = (text: string) => text.replace(/(wss?:\\/\\/[^\\s?#]+)[?#]\\S*/giu, "$1").slice(0, 80);
  `,
  );

  rule.invalid(
    "reports a login cut at its first @",
    `
    export const clean = (text: string) => text.replace(/(ssh:\\/\\/)[^@\\s]+@/g, "$1");
  `,
  );

  rule.valid(
    "allows both parts hidden",
    `
    export const clean = (text: string) =>
      text.replace(/(\\b[a-z][a-z0-9+.-]*:\\/\\/)[^/\\s]+@/gi, "$1").replace(/([a-z]+:\\/\\/[^\\s?#]+)[?#]\\S*/gi, "$1");
  `,
  );

  rule.valid(
    "allows another redactor in the chain",
    `
    export const viaHelper = (text: string) => redactSecrets(text.replace(/\\?\\S*/g, ""));
  `,
  );

  rule.valid(
    "allows one address, not free text",
    `
    export const path = (url: string) => url.replace(/\\?.*$/, "");
  `,
  );
});
