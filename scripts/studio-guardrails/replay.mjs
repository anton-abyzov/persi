#!/usr/bin/env node
// Replays guardrails over past bugs: would they have reported the buggy code, and gone quiet
// once it was fixed? See docs/internals/guardrails.md.
//
//   node scripts/studio-guardrails/replay.mjs --data DIR --split train|val|test [--rules a,b] [--json FILE]
//
// DIR holds <split>.cases.jsonl ({ unit, n, fault: [{ file, start, end }] }), one line per past
// bug, and <split>.controls.jsonl ({ unit }), one line per change that fixed no defect. A
// candidate still needs a judge: it says a finding went away with the fix, not why.
// A sealed split (val, test) prints numbers only; details go to --json.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { addedFindings } from "./compare.mjs";
import { isLintable, lintConfig, lintFiles } from "./lint.mjs";
import { commitTree, readObjects } from "./tree.mjs";

const REPO = NodePath.join(import.meta.dirname, "../..");
// The history to replay; a test points it at a small one.
const ROOT = process.env.GUARDRAILS_ROOT ?? REPO;
// A draft guardrail is replayed from its own registry and plugin before it joins the real ones.
const REGISTRY =
  process.env.GUARDRAILS_REGISTRY ?? NodePath.join(import.meta.dirname, "guardrails.mjs");
const { INVARIANTS, LINT_RULES } = await import(NodeURL.pathToFileURL(REGISTRY).href);

const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 30 });
const jsonl = (file) =>
  NodeFS.existsSync(file)
    ? NodeFS.readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const hash = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The change that brought a finding to main: walks the file's versions back from the fix and
 * returns the last one where the finding is new, or undefined when it came with the first import.
 */
