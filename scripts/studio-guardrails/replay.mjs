#!/usr/bin/env node
// Scores guardrails on past bugs: would the gate have stopped them? See docs/internals/guardrails.md.
//
//   node scripts/studio-guardrails/replay.mjs --data DIR --split NAME [--verdicts FILE] [--json FILE]
//        [--from FILE]   takes the rows of an earlier --json file and only counts them again
//
// DIR holds <split>.cases.jsonl ({ unit, n, fault: [{ file }] }), one line per past bug with the
// commit that fixed it, and <split>.controls.jsonl ({ unit }), one line per other change.
//
// Every comparison is the gate's own (gate.mjs). A bug can count as prevented only when the fix
// removes a finding in a file it changed or the fault names, and the change that brought the
// finding in fails the gate for it. That is a candidate: a judge still has to confirm that the
// finding names the bug. --verdicts holds those answers; what has none counts as not prevented,
// or as a false alarm:
//
//   { "cases": { "<commit, 12 characters>#<n>": "<rule>|<introducing commit>" },
//     "real": { "<commit>|<rule>|<file>|<line>:<column>|<message>": true } }
//
// A verdict that matches no finding is an error. The introducing commit may be left out.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";

import { blocks, compareChanges, exposedRules, git, PARSE_ERROR } from "./gate.mjs";
import { clearBlobs } from "./tree.mjs";

// The history and the guardrails to replay; a test points them at small ones.
const ROOT = process.env.GUARDRAILS_ROOT ?? NodePath.join(import.meta.dirname, "../..");
const REGISTRY = await import(
  NodeURL.pathToFileURL(
    process.env.GUARDRAILS_REGISTRY ?? NodePath.join(import.meta.dirname, "guardrails.mjs"),
  ).href
);
const CHUNK = 20;

const compact = ({ rule, file, line, column, message, text, symbol, inputs }) => ({
  rule,
  file,
  line,
  column,
  message,
  text,
  symbol,
  inputs,
});
/** The same occurrence, on one side of a comparison: two alike in one function stay apart. */
const same = (left, right) =>
  left.rule === right.rule &&
  left.file === right.file &&
  left.line === right.line &&
  left.column === right.column &&
  left.message === right.message &&
  left.symbol === right.symbol &&
  left.text === right.text;

const seen = new Map();
const change = (commit) => {
  if (!seen.has(commit)) {
    if (seen.size > 40) seen.clear();
    seen.set(commit, compareChanges(ROOT, [{ base: `${commit}^1`, head: commit }], REGISTRY)[0]);
  }
  return seen.get(commit);
};

/**
 * The change that brought a finding in: walks first-parent history back from the fix, follows
 * the finding through moves and edits of the same declaration, and stops where the gate reports
 * it with nothing older behind it. `commit` is undefined when no change does.
 */
const introduction = (unit, start) => {
  let finding = start;
  let from = `${unit}^1`;
  for (;;) {
    const [commit] = git(
      ROOT,
      ...["log", "--first-parent", "-m", "-1", "--format=%H", from, "--"],
      ...[finding.file, ...(finding.inputs ?? [])],
    ).split("\n");
    if (!commit) return { why: "no change found" };
    if (git(ROOT, "rev-list", "--parents", "-1", commit).trim().split(" ").length < 2) {
      return { why: "came with the first import" };
    }
    const { added, pairs } = change(commit);
    const moved = pairs.find(([, now]) => same(now, finding));
    if (moved) finding = moved[0];
    else {
      const now = added.find((item) => same(item, finding));
      if (now) {
        return {
          commit: commit.slice(0, 12),
          subject: git(ROOT, "show", "-s", "--format=%s", commit).trim(),
          blocked: blocks(REGISTRY, now),
        };
      }
    }
    from = `${commit}^1`;
  }
};

