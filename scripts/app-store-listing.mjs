#!/usr/bin/env node
/**
 * Checks that the App Store listing, the App Review notes and the sample data
 * the app ships name no other company's product. It needs no installed
 * packages, so CI also runs it on pull requests that change only docs.
 *
 *   node scripts/app-store-listing.mjs
 *   node scripts/app-store-listing.mjs --no-doc --no-fixture --metadata <asc metadata pull dir>
 *   node scripts/app-store-listing.mjs --no-doc --no-fixture --notes <file>
 *   node scripts/app-store-listing.mjs --print-fence "Description"
 *
 * Exit codes: 0 clean (warnings may print), 1 findings, 2 missing or unreadable input.
 * --strict turns warnings into findings.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const DOC = "apps/ios/docs/app-store.md";
const FIXTURE = "apps/ios/SWCKit/Sources/SWCSync/FixtureEngine.swift";

export const LISTING_HEADINGS = [
  "App name",
  "Subtitle",
  "Promotional text",
  "Description",
  "Keywords",
  "What's New",
  "What to Test (TestFlight)",
];
export const NOTES_HEADING = "App Review notes";

/** Names that fail in any letter case. The last row is the model families of the sample data. */
const FAIL = [
  ...["Claude", "Anthropic", "Codex", "OpenAI", "ChatGPT", "GPT", "Gemini", "Copilot"],
  ...["GitHub", "Google", "Google Play", "Microsoft", "Grok", "xAI", "Devin", "Windsurf"],
  ...["Antigravity", "Mistral", "DeepSeek", "Qwen", "Kimi", "Ollama", "OpenCode", "Tailscale"],
  ...["Android", "Opus", "Sonnet", "Haiku", "Fable", "Llama"],
  ...["Muse", "Wonder Full", "Sol", "Luna", "Astra"],
];
/** Ordinary words in lower case, so only the capitalised form fails. */
const FAIL_CAPITALISED = ["Cursor", "Meta"];
const WARN = ["git", "npm", "Linux", "React", "Windows", "Slack", "Notion", "YouTube"];
/** App Review needs these to follow the notes. "Google Play" is a term of its own and still fails. */
const NOTES_ALLOWED = new Set(["Tailscale", "Google", "GitHub"]);

const pattern = (term, flags) => new RegExp(term.replaceAll(" ", "\\s+"), flags);
const TERMS = [
  ...FAIL.map((term) => ({ term, level: "fail", glued: true, regex: pattern(term, "gi") })),
  ...FAIL_CAPITALISED.map((term) => ({ term, level: "fail", regex: pattern(term, "g") })),
  ...WARN.map((term) => ({ term, level: "warn", regex: pattern(term, "gi") })),
];

// Only Latin letters join a word: a name directly beside Japanese or Cyrillic text still counts.
const WORD = /[\p{Script=Latin}\p{N}]/u;
const LOWER = /\p{Ll}/u;
const UPPER = /\p{Lu}/u;

/**
 * Whether text[start, end) stands as a word. `glued` names also count inside identifiers
 * (claudeAgent, myClaude) and before a version number (GPT5).
 */
function isWord(text, start, end, glued) {
  const before = text[start - 1] ?? "";
  const after = text[end] ?? "";
  const opens = !WORD.test(before) || (glued && LOWER.test(before) && UPPER.test(text[start]));
  const closes =
    !WORD.test(after) ||
    (glued && (/\d/.test(after) || (LOWER.test(text[end - 1]) && UPPER.test(after))));
  return opens && closes;
}

/** The terms in one text, in order: `[{ term, level, excerpt }]`. */
export function findTerms(text, { notes = false } = {}) {
  const hits = [];
  for (const { term, level, glued, regex } of TERMS) {
    for (const match of text.matchAll(regex)) {
      const start = match.index;
      const end = start + match[0].length;
      if (isWord(text, start, end, glued)) hits.push({ term, level, start, end });
    }
  }
  return (
    hits
      // "Google Play" is one finding, not also "Google".
      .filter(
        (hit) =>
          !hits.some(
            (other) =>
              other.start <= hit.start &&
              other.end >= hit.end &&
              other.end - other.start > hit.end - hit.start,
          ),
      )
      .filter((hit) => !(notes && NOTES_ALLOWED.has(hit.term)))
      .toSorted((a, b) => a.start - b.start)
      .map(({ term, level, start, end }) => ({ term, level, excerpt: excerpt(text, start, end) }))
  );
}

