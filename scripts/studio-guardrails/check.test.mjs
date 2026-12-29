import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { after, before, test } from "node:test";

import { blocks, compareChanges, exposedRules } from "./gate.mjs";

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
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "change",
  );
  return git("rev-parse", "HEAD");
};
const lint = {
  LINT_RULES: [
    { name: "no-debugger", reported: "eslint/no-debugger" },
    { name: "no-eval", reported: "eslint/no-eval" },
  ],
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
          .map((file) => ({ file: "list.txt", line: 1, message: `${file} is not listed` })),
    },
  ],
};
const added = (base, head, registry = lint) =>
  compareChanges(root, [{ base, head }], registry)[0].added;
/** How many findings the change adds, and how many its reverse does. */
const both = (first, second) => {
  const base = commit(first);
  const head = commit(second);
  return [added(base, head).length, added(head, base).length];
};

before(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-test-"));
  git("init", "-q");
});
after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

test("fails on an added finding, not on one the merge base has", () => {
  const base = commit({ "a.ts": "export const a = 1;\ndebugger;\n" });
  const same = commit({ "a.ts": "export const a = 2;\n\ndebugger;\n" });
  assert.deepEqual(added(base, same), []);
  const more = commit({ "b.ts": "export const b = 1;\ndebugger;\n" });
  assert.deepEqual(
    added(base, more).map((item) => [item.file, item.line, item.rule]),
    [["b.ts", 2, "no-debugger"]],
  );
});

test("a swap fails, however alike the two findings look", () => {
  const guard = (name) => `export const f = (role, token) => {\n  return eval(${name});\n};\n`;
  assert.deepEqual(both({ "c.ts": guard("role") }, { "c.ts": guard("token") }), [1, 1]);
});

test("the same code in another function is a new finding", () => {
  const code = (one, two) =>
    `export function one(x) {\n  return ${one};\n}\nexport function two(x) {\n  return ${two};\n}\n`;
  assert.deepEqual(
    both({ "d.ts": code("eval(x)", "x") }, { "d.ts": code("x", "eval(x)") }),
    [1, 1],
  );
});

test("the same code in an unrelated file is a new finding", () => {
  assert.deepEqual(
    both(
      { "e.ts": "export const e = eval(x);\n", "f.ts": "export const f = 1;\n" },
      { "e.ts": "export const e = 1;\n", "f.ts": "export const f = eval(x);\n" },
    ),
    [1, 1],
  );
});

test("a copy adds one finding, reordering adds none", () => {
  const one = "export function g(x) {\n  eval(x);\n}\n";
  const two = "export function h(x) {\n  eval(x);\n}\n";
  assert.deepEqual(both({ "g.ts": one }, { "g.ts": one + two }), [1, 0]);
  assert.deepEqual(both({ "g.ts": one + two }, { "g.ts": two + one }), [0, 0]);
});

test("a renamed file, a renamed function and new layout add nothing", () => {
  const text = "export function old(x) {\n  return eval(x, 1);\n}\n";
  assert.deepEqual(both({ "old.ts": text }, { "old.ts": null, "dir/new.ts": text }), [0, 0]);
  assert.deepEqual(both({ "i.ts": text }, { "i.ts": text.replace("old", "fresh") }), [0, 0]);
  assert.deepEqual(
    both({ "j.ts": text }, { "j.ts": text.replace("(x, 1)", "(\n    x,\n    1,\n  )") }),
    [0, 0],
  );
});

test("a new file or function does not inherit an old finding", () => {
  const code = (args) => `export function run(x) {\n  return eval(x, ${args});\n}\n`;
  const fixed = "export function run(x) {\n  return x;\n}\n";
  const other = "export function start(x) {\n  return eval(x, 1);\n}\n";
  const base = commit({ "l.ts": code(1) });
  assert.equal(added(base, commit({ "l.ts": "export {};\n", "m.ts": code(1) })).length, 0, "moved");
  const again = commit({ "l.ts": code(1), "m.ts": null });
  assert.equal(added(again, commit({ "l.ts": fixed, "m.ts": other })).length, 1, "swapped");
  assert.equal(added(again, commit({ "l.ts": fixed + other, "m.ts": null })).length, 1);
});

