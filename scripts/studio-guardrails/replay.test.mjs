import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { after, before, test } from "node:test";

const REPLAY = NodePath.join(import.meta.dirname, "replay.mjs");
let dir;
let root;
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const commit = (files) => {
  for (const [file, text] of Object.entries(files))
    NodeFS.writeFileSync(NodePath.join(root, file), text);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "change");
  return git("rev-parse", "HEAD").slice(0, 12);
};
const replay = (json) => {
  const out = NodeChildProcess.execFileSync(
    process.execPath,
    [REPLAY, "--data", NodePath.join(dir, "data"), "--split", "train", "--json", json],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GUARDRAILS_ROOT: root,
        GUARDRAILS_REGISTRY: NodePath.join(dir, "registry.mjs"),
      },
    },
  );
  return { printed: JSON.parse(out), full: JSON.parse(NodeFS.readFileSync(json, "utf8")) };
};
let introduced;
let fixed;
let unrelated;

before(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-replay-"));
  root = NodePath.join(dir, "repo");
  NodeFS.mkdirSync(root);
  NodeFS.mkdirSync(NodePath.join(dir, "data"));
  git("init", "-q");
  commit({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
  introduced = commit({ "a.ts": "export const a = 1;\ndebugger;\n" });
  fixed = commit({ "a.ts": "export const a = 1;\n" });
  unrelated = commit({ "b.ts": "export const b = 2;\n" });
  NodeFS.writeFileSync(
    NodePath.join(dir, "registry.mjs"),
    'export const LINT_RULES = [{ name: "no-debugger", reported: "eslint/no-debugger" }];\nexport const INVARIANTS = [];\n',
  );
  const line = (row) => `${JSON.stringify(row)}\n`;
  const fault = (file, at) => [{ file, start: at, end: at }];
  NodeFS.writeFileSync(
    NodePath.join(dir, "data", "train.cases.jsonl"),
    line({ unit: fixed, n: 1, title: "left a breakpoint", fault: fault("a.ts", 2) }) +
      line({ unit: unrelated, n: 1, title: "wrong number", fault: fault("b.ts", 1) }),
  );
  NodeFS.writeFileSync(
    NodePath.join(dir, "data", "train.controls.jsonl"),
    line({ unit: introduced }),
  );
});
after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

test("credits the bug a rule sees, names the change that brought it, and leaves the rest", () => {
  const { printed, full } = replay(NodePath.join(dir, "one.json"));
  assert.deepEqual(printed, {
    split: "train",
    cases: 2,
    candidates: 1,
    changes: 3,
    raised: 1,
    rules: { "no-debugger": { candidates: 1, raised: 1 } },
  });
  assert.equal(full.catches[0].unit, fixed);
  assert.equal(full.catches[0].hits[0].since, introduced);
  assert.deepEqual(
    full.raised.map((item) => item.unit),
    [introduced],
  );
});

test("the same input gives the same output", () => {
  const first = replay(NodePath.join(dir, "one.json")).full;
  NodeFS.rmSync(NodePath.join(dir, "data", "cache"), { recursive: true });
  assert.deepEqual(replay(NodePath.join(dir, "two.json")).full, first);
});