function excerpt(text, start, end) {
  const from = Math.max(0, start - 30);
  const to = Math.min(text.length, end + 30);
  const cut = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "..." : ""}${cut}${to < text.length ? "..." : ""}`;
}

const lint = (source, field, text, options) =>
  findTerms(text, options).map((hit) => ({ source, field, ...hit }));
/** Something that stops the check from reading a field: always a failure. */
const problem = (source, field, message) => ({ source, field, level: "fail", message });

const headingKey = (heading) => heading.trim().replaceAll("\u2019", "'").toLowerCase();

/** The text fences under each level-2 heading: `[{ heading, text, closed }]`. */
export function textFences(markdown) {
  const fences = [];
  let heading = null;
  let fence = null;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1].startsWith(fence.mark)) {
        fence.closed = true;
        fence = null;
      } else fence.lines.push(line);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (open) {
      fence = { heading, mark: open[1], language: open[2], lines: [], closed: false };
      fences.push(fence);
    } else heading = /^## (.+)$/.exec(line)?.[1] ?? heading;
  }
  return fences
    .filter((entry) => entry.heading !== null && entry.language === "text")
    .map((entry) => ({
      heading: entry.heading.trim(),
      text: entry.lines.join("\n"),
      closed: entry.closed,
    }));
}

/** Findings for every store field of the listing doc. A field without a fence is a finding too. */
export function lintDoc(markdown, source) {
  const fences = textFences(markdown);
  return [...LISTING_HEADINGS, NOTES_HEADING].flatMap((heading) => {
    const own = fences.filter((fence) => headingKey(fence.heading) === headingKey(heading));
    if (own.length === 0) return [problem(source, heading, "has no ```text fence")];
    return own.flatMap(({ text, closed }) => {
      if (!closed) return [problem(source, heading, "its ```text fence is never closed")];
      if (text.trim() === "") return [problem(source, heading, "its ```text fence is empty")];
      return lint(source, heading, text, { notes: heading === NOTES_HEADING });
    });
  });
}

export function lintNotes(text, source) {
  if (text.trim() === "") return [problem(source, NOTES_HEADING, "the file is empty")];
  return lint(source, NOTES_HEADING, text, { notes: true });
}

const FIELDS = {
  "app-info": ["name", "subtitle"],
  version: ["description", "keywords", "promotionalText", "whatsNew"],
};

class InputError extends Error {}

function readText(file) {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    throw new InputError(`cannot read ${file} (${error.code})`);
  }
}

function localeFiles(directory) {
  let names;
  try {
    names = NodeFS.readdirSync(directory);
  } catch (error) {
    throw new InputError(`cannot read ${directory} (${error.code})`);
  }
  const files = names.filter((name) => name.endsWith(".json") && !name.startsWith(".")).toSorted();
  if (files.length === 0) throw new InputError(`${directory} has no locale files`);
  return files.map((name) => NodePath.join(directory, name));
}

/** Findings for an `asc metadata pull` directory: every locale of every version in it. */
export function lintMetadata(directory) {
  const versions = NodePath.join(directory, "version");
  const folders = NodeFS.existsSync(versions)
    ? NodeFS.readdirSync(versions, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => NodePath.join(versions, entry.name))
        .toSorted()
    : [];
  if (folders.length === 0) throw new InputError(`${versions} has no version folders`);
  const files = [
    ...localeFiles(NodePath.join(directory, "app-info")).map((file) => ["app-info", file]),
    ...folders.flatMap(localeFiles).map((file) => ["version", file]),
  ];
  return files.flatMap(([kind, file]) => {
    let values;
    try {
      values = JSON.parse(readText(file));
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(`${file} is not valid JSON`);
    }
    const source = NodePath.relative(directory, file);
    return FIELDS[kind].flatMap((field) => {
      const value = values?.[field] ?? "";
      return typeof value === "string"
        ? lint(source, field, value)
        : [problem(source, field, "is not text")];
    });
  });
}

