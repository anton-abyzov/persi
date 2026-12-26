import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { after, before, test } from "node:test";

import { newFindings } from "./check.mjs";

let root;
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const commit = (files) => {
  for (const [file, text] of Object.entries(files)) {
    const path = NodePath.join(root, file);
    if (text === null) NodeFS.rmSync(path);
    else {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, text);
    }
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "change");
  return git("rev-parse", "HEAD");
};
const lint = {
  LINT_RULES: [{ name: "no-debugger", reported: "eslint/no-debugger" }],
  INVARIANTS: [],
};
const listed = {
  LINT_RULES: [],
  INVARIANTS: [
    {
      name: "listed",
      reads: /^src\/|^list\.txt$/u,
      run: (tree) =>
        tree.files
          .filter((file) => file.startsWith("src/"))
          .filter((file) => !(tree.read("list.txt") ?? "").split("\n").includes(file))
          .map((file) => ({ file, line: 1, message: `${file} is not in list.txt` })),
    },
  ],
};

before(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-test-"));
  git("init", "-q");
});
after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

test("fails on an added finding, not on one the merge base has", () => {
  const base = commit({ "a.ts": "export const a = 1;\ndebugger;\n" });
  const same = commit({ "a.ts": "export const a = 2;\ndebugger;\n" });
  assert.deepEqual(newFindings(root, base, same, lint), []);
  const more = commit({ "b.ts": "export const b = 1;\ndebugger;\n" });
  assert.deepEqual(
    newFindings(root, base, more, lint).map((item) => [item.file, item.line, item.rule]),
    [["b.ts", 2, "no-debugger"]],
  );
});

test("a moved file adds nothing", () => {
  const base = commit({ "old.ts": "export const o = 1;\ndebugger;\n" });
  const moved = commit({ "old.ts": null, "dir/new.ts": "export const o = 1;\ndebugger;\n" });
  assert.deepEqual(newFindings(root, base, moved, lint), []);
});

test("fixing one finding makes no room for a different one", () => {
  const flagged = { LINT_RULES: [{ name: "no-eval", reported: "eslint/no-eval" }], INVARIANTS: [] };
  const base = commit({ "c.ts": 'export const c = eval("readOldSetting()");\n' });
  const swapped = commit({ "c.ts": "window.run = (userText) => eval(userText);\n" });
  assert.equal(newFindings(root, base, swapped, flagged).length, 1);
});

test("a file that does not parse is reported", () => {
  const base = commit({ "d.ts": "export const d = 1;\n" });
  const broken = commit({ "d.ts": "export const d = ;\n" });
  assert.deepEqual(
    newFindings(root, base, broken, lint).map((item) => item.rule),
    ["parse-error"],
  );
});

test("a cross-file check compares whole trees", () => {
  const base = commit({ "src/one.ts": "export {};\n", "list.txt": "src/one.ts\n" });
  const missing = commit({ "src/two.ts": "export {};\n" });
  assert.deepEqual(
    newFindings(root, base, missing, listed).map((item) => item.message),
    ["src/two.ts is not in list.txt"],
  );
  const added = commit({ "list.txt": "src/one.ts\nsrc/two.ts\n" });
  assert.deepEqual(newFindings(root, base, added, listed), []);
});
