import { describe, expect, it } from "vite-plus/test";

import { ownLivePaths } from "./accountLivePublisher.ts";

describe("what a home publishes for the other account homes", () => {
  it("includes every stored chat's worktree, as the home's own orphan sweep keeps them", () => {
    const published = ownLivePaths(
      { bindings: { projects: [], threads: [], sessions: [] }, terminalPaths: [] },
      // An archived or deleted chat is left out of the merged-clone sweep's list, not this one.
      [{ worktreePath: "/u/worktrees/feat-x" }, { worktreePath: 7 }, { worktreePath: "rel" }],
    );
    expect(published).toEqual([{ paths: ["/u/worktrees/feat-x"], owner: "stored thread" }]);
  });
});