const scoreUnits = (units, cases) =>
  units
    .flatMap((_, at) => {
      if (at % CHUNK > 0) return [];
      const part = units.slice(at, at + CHUNK);
      clearBlobs();
      return compareChanges(
        ROOT,
        part.map((unit) => ({ base: `${unit}^1`, head: unit })),
        REGISTRY,
      ).map(({ changed, added, removed }, index) => {
        const unit = part[index];
        const real = (item) => item.rule !== PARSE_ERROR;
        const gone = removed.filter(real).map(compact);
        return {
          unit,
          exposed: exposedRules(REGISTRY, changed).map((rule) => rule.name),
          parseErrors: [...added, ...removed].filter((item) => !real(item)).length,
          raised: added
            .filter(real)
            .map((item) => ({ ...compact(item), blocks: blocks(REGISTRY, item) })),
          candidates: cases
            .filter((item) => item.unit === unit)
            .map((item) => ({
              n: item.n,
              title: item.title,
              hits: gone
                .filter(
                  (hit) =>
                    changed.includes(hit.file) || item.fault.some((span) => span.file === hit.file),
                )
                .map((hit) => ({
                  ...hit,
                  distance: Math.min(
                    ...item.fault.map((span) =>
                      span.file !== hit.file
                        ? 1e6
                        : Math.max(0, (span.start ?? 0) - hit.line, hit.line - (span.end ?? 1e6)),
                    ),
                  ),
                }))
                .sort((one, two) => one.distance - two.distance),
            }))
            .filter((item) => item.hits.length > 0),
        };
      });
    })
    .map((row) => {
      for (const item of row.candidates) {
        for (const hit of item.hits) hit.introduced = introduction(row.unit, hit);
      }
      return row;
    });

/** 95% Wilson interval, in percent. */
export const wilson = (count, total, z = 1.96) => {
  if (total === 0) return [0, 100];
  const share = count / total;
  const scale = 1 + z ** 2 / total;
  const middle = share + z ** 2 / (2 * total);
  const half = z * Math.sqrt((share * (1 - share)) / total + z ** 2 / (4 * total ** 2));
  return [middle - half, middle + half].map((value) =>
    Number(((100 * Math.max(0, value)) / scale).toFixed(1)),
  );
};

