#!/usr/bin/env node
// The guardrail gate: fails when a change adds a finding that its merge base does not have.
// See docs/internals/guardrails.md.
//
//   node scripts/studio-guardrails/check.mjs [--base REF] [--head REF]
//
// Both sides are read with the guardrails of the working copy, so a new guardrail does not fail on
// what was there before it. A pull request's checkout is a merge commit: pass its first parent as
// the base, so a stacked pull request is not charged for the branch below it.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { blocks, compareChanges, git } from "./gate.mjs";
import { INVARIANTS, LINT_RULES } from "./guardrails.mjs";

const REGISTRY = { INVARIANTS, LINT_RULES };

const main = () => {
  const root = NodePath.join(import.meta.dirname, "../..");
  const { values } = NodeUtil.parseArgs({
    options: { base: { type: "string" }, head: { type: "string", default: "HEAD" } },
  });
  const base = git(root, "merge-base", values.base ?? "origin/main", values.head).trim();
  const [{ added }] = compareChanges(root, [{ base, head: values.head }], REGISTRY);
  for (const item of added) {
    // GitHub shows these lines next to the code they name.
    const level = blocks(REGISTRY, item) ? "error" : "warning";
    if (process.env.GITHUB_ACTIONS) {
      const text = item.message.replaceAll("%", "%25").replaceAll("\n", "%0A");
      console.log(`::${level} file=${item.file},line=${item.line}::${item.rule}: ${text}`);
    } else console.log(`${item.file}:${item.line} ${item.rule} (${level})\n  ${item.message}`);
  }
  const failing = added.filter((item) => blocks(REGISTRY, item)).length;
  if (failing > 0) {
    console.error(
      `${failing} new guardrail finding${failing === 1 ? "" : "s"}. ` +
        "Fix the code; docs/internals/guardrails.md covers the rare exception.",
    );
    process.exitCode = 1;
  } else console.log("No new guardrail findings that fail the gate.");
};

if (import.meta.main) main();
