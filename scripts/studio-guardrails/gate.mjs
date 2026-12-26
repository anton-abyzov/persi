// Reads both sides of a change the way the gate does. The replay uses the same code on many
// changes at once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { matchFindings } from "./compare.mjs";
import { isLintable, lintConfig, lintFiles } from "./lint.mjs";
import { nativeScopes, syntaxOf } from "./syntax.mjs";
import { commitTree } from "./tree.mjs";

export const PARSE_ERROR = "parse-error";

export const git = (root, ...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 30 });

export const changedFiles = (root, base, head) =>
  git(root, "diff", "--name-only", "--no-renames", "-z", base, head)
    .split("\0")
    .filter((file) => file && !file.startsWith(".repos/"));

/** The guardrails that read at least one of these files. */
export const exposedRules = (registry, files) => [
  ...registry.LINT_RULES.filter((rule) =>
    files.some(
      (file) =>
        isLintable(file) &&
        (!rule.files || rule.files.some((glob) => NodePath.matchesGlob(file, glob))) &&
        !rule.exclude?.some((glob) => NodePath.matchesGlob(file, glob)),
    ),
  ),
  ...registry.INVARIANTS.filter((rule) => files.some((file) => rule.reads.test(file))),
];

/** Whether a finding fails the gate: a file that does not parse does, an advisory rule does not. */
export const blocks = (registry, finding) =>
  ![...registry.LINT_RULES, ...registry.INVARIANTS].some(
    (rule) => rule.name === finding.rule && rule.advisory,
  );

const newSide = (root, commit) => {
  const tree = commitTree(root, commit);
  const parsed = new Map();
  const syntax = (file) => {
    if (!parsed.has(file)) parsed.set(file, syntaxOf(file, tree.read(file) ?? ""));
    return parsed.get(file);
  };
  return {
    tree,
    syntax,
    files: new Set(tree.files),
    scopes: (file) =>
      isLintable(file)
        ? (syntax(file)?.scopes ?? new Set())
        : new Set(nativeScopes(tree.read(file) ?? "")),
    found: [],
  };
};

/**
 * For each `{ base, head }`: the changed files and what the change added and removed.
 */
export const compareChanges = (root, changes, registry) => {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-check-"));
  try {
    const work = changes.map(({ base, head }) => ({
      changed: changedFiles(root, base, head),
      sides: [base, head].map((commit) => newSide(root, commit)),
    }));
    const files = [];
    if (registry.LINT_RULES.length > 0) {
      for (const [at, { changed, sides }] of work.entries()) {
        const sources = changed.filter(isLintable);
        for (const [which, side] of sides.entries()) {
          side.tree.prefetch(sources);
          for (const file of sources) {
            const text = side.tree.read(file);
            if (text === undefined) continue;
            const path = NodePath.join(scratch, `${at}`, `${which}`, file);
            NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
            NodeFS.writeFileSync(path, text);
            files.push(`${at}/${which}/${file}`);
          }
        }
      }
      for (const item of lintFiles(scratch, files, lintConfig(registry.LINT_RULES))) {
        const [at, which, ...rest] = item.file.split("/");
        const rule = registry.LINT_RULES.find(
          (entry) => (entry.reported ?? entry.name) === item.rule,
        );
        const file = rest.join("/");
        const side = work[at].sides[which];
        const syntax = item.start === undefined ? undefined : side.syntax(file);
        side.found.push({
          rule: rule?.name ?? item.rule,
          file,
          line: item.line,
          column: item.column,
          message: item.message,
          ...(syntax?.at(item.start, item.end) ?? { symbol: "", text: item.message }),
        });
      }
    }
    return work.map(({ changed, sides }) => {
      for (const invariant of registry.INVARIANTS) {
        if (!changed.some((file) => invariant.reads.test(file))) continue;
        for (const side of sides) {
          for (const item of invariant.run(side.tree)) {
            side.found.push({ symbol: "", text: item.message, ...item, rule: invariant.name });
          }
        }
      }
      return { changed, ...matchFindings(...sides) };
    });
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
};