test("two uses of one flagged text are told apart, quote style is not", () => {
  const registry = {
    LINT_RULES: [{ name: "studio/no-bare-windows-system-tool" }],
    INVARIANTS: [],
  };
  const run = (call) => `export function run() {\n  return ${call};\n}\n`;
  const old = commit({ "n.ts": run('spawn("reg.exe", ["query"])') });
  const swapped = commit({ "n.ts": run('execFile("reg.exe", ["add"])') });
  assert.equal(added(old, swapped, registry).length, 1);
  const quotes = commit({ "n.ts": run("execFile('reg.exe', ['add'])") });
  assert.equal(added(swapped, quotes, registry).length, 0);
});

test("two functions that trade a call fail, whatever they call the result", () => {
  const code = (one, two) =>
    `export function one() {\n  const child = ${one};\n  return child;\n}\nexport function two() {\n  const child = ${two};\n  return child;\n}\n`;
  assert.deepEqual(
    both({ "o.ts": code("eval(x, 1)", "x") }, { "o.ts": code("x", "eval(x, 1)") }),
    [1, 1],
  );
});

test("types and brackets change nothing, and typed handlers keep their names", () => {
  const typed = (one, two, wrap) =>
    `export const handlers = {\n  one: ${wrap(`() => {\n    return ${one};\n  }`)},\n  two: ${wrap(`() => {\n    return ${two};\n  }`)},\n};\n`;
  const wraps = [
    (code) => code,
    (code) => `(${code})`,
    (code) => `(${code}) satisfies Handler`,
    (code) => `(${code}) as Handler`,
    (code) => `<Handler>(${code})`,
    (code) => `guard(${code})`,
  ];
  for (const wrap of wraps) {
    const plain = { "r.ts": typed("eval(x, 1)", "x", (code) => code) };
    const same = { "r.ts": typed("eval(x as string, 1)", "x", wrap) };
    const swapped = { "r.ts": typed("x", "eval(x, 1)", wrap) };
    assert.deepEqual(both(plain, same), [0, 0], `${wrap("f")} adds nothing`);
    assert.deepEqual(both(same, swapped), [1, 1], `${wrap("f")} hides no swap`);
  }
});

test("a bracket inside a string does not cut the call short", () => {
  assert.deepEqual(
    both(
      { "p.ts": `eval("say ')'; one");\n` },
      { "p.ts": `eval(\n  // the other one\n  "say ')'; two",\n);\n` },
    ),
    [1, 1],
  );
});

test("a second start of a tool already in a variable is a new finding", () => {
  const registry = { LINT_RULES: [{ name: "studio/no-bare-windows-system-tool" }], INVARIANTS: [] };
  const code = (more) =>
    `export function run() {\n  const tool = "reg.exe";\n  spawn(tool, ["query"]);\n${more}}\n`;
  const base = commit({ "q.ts": code("") });
  const head = commit({ "q.ts": code('  execFile(tool, ["add"]);\n') });
  assert.deepEqual(
    added(base, head, registry).map((item) => item.line),
    [4],
  );
});

test("a file that does not parse fails", () => {
  const base = commit({ "k.ts": "export const k = 1;\n" });
  const broken = commit({ "k.ts": "export const k = ;\n" });
  const found = added(base, broken);
  assert.deepEqual(
    found.map((item) => item.rule),
    ["parse-error"],
  );
  assert.ok(blocks(lint, found[0]));
});

test("a cross-file check compares whole trees", () => {
  const base = commit({ "src/one.ts": "export {};\n", "list.txt": "src/one.ts\n" });
  const missing = commit({ "src/two.ts": "export {};\n" });
  assert.deepEqual(
    added(base, missing, listed).map((item) => item.message),
    ["src/two.ts is not listed"],
  );
  const swapped = commit({
    "src/three.ts": "export {};\n",
    "list.txt": "src/one.ts\nsrc/two.ts\n",
  });
  assert.deepEqual(
    added(missing, swapped, listed).map((item) => item.message),
    ["src/three.ts is not listed"],
  );
});

test("an advisory rule does not fail the gate, and a rule reads only its own paths", () => {
  const rule = { name: "r", files: ["**/apps/server/src/**"], exclude: ["**/*.test.ts"] };
  const registry = { LINT_RULES: [{ ...rule, advisory: true }], INVARIANTS: [] };
  assert.ok(!blocks(registry, { rule: "r" }));
  assert.equal(exposedRules(registry, ["apps/server/src/a.ts"]).length, 1);
  assert.equal(
    exposedRules(registry, ["apps/server/src/a.test.ts", "apps/web/src/a.ts"]).length,
    0,
  );
});
