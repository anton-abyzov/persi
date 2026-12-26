import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("studio/open-untrusted-file-safely", {
  filename: "fixture.ts",
});

describe("studio/open-untrusted-file-safely", () => {
  rule.invalid(
    "reports O_NOFOLLOW alone",
    `
    const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    export const a = (path: string) => openSync(path, FLAGS);
  `,
  );

  rule.invalid(
    "reports no check for Windows",
    `
    export const b = (path: string) => open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK);
  `,
  );

  rule.valid(
    "allows lstat first, same file after",
    `
    export async function read(path: string) {
      const seen = await lstat(path, { bigint: true });
      if (!seen.isFile()) return null;
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat({ bigint: true });
      return opened.ino === seen.ino ? handle : null;
    }
  `,
  );

  rule.valid(
    "allows a new file",
    `
    export const create = (path: string) =>
      open(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
  `,
  );

  rule.valid(
    "allows an ordinary read",
    `
    export const plain = (path: string) => open(path, "r");
  `,
  );
});
