import { describe, expect, it } from "vite-plus/test";

import { makeClaudeImportForks } from "./claudeImportFork.ts";

const SOURCE = "11111111-1111-4111-8111-111111111111";
const FORK = "22222222-2222-4222-8222-222222222222";
const thread = {
  nativeThreadRef: { nativeId: FORK },
  nativeMetadata: { forkSourceNativeId: SOURCE },
} as never;

/** Two failed opens of the same pending fork, then whether the source is given up. */
const unforkableAfter = (
  texts: ReadonlyArray<string>,
  context: { readonly failureClass?: string; readonly apiFailure?: boolean } = {},
): boolean => {
  const forks = makeClaudeImportForks();
  for (let open = 0; open < 2; open += 1) {
    forks.noteForkOpened(FORK);
    forks.noteFailure(thread, texts, context);
  }
  return forks.sourceUnforkable({ source: SOURCE, forkId: FORK, forkTranscript: false });
};

describe("failed opens of a pending Claude fork", () => {
  it("count against the source only when nothing says the service or account failed", () => {
    expect(unforkableAfter(["Failed to load session"])).toBe(true);
    expect(unforkableAfter([])).toBe(true);
    expect(unforkableAfter(["HTTP 503"])).toBe(false);
    // The outage is named in the same message, or in another text of the same result.
    expect(unforkableAfter(["Failed to load session: HTTP 503"])).toBe(false);
    expect(unforkableAfter(["Failed to load session", "API Error: overloaded_error"])).toBe(false);
    expect(unforkableAfter(["Failed to load session"], { failureClass: "usage_limit" })).toBe(
      false,
    );
    // The adapter's own words for an API failure with no hint, and the CLI's structured
    // reason beside a generic session message.
    expect(
      unforkableAfter(["Claude gave up after repeated API errors."], {
        failureClass: "provider_error",
      }),
    ).toBe(false);
    expect(unforkableAfter(["Failed to load session"], { apiFailure: true })).toBe(false);
    expect(unforkableAfter([], { apiFailure: true })).toBe(false);
  });
});
