import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { keepNewestAttempts, newestAttempts } from "./newest-attempts.mjs";

const workflow = NodeFS.readFileSync(
  new URL("../../.github/workflows/checks.yml", import.meta.url),
  "utf8",
);

describe("newest-attempts", () => {
  let dir;
  beforeEach(() => {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "newest-attempts-"));
  });
  afterEach(() => NodeFS.rmSync(dir, { recursive: true }));

  const result = (name, text) => {
    NodeFS.mkdirSync(NodePath.join(dir, name));
    NodeFS.writeFileSync(NodePath.join(dir, name, "shards.json"), text);
  };

  it("judges a rerun job by its last attempt and the others by their only one", () => {
    result("pr-gate-server-1-attempt-1", "one");
    result("pr-gate-server-12-attempt-1", "failed");
    result("pr-gate-server-12-attempt-2", "failed again");
    result("pr-gate-server-12-attempt-10", "passed");
    keepNewestAttempts(dir);
    expect(NodeFS.readdirSync(dir).toSorted()).toEqual(["pr-gate-server-1", "pr-gate-server-12"]);
    const read = (job) => NodeFS.readFileSync(NodePath.join(dir, job, "shards.json"), "utf8");
    expect(read("pr-gate-server-1")).toBe("one");
    expect(read("pr-gate-server-12")).toBe("passed");
  });

  it("refuses a result without its attempt, and an empty download", () => {
    expect(() => newestAttempts(["pr-gate-server-1"])).toThrow("does not name its attempt");
    expect(() => newestAttempts(["pr-gate-server-1-attempt-0"])).toThrow("does not name");
    expect(() => keepNewestAttempts(dir)).toThrow("no job results");
  });

  // Two attempts under one name is the bug: the gate cannot tell which one it was given.
  it("has every artifact PR Gate downloads uploaded under its attempt", () => {
    const patterns = [...workflow.matchAll(/^ +pattern: (\S+)\*$/gm)].map((match) => match[1]);
    expect(patterns).toEqual(["pr-gate-packages-", "pr-gate-fleet-list-", "pr-gate-server-"]);
    const uploads = [...workflow.matchAll(/^ +name: (pr-gate-.+)$/gm)].map((match) => match[1]);
    for (const pattern of patterns) {
      const names = uploads.filter((name) => name.startsWith(pattern));
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/-attempt-\$\{\{ github\.run_attempt \}\}$/);
    }
  });
});
