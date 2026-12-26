#!/usr/bin/env node
// The guardrail gate: fails when a change adds a finding that its merge base does not have.
// See docs/internals/guardrails.md.
//
//   node scripts/studio-guardrails/check.mjs [--base REF] [--head REF]
//
// Both sides are read with the guardrails of the working copy, so a new guardrail does not fail on
// what was there before it. Old findings are matched one to one: there is no count to raise, and
// swapping an old finding for a new one still fails.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { addedFindings } from "./compare.mjs";
import { INVARIANTS, LINT_RULES } from "./guardrails.mjs";
import { isLintable, lintConfig, lintFiles } from "./lint.mjs";
import { commitTree } from "./tree.mjs";

const git = (root, ...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 30 });

/** Every finding `head` has and `base` does not. */
export const newFindings = (root, base, head, registry = { INVARIANTS, LINT_RULES }) => {
  const changed = git(root, "diff", "--name-only", "--no-renames", "-z", base, head)
    .split("\0")
    .filter((file) => file && !file.startsWith(".repos/"));
  if (changed.length === 0) return [];
  const sides = [base, head].map((commit) => ({ tree: commitTree(root, commit), found: [] }));

  const sources = changed.filter(isLintable);
  if (sources.length > 0 && registry.LINT_RULES.length > 0) {
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-check-"));
    try {
      const files = [];
      for (const [index, side] of sides.entries()) {
        side.tree.prefetch(sources);
        for (const file of sources) {
          const text = side.tree.read(file);
          if (text === undefined) continue;
          const path = NodePath.join(scratch, String(index), file);
          NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
          NodeFS.writeFileSync(path, text);
          files.push(`${index}/${file}`);
        }
      }
      for (const item of lintFiles(scratch, files, lintConfig(registry.LINT_RULES))) {
        const [index, ...rest] = item.file.split("/");
        const rule = registry.LINT_RULES.find(
          (entry) => (entry.reported ?? entry.name) === item.rule,
        );
        sides[index].found.push({ ...item, rule: rule?.name ?? item.rule, file: rest.join("/") });
      }
    } finally {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  }
  for (const invariant of registry.INVARIANTS) {
    if (!changed.some((file) => invariant.reads.test(file))) continue;
    for (const side of sides) {
      for (const item of invariant.run(side.tree))
        side.found.push({ ...item, rule: invariant.name });
    }
  }
  const [before, after] = sides.map(({ tree, found }) =>
    found.map((item) => ({
      ...item,
      text: item.text ?? (tree.read(item.file) ?? "").split("\n")[item.line - 1]?.trim() ?? "",
    })),
  );
  return addedFindings(before, after);
};

const main = () => {
  const root = NodePath.join(import.meta.dirname, "../..");
  const { values } = NodeUtil.parseArgs({
    options: { base: { type: "string" }, head: { type: "string", default: "HEAD" } },
  });
  const base = git(root, "merge-base", values.base ?? "origin/main", values.head).trim();
  const advisory = new Set(
    [...LINT_RULES, ...INVARIANTS].filter((item) => item.advisory).map((item) => item.name),
  );
  const found = newFindings(root, base, values.head);
  for (const item of found) {
    // GitHub shows these lines next to the code they name.
    const level = advisory.has(item.rule) ? "warning" : "error";
    if (process.env.GITHUB_ACTIONS) {
      console.log(
        `::${level} file=${item.file},line=${item.line}::${item.rule}: ${item.message.replaceAll("%", "%25").replaceAll("\n", "%0A")}`,
      );
    } else console.log(`${item.file}:${item.line} ${item.rule} (${level})\n  ${item.message}`);
  }
  const failing = found.filter((item) => !advisory.has(item.rule)).length;
  if (failing > 0) {
    console.error(
      `${failing} new guardrail finding${failing === 1 ? "" : "s"}. ` +
        "Fix the code; docs/internals/guardrails.md covers the rare exception.",
    );
    process.exitCode = 1;
  } else console.log("No new guardrail findings that fail the gate.");
};

if (import.meta.main) main();