const lines = (file) =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const replay = async (units, cases) => {
  const threads = Math.min(8, Math.ceil(NodeOS.availableParallelism() / 2), units.length);
  const parts = await Promise.all(
    Array.from(
      { length: threads },
      (_, at) =>
        new Promise((resolve, reject) => {
          const worker = new NodeWorkerThreads.Worker(new URL(import.meta.url), {
            workerData: { units: units.filter((_unit, index) => index % threads === at), cases },
          });
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
    ),
  );
  return parts.flat().sort((one, two) => (one.unit < two.unit ? -1 : 1));
};

const main = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      data: { type: "string" },
      split: { type: "string" },
      verdicts: { type: "string" },
      json: { type: "string" },
      from: { type: "string" },
    },
  });
  if (!values.data || !values.split) throw new Error("--data and --split are required");
  const cases = lines(NodePath.join(values.data, `${values.split}.cases.jsonl`));
  const controls = lines(NodePath.join(values.data, `${values.split}.controls.jsonl`));
  const units = [...new Set([...cases, ...controls].map((item) => item.unit))].sort();
  // What the rows were made from, so saved ones are never counted for another list of bugs.
  const manifest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([values.split, cases, controls]))
    .digest("hex");
  const saved = values.from && JSON.parse(NodeFS.readFileSync(values.from, "utf8"));
  if (saved && saved.manifest !== manifest) throw new Error("--from holds rows of other data");
  const rows = saved ? saved.rows : await replay(units, cases);

  const verdicts = values.verdicts
    ? JSON.parse(NodeFS.readFileSync(values.verdicts, "utf8"))
    : { cases: {}, real: {} };
  const unique = (names) => {
    if (new Set(names).size !== names.length) throw new Error("the rows repeat a change or a bug");
    return names;
  };
  const listed = new Set(cases.map((item) => `${item.unit.slice(0, 12)}#${item.n}`));
  const traced = unique(
    rows.flatMap((row) => row.candidates.map((item) => `${row.unit.slice(0, 12)}#${item.n}`)),
  );
  if (
    !NodeUtil.isDeepStrictEqual(unique(rows.map((row) => row.unit)).sort(), units) ||
    traced.some((name) => !listed.has(name))
  ) {
    throw new Error("the rows are not of these bugs and changes");
  }
  const key = (unit, item) =>
    [
      unit.slice(0, 12),
      item.rule,
      item.file,
      `${item.line}:${item.column ?? 0}`,
      item.message,
    ].join("|");
  const known = new Set([...REGISTRY.LINT_RULES, ...REGISTRY.INVARIANTS].map((rule) => rule.name));
  for (const { rule } of rows.flatMap((row) => [
    ...row.raised,
    ...row.candidates.flatMap((item) => item.hits),
  ])) {
    if (!known.has(rule)) throw new Error(`the rows hold ${rule}, which the registry lacks`);
  }
  const raisedKeys = new Set(rows.flatMap((row) => row.raised.map((item) => key(row.unit, item))));
  for (const name of Object.keys(verdicts.real)) {
    if (!raisedKeys.has(name)) throw new Error(`a verdict matches no finding: ${name}`);
  }
  const prevented = [];
  let candidates = 0;
  for (const row of rows) {
    // Saved rows keep what was found; whether it blocks is up to the registry of this run.
    for (const item of row.raised) item.blocks = blocks(REGISTRY, item);
    for (const item of row.candidates) {
      for (const hit of item.hits) {
        hit.introduced.blocked = Boolean(hit.introduced.commit) && blocks(REGISTRY, hit);
      }
      item.case = `${row.unit.slice(0, 12)}#${item.n}`;
      // A file that did not parse on one side only looks repaired.
      const ready = row.parseErrors > 0 ? [] : item.hits.filter((hit) => hit.introduced.blocked);
      if (ready.length > 0) candidates++;
      const [rule, commit] = (verdicts.cases[item.case] ?? "").split("|");
      const hit = ready.find(
        (one) => one.rule === rule && (!commit || one.introduced.commit === commit),
      );
      if (hit) prevented.push({ case: item.case, rule, introduced: hit.introduced });
    }
    for (const item of row.raised) item.real = verdicts.real[key(row.unit, item)] === true;
  }
  for (const [name, verdict] of Object.entries(verdicts.cases)) {
    const [rule, commit] = verdict.split("|");
    const hits = rows.flatMap((row) =>
      row.candidates.filter((item) => item.case === name).flatMap((item) => item.hits),
    );
    if (!hits.some((hit) => hit.rule === rule && (!commit || hit.introduced.commit === commit))) {
      throw new Error(`a verdict matches no candidate: ${name}`);
    }
  }
  const gating = [...REGISTRY.LINT_RULES, ...REGISTRY.INVARIANTS].filter((rule) => !rule.advisory);
  const count = (test) => rows.filter(test).length;
  const failing = (row) => row.raised.filter((item) => item.blocks);
  const eligible = count((row) => gating.some((rule) => row.exposed.includes(rule.name)));
  const alarms = count((row) => failing(row).some((item) => !item.real));
  const result = {
    split: values.split,
    cases: cases.length,
    candidates,
    prevented: prevented.length,
    percent: Number(((100 * prevented.length) / cases.length).toFixed(1)),
    interval: wilson(prevented.length, cases.length),
    changes: rows.length,
    eligible,
    blocked: count((row) => failing(row).length > 0),
    withFalseFinding: alarms,
    blockedOnlyFalsely: count(
      (row) => failing(row).length > 0 && failing(row).every((item) => !item.real),
    ),
    unreadable: count((row) => row.parseErrors > 0),
    rules: Object.fromEntries(
      [...REGISTRY.LINT_RULES, ...REGISTRY.INVARIANTS].map((rule) => [
        rule.name,
        {
          prevented: prevented.filter((item) => item.rule === rule.name).length,
          eligible: count((row) => row.exposed.includes(rule.name)),
          raised: count((row) => row.raised.some((item) => item.rule === rule.name)),
          withFalseFinding: count((row) =>
            row.raised.some((item) => item.rule === rule.name && !item.real),
          ),
        },
      ]),
    ),
  };
  console.log(JSON.stringify(result, null, 1));
  if (values.json) {
    NodeFS.writeFileSync(
      values.json,
      JSON.stringify({ ...result, prevented, manifest, rows }, null, 1),
    );
  }
};

if (!NodeWorkerThreads.isMainThread) {
  const { units, cases } = NodeWorkerThreads.workerData;
  NodeWorkerThreads.parentPort.postMessage(scoreUnits(units, cases));
} else if (import.meta.main) await main();