const introduction = (unit, finding) => {
  const rule = LINT_RULES.find((item) => item.name === finding.rule);
  const invariant = INVARIANTS.find((item) => item.name === finding.rule);
  const commits = git(
    "log",
    "--first-parent",
    "-m",
    "--format=%H",
    `${unit}^1`,
    "--",
    finding.file,
    ...(finding.from ? [finding.from] : []),
  )
    .split("\n")
    .filter(Boolean);
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-since-"));
  const has = (commit) => {
    let found;
    if (invariant) found = invariant.run(commitTree(ROOT, commit));
    else {
      const body = NodeChildProcess.spawnSync("git", ["show", `${commit}:${finding.file}`], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 1 << 28,
      });
      if (body.status !== 0) return false;
      const path = NodePath.join(scratch, finding.file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, body.stdout);
      found = lintFiles(scratch, [finding.file], {
        plugins: [rule.plugin ?? []].flat(),
        rules: { [rule.name]: rule.options ?? "error" },
      }).map((item) => ({
        ...item,
        rule: rule.name,
        text: body.stdout.split("\n")[item.line - 1]?.trim() ?? "",
      }));
    }
    return invariant
      ? found.some((item) => item.file === finding.file && item.message === finding.message)
      : addedFindings(found, [{ ...finding, since: undefined }]).length === 0;
  };
  try {
    for (const commit of commits.slice(0, 60)) {
      const parent = NodeChildProcess.spawnSync(
        "git",
        ["rev-parse", "-q", "--verify", `${commit}^1`],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      if (parent.status !== 0) return undefined;
      if (has(commit) && !has(parent.stdout.trim())) return commit.slice(0, 12);
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
  return undefined;
};

const main = () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      data: { type: "string" },
      split: { type: "string" },
      rules: { type: "string" },
      json: { type: "string" },
      "no-since": { type: "boolean" },
    },
  });
  if (!values.data || !values.split) throw new Error("--data and --split are required");
  const cases = jsonl(NodePath.join(values.data, `${values.split}.cases.jsonl`));
  const controls = jsonl(NodePath.join(values.data, `${values.split}.controls.jsonl`));
  const wanted = values.rules?.split(",");
  const on = (name) => !wanted || wanted.includes(name);

  const units = [...new Set([...cases, ...controls].map((item) => item.unit))];
  const changed = new Map(
    units.map((unit) => [
      unit,
      git("diff", "--name-only", "--no-renames", "-z", `${unit}^1`, unit)
        .split("\0")
        .filter((file) => file && !file.startsWith(".repos/")),
    ]),
  );
  for (const item of cases) {
    const files = changed.get(item.unit);
    for (const span of item.fault) if (!files.includes(span.file)) files.push(span.file);
  }

  // Each side of each change on disk, so one lint run covers the whole split.
  const work = NodePath.join(values.data, "work", values.split);
  const trees = new Map();
  const side = (unit, which) => {
    const id = `${unit}/${which}`;
    if (!trees.has(id)) {
      // A tree lists every file of the repository; keep the current change's two only.
      if (trees.size >= 2) trees.clear();
      trees.set(id, commitTree(ROOT, which === "a" ? `${unit}^1` : unit));
    }
    return trees.get(id);
  };
  const listFile = NodePath.join(work, "files.json");
  let files;
  const stamp = hash(JSON.stringify([...changed]));
  const known = NodeFS.existsSync(listFile) && JSON.parse(NodeFS.readFileSync(listFile, "utf8"));
  if (known && known.stamp === stamp) files = known.files;
  else {
    NodeFS.rmSync(work, { recursive: true, force: true });
    const wanted = units.flatMap((unit) =>
      changed
        .get(unit)
        .filter((file) => isLintable(file))
        .flatMap((file) => [
          { path: `${unit}/a/${file}`, name: `${unit}^1:${file}` },
          { path: `${unit}/b/${file}`, name: `${unit}:${file}` },
        ]),
    );
    files = [];
    const texts = readObjects(
      ROOT,
      wanted.map((item) => item.name),
    );
    for (const [index, { path }] of wanted.entries()) {
      if (texts[index] === undefined) continue;
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(work, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(work, path), texts[index]);
      files.push(path);
    }
    NodeFS.writeFileSync(listFile, JSON.stringify({ stamp, files }));
  }

  // One cache entry per rule and its source, so a round only runs the rule it changed.
  const cache = NodePath.join(values.data, "cache", values.split);
  NodeFS.mkdirSync(cache, { recursive: true });
  const plugin = NodePath.join(REPO, "oxlint-plugin-studio");
  const shared = NodeFS.readFileSync(NodePath.join(plugin, "utils.ts"), "utf8");
  const slot = (name, options) => {
    const own = options.source ?? NodePath.join(plugin, "rules", `${name.split("/")[1]}.ts`);
    const text =
      name.startsWith("studio/") && NodeFS.existsSync(own) ? NodeFS.readFileSync(own, "utf8") : "";
    return NodePath.join(
      cache,
      `${name.replaceAll("/", "__")}-${hash(JSON.stringify(options) + text + shared + stamp)}.json`,
    );
  };
  const rules = LINT_RULES.filter((rule) => on(rule.name));
  const missing = rules.filter((rule) => !NodeFS.existsSync(slot(rule.name, rule)));
  if (missing.length > 0) {
    const found = lintFiles(work, files, lintConfig(missing));
    const broken = found.filter((item) => item.rule === "parse-error").length;
    if (broken > 0) console.error(`${broken} files did not parse`);
    for (const rule of missing) {
      const mine = found.filter((item) => item.rule === (rule.reported ?? rule.name));
      NodeFS.writeFileSync(slot(rule.name, rule), JSON.stringify(mine));
    }
  }
  const byUnit = new Map(units.map((unit) => [unit, { a: [], b: [] }]));
  const text = (unit, which, file) => {
    const path = NodePath.join(work, unit, which, file);
    return NodeFS.existsSync(path)
      ? NodeFS.readFileSync(path, "utf8")
      : side(unit, which).read(file);
  };
  for (const rule of rules) {
    for (const item of JSON.parse(NodeFS.readFileSync(slot(rule.name, rule), "utf8"))) {
      const [unit, which, ...rest] = item.file.split("/");
      byUnit.get(unit)[which].push({ ...item, rule: rule.name, file: rest.join("/") });
    }
  }
  for (const invariant of INVARIANTS.filter((item) => on(item.name))) {
    const path = NodePath.join(
      cache,
      `${invariant.name}-${hash(NodeFS.readFileSync(invariant.source, "utf8") + stamp)}.json`,
    );
    if (!NodeFS.existsSync(path)) {
      const all = {};
      for (const unit of units) {
        if (!changed.get(unit).some((file) => invariant.reads.test(file))) continue;
        all[unit] = {
          a: invariant.run(side(unit, "a")),
          b: invariant.run(side(unit, "b")),
        };
      }
      NodeFS.writeFileSync(path, JSON.stringify(all));
    }
    for (const [unit, found] of Object.entries(JSON.parse(NodeFS.readFileSync(path, "utf8")))) {
      for (const which of ["a", "b"]) {
        for (const item of found[which]) {
          byUnit.get(unit)[which].push({ ...item, rule: invariant.name });
        }
      }
    }
  }

  const withText = (unit, which) => {
    const lines = new Map();
    return byUnit.get(unit)[which].map((item) => {
      if (!lines.has(item.file)) {
        lines.set(item.file, (text(unit, which, item.file) ?? "").split("\n"));
      }
      return { ...item, text: item.text ?? (lines.get(item.file)[item.line - 1] ?? "").trim() };
    });
  };
  const sides = new Map(units.map((unit) => [unit, [withText(unit, "a"), withText(unit, "b")]]));
  const distance = (finding, fault) =>
    Math.min(
      ...fault.map((span) =>
        span.file !== finding.file
          ? 1e6
          : Math.max(0, span.start - finding.line, finding.line - span.end),
      ),
    );
  const catches = [];
  for (const item of cases) {
    const [a, b] = sides.get(item.unit);
    // Read backwards: what the fix took away.
    const hits = addedFindings(b, a)
      .map((finding) => ({
        ...finding,
        distance: distance(finding, item.fault),
        since: undefined,
      }))
      .sort((x, y) => x.distance - y.distance)
      .slice(0, 5);
    if (!values["no-since"]) for (const hit of hits) hit.since = introduction(item.unit, hit);
    if (hits.length > 0) catches.push({ unit: item.unit, n: item.n, title: item.title, hits });
  }
  const raised = units
    .map((unit) => ({ unit, new: addedFindings(...sides.get(unit)) }))
    .filter((item) => item.new.length > 0);

  const tally = {};
  const row = (rule) => (tally[rule] ??= { candidates: 0, raised: 0 });
  for (const item of catches)
    for (const r of new Set(item.hits.map((h) => h.rule))) row(r).candidates++;
  for (const item of raised) for (const r of new Set(item.new.map((h) => h.rule))) row(r).raised++;
  const result = {
    split: values.split,
    cases: cases.length,
    candidates: catches.length,
    changes: units.length,
    raised: raised.length,
    rules: tally,
  };
  console.log(JSON.stringify(result, null, 1));
  if (values.json) {
    NodeFS.writeFileSync(values.json, JSON.stringify({ ...result, catches, raised }, null, 1));
  }
};

if (import.meta.main) main();
