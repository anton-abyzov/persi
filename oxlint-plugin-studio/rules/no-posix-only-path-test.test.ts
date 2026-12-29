import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/no-posix-only-path-test", {
  filename: "apps/web/src/fixture.ts",
});

describe("studio/no-posix-only-path-test", () => {
  rule.invalid(
    "reports the pathname of a file URL",
    `
    const icon = new URL("./icon.png", import.meta.url).pathname;
  `,
  );

  rule.invalid(
    "reports a slash test before a join",
    `
    const full = (p, root) => (p.startsWith("/") ? p : NodePath.join(root, p));
  `,
  );

  rule.invalid(
    "reports a drive test without shares",
    `
    const abs = (p) => p.startsWith("/") || /^[a-z]:\\\\/i.test(p);
  `,
  );

  rule.invalid(
    "reports a cut at the last slash",
    `
    const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
  `,
  );

  rule.valid(
    "allows fileURLToPath",
    `
    const icon = fileURLToPath(new URL("./icon.png", import.meta.url));
  `,
  );

  rule.valid(
    "allows the path of a web address",
    `
    const route = new URL(request.url).pathname;
  `,
  );

  rule.valid(
    "allows drives and shares",
    `
    const abs = (p) => p.startsWith("/") || /^[a-z]:[\\\\/]/i.test(p) || p.startsWith("\\\\\\\\");
  `,
  );

  rule.valid(
    "allows a model slug",
    `
    const model = (slug) => slug.slice(slug.lastIndexOf("/") + 1);
  `,
  );
});
