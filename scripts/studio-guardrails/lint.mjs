// Runs a fixed set of lint rules over given files and returns plain findings.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const REPO = NodePath.join(import.meta.dirname, "../..");

const SOURCE = /\.(?:[cm]?[jt]sx?)$/u;
const NOT_SOURCE = /(?:^|\/)(?:node_modules|dist|\.repos)\/|\.generated\.|routeTree\.gen|\.d\.ts$/u;
/** Whether a guardrail lint rule reads this path. */
export const isLintable = (file) => SOURCE.test(file) && !NOT_SOURCE.test(file);

const oxlintBin = () => {
  const vitePlus = NodeModule.createRequire(import.meta.url).resolve("vite-plus/package.json");
  const manifest = NodeModule.createRequire(vitePlus).resolve("oxlint/package.json");
  return NodePath.join(NodePath.dirname(manifest), "bin", "oxlint");
};

/** Turns registry entries into what `lintFiles` takes. */
export const lintConfig = (entries) => ({
  plugins: [...new Set(entries.flatMap((rule) => rule.plugin ?? []))],
  rules: Object.fromEntries(
    entries.filter((rule) => !rule.files).map((rule) => [rule.name, rule.options ?? "error"]),
  ),
  overrides: entries
    .filter((rule) => rule.files)
    .map((rule) => ({
      files: rule.files,
      excludeFiles: rule.exclude,
      rules: { [rule.name]: rule.options ?? "error" },
    })),
});

const isWord = (text) => /^(?:if|for|while|switch|catch|return|await|typeof|in|of)$/u.test(text);
/**
 * The call the code from `start` to `end` is an argument of, so two uses of one name stay apart.
 * Empty when there is none close by: the caller then takes the whole line.
 */
const callAround = (text, start, end) => {
  let depth = 0;
  for (let at = start - 1; at >= Math.max(0, start - 400); at--) {
    if (")]}".includes(text[at])) depth++;
    else if (text[at] === ";" && depth === 0) return "";
    else if ("([{".includes(text[at]) && --depth < 0) {
      if (text[at] === "{" && /(?:=>|\))\s*$/u.test(text.slice(0, at))) return "";
      if (text[at] !== "(") {
        depth = 0;
        continue;
      }
      const name = /[\w$.?]+$/u.exec(text.slice(Math.max(0, at - 200), at))?.[0] ?? "";
      if (!name || isWord(name)) return "";
      let open = 0;
      for (let to = at; to < Math.min(text.length, end + 400); to++) {
        if (text[to] === "(") open++;
        else if (text[to] === ")" && --open === 0) return name + text.slice(at, to + 1);
      }
      return "";
    }
  }
  return "";
};

/** `rules` is an oxlint rules object. Returns `{ file, line, column, code, rule, message }[]`, files relative to `cwd`. */
export const lintFiles = (cwd, files, { rules, overrides = [], plugins = [] }) => {
  if (files.length === 0) return [];
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guardrails-"));
  const config = NodePath.join(scratch, "oxlintrc.json");
  NodeFS.writeFileSync(
    config,
    JSON.stringify({
      jsPlugins: [
        {
          name: "studio",
          specifier:
            process.env.GUARDRAILS_PLUGIN ?? NodePath.join(REPO, "oxlint-plugin-studio/index.ts"),
        },
      ],
      categories: { correctness: "off", suspicious: "off", perf: "off" },
      plugins,
      rules,
      overrides,
    }),
  );
  const bin = oxlintBin();
  const findings = [];
  const bytes = new Map();
  const code = (file, span) => {
    if (!span?.length) return "";
    if (!bytes.has(file)) bytes.set(file, NodeFS.readFileSync(NodePath.join(cwd, file)));
    const all = bytes.get(file);
    const end = span.offset + span.length;
    const text = all.subarray(span.offset, end).toString("utf8");
    // A bare name or text says too little: take the call it starts or belongs to.
    if (!/^(?:[\w$.?!]+|(["'`])[^\n]*\1)$/u.test(text)) return text;
    const rest = all.subarray(end).toString("utf8");
    if (!rest.startsWith("(")) {
      const lead = all.subarray(0, span.offset).toString("utf8");
      return callAround(lead + text + rest, lead.length, lead.length + text.length);
    }
    let depth = 0;
    for (let at = 0; at < rest.length; at++) {
      if (rest[at] === "(") depth++;
      else if (rest[at] === ")" && --depth === 0) return text + rest.slice(0, at + 1);
    }
    return "";
  };
  try {
    for (let start = 0; start < files.length; start += 600) {
      const run = NodeChildProcess.spawnSync(
        process.execPath,
        [bin, "--config", config, "--format", "json", ...files.slice(start, start + 600)],
        { cwd, encoding: "utf8", maxBuffer: 1 << 30 },
      );
      if (run.status !== 0 && run.status !== 1) {
        throw new Error(`oxlint exited with ${run.status}: ${run.stderr || run.stdout}`);
      }
      for (const item of JSON.parse(run.stdout).diagnostics) {
        const rule = /^(.+)\((.+)\)$/u.exec(item.code ?? "");
        // A file that does not parse has no rule code: say so instead of passing it.
        const name = rule ? `${rule[1]}/${rule[2]}` : "parse-error";
        findings.push({
          file: item.filename.replaceAll("\\", "/"),
          line: item.labels[0]?.span.line ?? 1,
          column: item.labels[0]?.span.column ?? 1,
          code: code(item.filename, item.labels[0]?.span),
          rule: name,
          message: item.message,
        });
      }
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
  return findings;
};