const ESCAPES = { n: "\n", r: "\r", t: "\t", 0: "\0", '"': '"', "'": "'", "\\": "\\" };

/**
 * The string literals and line comments of a Swift file. Literals inside an interpolation are
 * listed on their own; the interpolated code itself becomes a space in the outer literal.
 */
export function scanSwift(source) {
  const literals = [];
  const comments = [];
  const problems = [];
  let at = 0;
  let line = 1;
  const advance = (count) => {
    for (const end = Math.min(at + count, source.length); at < end; at += 1)
      if (source[at] === "\n") line += 1;
  };

  function blockComment() {
    const opened = line;
    let depth = 0;
    do {
      if (source.startsWith("/*", at)) {
        depth += 1;
        advance(2);
      } else if (source.startsWith("*/", at)) {
        depth -= 1;
        advance(2);
      } else advance(1);
    } while (depth > 0 && at < source.length);
    if (depth > 0) problems.push({ line: opened, message: "comment is never closed" });
  }

  function literal(hashes, quotes) {
    const opened = line;
    const close = quotes + hashes;
    const escape = `\\${hashes}`;
    let text = "";
    advance(hashes.length + quotes.length);
    while (at < source.length && !source.startsWith(close, at)) {
      if (quotes === '"' && source[at] === "\n") break;
      if (!source.startsWith(escape, at)) {
        text += source[at];
        advance(1);
        continue;
      }
      advance(escape.length);
      const unicode = /^u\{([0-9a-fA-F]{1,6})\}/.exec(source.slice(at, at + 10));
      const lineEnd = /^[ \t]*\r?\n/.exec(source.slice(at, at + 80));
      if (source[at] === "(") {
        advance(1);
        code(true);
        text += " ";
      } else if (unicode && Number.parseInt(unicode[1], 16) <= 0x10ffff) {
        text += String.fromCodePoint(Number.parseInt(unicode[1], 16));
        advance(unicode[0].length);
      } else if (lineEnd) advance(lineEnd[0].length);
      else {
        text += ESCAPES[source[at]] ?? source[at] ?? "";
        advance(1);
      }
    }
    if (source.startsWith(close, at)) advance(close.length);
    else problems.push({ line: opened, message: "string is never closed" });
    literals.push({ line: opened, text });
  }

  /** Reads code to the end of the file, or to the bracket that ends an interpolation. */
  function code(interpolation) {
    let depth = 0;
    while (at < source.length) {
      if (source.startsWith("//", at)) {
        const end = source.indexOf("\n", at);
        const text = source.slice(at, end === -1 ? source.length : end);
        comments.push({ line, text });
        advance(text.length);
        continue;
      }
      if (source.startsWith("/*", at)) {
        blockComment();
        continue;
      }
      if (source[at] === '"' || source[at] === "#") {
        const open = /^(#*)("""|")/.exec(source.slice(at, at + 16));
        if (open) {
          // "" is an empty string; three quotes only open a block before a line end, as in Swift.
          const block = open[2] === '"""' && /^[ \t]*\r?\n/.test(source.slice(at + open[0].length));
          literal(open[1], block ? '"""' : '"');
          continue;
        }
      }
      if (interpolation && source[at] === "(") depth += 1;
      if (interpolation && source[at] === ")") {
        if (depth === 0) {
          advance(1);
          return;
        }
        depth -= 1;
      }
      advance(1);
    }
  }

  code(false);
  return {
    literals: literals.toSorted((a, b) => a.line - b.line),
    comments,
    problems,
  };
}

/**
 * Findings for the sample data: every string literal counts as visible, except those between a
 * "// listing-lint: off" and a "// listing-lint: on" line.
 */
export function lintFixture(swift, source) {
  const { literals, comments, problems } = scanSwift(swift);
  const findings = problems.map(({ line, message }) => problem(source, `line ${line}`, message));
  const skipped = [];
  let off = null;
  for (const { line, text } of comments) {
    const marker = /\/\/ listing-lint: (off|on)\b/.exec(text)?.[1];
    if (marker === "off") {
      if (off === null) off = line;
      else findings.push(problem(source, `line ${line}`, "listing-lint is already off"));
    } else if (marker === "on") {
      if (off === null)
        findings.push(problem(source, `line ${line}`, "listing-lint: on has no off before it"));
      else skipped.push([off, line]);
      off = null;
    }
  }
  if (off !== null)
    findings.push(problem(source, `line ${off}`, "listing-lint: off is never turned on again"));
  for (const { line, text } of literals) {
    if (skipped.some(([from, to]) => line > from && line < to)) continue;
    findings.push(...lint(source, `line ${line}`, text));
  }
  return findings;
}

const describe = ({ source, field, term, message, excerpt: around }) =>
  `${source} [${field}]: ${message ?? `"${term}" in "${around}"`}`;

/** Runs the command line and returns `{ code, out, err }`; `root` holds the default files. */
export function run(argv, root) {
  try {
    return check(argv, root);
  } catch (error) {
    if (error instanceof InputError || String(error?.code).startsWith("ERR_PARSE_ARGS"))
      return { code: 2, out: [], err: [error.message] };
    throw error;
  }
}

function check(argv, root) {
  const { values } = NodeUtil.parseArgs({
    args: argv,
    options: {
      doc: { type: "string" },
      metadata: { type: "string" },
      fixture: { type: "string" },
      notes: { type: "string" },
      "print-fence": { type: "string" },
      strict: { type: "boolean" },
      "no-doc": { type: "boolean" },
      "no-fixture": { type: "boolean" },
    },
  });
  const doc = values.doc ?? NodePath.join(root, DOC);
  const fixture = values.fixture ?? NodePath.join(root, FIXTURE);
  const label = (file) => {
    const relative = NodePath.relative(root, NodePath.resolve(file));
    return relative.startsWith("..") ? file : relative;
  };

  const wanted = values["print-fence"];
  if (wanted !== undefined) {
    const fence = textFences(readText(doc)).find(
      ({ heading, closed }) => closed && headingKey(heading) === headingKey(wanted),
    );
    if (!fence) throw new InputError(`${label(doc)} has no \`\`\`text fence under "## ${wanted}"`);
    return { code: 0, out: [fence.text], err: [] };
  }

  const checked = [];
  const findings = [];
  const add = (name, found) => {
    checked.push(name);
    findings.push(...found);
  };
  if (!values["no-doc"]) add(label(doc), lintDoc(readText(doc), label(doc)));
  if (!values["no-fixture"]) add(label(fixture), lintFixture(readText(fixture), label(fixture)));
  if (values.metadata !== undefined) add(label(values.metadata), lintMetadata(values.metadata));
  if (values.notes !== undefined)
    add(label(values.notes), lintNotes(readText(values.notes), label(values.notes)));
  if (checked.length === 0) throw new InputError("nothing to check: name a file or a directory");

  const failures = findings.filter(({ level }) => values.strict || level === "fail");
  const warnings = findings.filter((finding) => !failures.includes(finding));
  const err = warnings.map((finding) => `warning: ${describe(finding)}`);
  if (failures.length > 0) {
    err.push(
      `The store listing, review notes or sample data need a change (${failures.length}). Use a neutral word instead:`,
      ...failures.map((finding) => `  ${describe(finding)}`),
    );
    return { code: 1, out: [], err };
  }
  const count = warnings.length === 1 ? "1 warning" : `${warnings.length} warnings`;
  return { code: 0, out: [`${checked.join(", ")}: no forbidden names, ${count}`], err };
}

if (
  process.argv[1] &&
  import.meta.url === NodeURL.pathToFileURL(NodeFS.realpathSync(process.argv[1])).href
) {
  const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
  const { code, out, err } = run(process.argv.slice(2), root);
  for (const line of err) console.error(line);
  for (const line of out) console.log(line);
  process.exitCode = code;
}
