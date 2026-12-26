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
const replay = (json, ...more) => {
  const out = NodeChildProcess.execFileSync(
    process.execPath,
    [REPLAY, "--data", NodePath.join(dir, "data"), "--split", "train", "--json", json, ...more],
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
    'export const LINT_RULES = [{ name: "no-debugger", reported: "eslint/no-debugger" }, { name: "no-eval", reported: "eslint/no-eval" }];\nexport const INVARIANTS = [];\n',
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
  assert.equal(printed.cases, 2);
  assert.equal(printed.candidates, 1);
  assert.equal(printed.prevented, 0, "nothing counts before a judge confirms it");
  assert.equal(printed.blocked, 1);
  assert.equal(printed.withFalseFinding, 1, "an unjudged finding is a false alarm");
  const row = full.rows.find((item) => item.unit === fixed);
  assert.equal(row.candidates[0].hits[0].introduced.commit, introduced);

  const [finding] = full.rows.find((item) => item.unit === introduced).raised;
  const verdicts = NodePath.join(dir, "verdicts.json");
  NodeFS.writeFileSync(
    verdicts,
    JSON.stringify({
      cases: { [`${fixed}#1`]: "no-debugger" },
      real: { [`${introduced}|no-debugger|a.ts|2:1|${finding.message}`]: true },
    }),
  );
  const judged = replay(NodePath.join(dir, "judged.json"), "--verdicts", verdicts).printed;
  assert.equal(judged.prevented, 1, "a confirmed bug the gate would have stopped counts");
  assert.equal(judged.withFalseFinding, 0);
});

test("rows of other bugs and verdicts without a finding are refused", () => {
  const saved = NodePath.join(dir, "one.json");
  replay(saved);
  const data = JSON.parse(NodeFS.readFileSync(saved, "utf8"));
  const other = NodePath.join(dir, "other.json");
  NodeFS.writeFileSync(other, JSON.stringify({ ...data, manifest: "x" }));
  assert.throws(() => replay(NodePath.join(dir, "again.json"), "--from", other), /other data/u);
  const verdicts = NodePath.join(dir, "old-verdicts.json");
  NodeFS.writeFileSync(
    verdicts,
    JSON.stringify({ cases: {}, real: { [`${introduced}|no-debugger|a.ts|2`]: true } }),
  );
  assert.throws(
    () => replay(NodePath.join(dir, "again.json"), "--from", saved, "--verdicts", verdicts),
    /matches no finding/u,
  );
});

test("a second finding beside an old one is traced to its own change", () => {
  const start = commit({ "c.ts": "export function c() {\n  eval(1);\n  debugger;\n}\n" });
  const second = commit({
    "c.ts": "export function c() {\n  eval(1);\n  debugger;\n  debugger;\n}\n",
  });
  const repair = commit({ "c.ts": "export function c() {\n  eval(1);\n  debugger;\n}\n" });
  const data = NodePath.join(dir, "data");
  NodeFS.writeFileSync(
    NodePath.join(data, "twice.cases.jsonl"),
    `${JSON.stringify({ unit: repair, n: 1, title: "twice", fault: [{ file: "c.ts", start: 4, end: 4 }] })}\n`,
  );
  NodeFS.writeFileSync(NodePath.join(data, "twice.controls.jsonl"), "");
  const { full } = replay(NodePath.join(dir, "twice.json"), "--split", "twice");
  assert.notEqual(start, second);
  assert.equal(full.rows[0].candidates[0].hits[0].introduced.commit, second);
});

test("a call that replaced another is traced to the change that replaced it", () => {
  const code = (call) => `export function d() {\n  return ${call};\n}\n`;
  commit({ "d.ts": code("eval(1)") });
  const second = commit({ "d.ts": code("eval(2)") });
  const repair = commit({ "d.ts": code("2") });
  const data = NodePath.join(dir, "data");
  const fault = [{ file: "d.ts", start: 2, end: 2 }];
  NodeFS.writeFileSync(
    NodePath.join(data, "swap.cases.jsonl"),
    `${JSON.stringify({ unit: repair, n: 1, title: "swap", fault })}\n`,
  );
  NodeFS.writeFileSync(NodePath.join(data, "swap.controls.jsonl"), "");
  const verdicts = NodePath.join(dir, "swap-verdicts.json");
  const cases = { [`${repair}#1`]: `no-eval|${second}` };
  NodeFS.writeFileSync(verdicts, JSON.stringify({ cases, real: {} }));
  const swap = ["--split", "swap", "--verdicts", verdicts];
  assert.equal(replay(NodePath.join(dir, "swap.json"), ...swap).printed.prevented, 1);
});

test("the same input gives the same output", () => {
  const first = replay(NodePath.join(dir, "one.json")).full;
  assert.deepEqual(replay(NodePath.join(dir, "two.json")).full, first);
});
