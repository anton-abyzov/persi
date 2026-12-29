#!/usr/bin/env node
/**
 * Checks that the App Store listing, the App Review notes and the sample data
 * the app ships name no other company's product. The sample data is every
 * Fixture*.swift of SWCSync and the Watch app's FixtureLink.swift; --fixture <file>, which
 * may repeat, checks other files instead. It needs no installed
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
const FIXTURE_FOLDER = "apps/ios/SWCKit/Sources/SWCSync";
const WATCH_FIXTURE = "apps/ios/Watch/FixtureLink.swift";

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

/** Names that fail in any letter case. */
const FAIL = [
  ...["Claude", "Anthropic", "Codex", "Open AI", "ChatGPT", "GPT", "Gemini", "Copilot"],
  ...["GitHub", "Google", "Google Play", "Play Store", "Microsoft", "Grok", "xAI", "Devin"],
  ...["Windsurf", "Antigravity", "Mistral", "Deep Seek", "Qwen", "Kimi", "Ollama", "OpenCode"],
  ...["Tailscale", "Android", "Eleven Labs", "Wispr", "Cursor AI", "Meta AI"],
  ...["Opus", "Sonnet", "Haiku", "Fable", "Llama"],
];
/** Model families of the sample data. They are ordinary words too, so "muses" passes. */
const FAIL_FAMILY = ["Muse", "Wonder Full", "Sol", "Luna", "Astra"];
/**
 * Spellings that no ordinary English word contains, so they fail inside a longer word too, in
 * any letter case: "claudecode", "GPTPRO". "OpenAI" leaves out "openair" and "openaid".
 */
const FAIL_ANYWHERE = [
  ...["Claude", "Codex", "ChatGPT", "GPT", "Copilot", "GitHub", "Google", "Google Play"],
  ...["Microsoft", "Antigravity", "Deep Seek", "Qwen", "Ollama", "OpenCode", "Tailscale"],
  ...["Eleven Labs", "Wispr", "Cursor AI", "Meta AI"],
].map((term) => [term, term.replaceAll(" ", "")]);
FAIL_ANYWHERE.push(["Open AI", "OpenAI(?![rd])"]);
/** Ordinary words in lower case, so only "Cursor" and "CURSOR" fail. */
const FAIL_CAPITALISED = ["Cursor", "Meta"];
const WARN = ["git", "npm", "Linux", "YouTube"];
const WARN_CAPITALISED = ["React", "Windows", "Slack", "Notion"];
/** App Review needs these to follow the notes. "Google Play" is a term of its own and still fails. */
const NOTES_ALLOWED = new Set(["Tailscale", "Google", "GitHub"]);

/** Between two parts of a name: nothing, spaces, dashes or one mark. A comma splits keywords. */
const GAP = String.raw`(?:[\s_\p{Pd}]*|[./:\u00b7])`;
const anyCase = (term) => new RegExp(term.replaceAll(" ", GAP), "giu");
const capitalised = (term) => new RegExp(`${term}|${term.toUpperCase()}`, "gu");
/** How a finding spells the names that are written as one word. */
const SPELLED = {
  "Open AI": "OpenAI",
  "Deep Seek": "DeepSeek",
  "Eleven Labs": "ElevenLabs",
};
const terms = (names, level, options, toRegex) =>
  names.map((name) => ({ term: SPELLED[name] ?? name, level, ...options, regex: toRegex(name) }));
const TERMS = [
  ...terms(FAIL, "fail", { glued: true, plural: true }, anyCase),
  ...terms(FAIL_FAMILY, "fail", { glued: true }, anyCase),
  ...FAIL_ANYWHERE.flatMap(([name, spelling]) =>
    terms([name], "fail", { anywhere: true }, () => new RegExp(spelling, "gi")),
  ),
  ...terms(FAIL_CAPITALISED, "fail", { glued: true, plural: true }, capitalised),
  ...terms(WARN, "warn", {}, anyCase),
  ...terms(WARN_CAPITALISED, "warn", {}, capitalised),
];

// Only Latin letters join a word: a name directly beside Japanese or Cyrillic text still counts.
const WORD = /[\p{Script=Latin}\p{N}]/u;
const LOWER = /\p{Ll}/u;
const UPPER = /\p{Lu}/u;

/** Folds full-width letters and drops trademark signs and characters that do not show. */
const normalise = (text) =>
  text
    .replace(/[\u2122\u00ae\u00a9\u2120]/g, "")
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

/** Whether a name may start at `start`; `glued` also takes myClaude, APIClaude and v4GPT. */
function opensWord(text, start, glued) {
  const before = text[start - 1] ?? "";
  if (!WORD.test(before)) return true;
  if (!glued) return false;
  if (/\d/.test(before)) return true;
  if (!UPPER.test(text[start])) return false;
  return LOWER.test(before) || LOWER.test(text[start + 1] ?? "");
}

/** Whether a name may end at `end`; `glued` also takes claudeAgent, OpenAIKey and GPT5. */
function closesWord(text, start, end, glued) {
  const after = text[end] ?? "";
  if (!WORD.test(after)) return true;
  if (!glued) return false;
  if (/\d/.test(after)) return true;
  // In an all-caps word the next capital says nothing (METADATA), unless a new word starts there.
  return (
    UPPER.test(after) && (LOWER.test(text.slice(start, end)) || LOWER.test(text[end + 1] ?? ""))
  );
}

/** Whether text[start, end) stands as a word, or with `plural` as a word and its plural s. */
function isWord(text, start, end, { glued, plural }) {
  if (!opensWord(text, start, glued)) return false;
  if (closesWord(text, start, end, glued)) return true;
  return plural === true && /s/i.test(text[end] ?? "") && closesWord(text, start, end + 1, glued);
}

/** The terms in one text, in order: `[{ term, level, excerpt }]`. */
export function findTerms(raw, { notes = false } = {}) {
  const text = normalise(raw);
  const hits = [];
  for (const { term, level, anywhere, regex, ...shape } of TERMS) {
    for (const match of text.matchAll(regex)) {
      const start = match.index;
      const end = start + match[0].length;
      if (!anywhere && !isWord(text, start, end, shape)) continue;
      if (hits.some((hit) => hit.term === term && hit.start === start && hit.end === end)) continue;
      hits.push({ term, level, start, end });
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
      continue;
    }
    // A level-1 heading ends the section, so nothing under it counts as the field above.
    const title = /^ {0,3}(#{1,2})(?:[ \t]+(.*))?$/.exec(line);
    if (title) heading = (title[1] === "##" && title[2]?.trim()) || null;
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
    const extra =
      own.length > 1
        ? [problem(source, heading, `has ${own.length} \`\`\`text fences, not one`)]
        : [];
    const found = own.flatMap(({ text, closed }) => {
      if (!closed) return [problem(source, heading, "its ```text fence is never closed")];
      if (text.trim() === "") return [problem(source, heading, "its ```text fence is empty")];
      return lint(source, heading, text, { notes: heading === NOTES_HEADING });
    });
    return [...extra, ...found];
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

/** The files of one folder whose name matches, sorted. None at all is an input error. */
function filesIn(directory, name, what) {
  let names;
  try {
    names = NodeFS.readdirSync(directory);
  } catch (error) {
    throw new InputError(`cannot read ${directory} (${error.code})`);
  }
  const files = names.filter((file) => name.test(file)).toSorted();
  if (files.length === 0) throw new InputError(`${directory} has no ${what}`);
  return files.map((file) => NodePath.join(directory, file));
}
const localeFiles = (directory) => filesIn(directory, /^[^.].*\.json$/, "locale files");

/** Everything the app can show as sample data, on the phone and on the watch. */
const defaultFixtures = (root) => [
  ...filesIn(NodePath.join(root, FIXTURE_FOLDER), /^Fixture.*\.swift$/, "Fixture*.swift files"),
  NodePath.join(root, WATCH_FIXTURE),
];

/** Findings for an `asc metadata pull` directory: every locale of every version in it. */
export function lintMetadata(directory) {
  const versions = NodePath.join(directory, "version");
  const folders = NodeFS.existsSync(versions)
    ? NodeFS.readdirSync(versions, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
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
    if (values === null || typeof values !== "object" || Array.isArray(values))
      return [problem(source, "file", "is not a JSON object")];
    return FIELDS[kind].flatMap((field) => {
      const value = values[field] ?? "";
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
      const unicode = /^u\{([0-9a-fA-F]{1,8})\}/.exec(source.slice(at, at + 11));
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
        const before = source.slice(source.lastIndexOf("\n", at - 1) + 1, at);
        comments.push({ line, text, alone: at === 0 || before.trim() === "" });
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
 * "// listing-lint: off" and a "// listing-lint: on" marker, each alone on its line.
 */
export function lintFixture(swift, source) {
  const { literals, comments, problems } = scanSwift(swift);
  const findings = problems.map(({ line, message }) => problem(source, `line ${line}`, message));
  const skipped = [];
  let off = null;
  for (const { line, text, alone } of comments) {
    const marker = alone ? /^\/\/[ \t]*listing-lint:[ \t]*(off|on)\s*$/.exec(text)?.[1] : null;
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
      fixture: { type: "string", multiple: true },
      notes: { type: "string" },
      "print-fence": { type: "string" },
      strict: { type: "boolean" },
      "no-doc": { type: "boolean" },
      "no-fixture": { type: "boolean" },
    },
  });
  const doc = values.doc ?? NodePath.join(root, DOC);
  const label = (file) => {
    const relative = NodePath.relative(root, NodePath.resolve(file));
    return relative.startsWith("..") ? file : relative;
  };

  const wanted = values["print-fence"];
  if (wanted !== undefined) {
    const own = textFences(readText(doc)).filter(
      ({ heading }) => headingKey(heading) === headingKey(wanted),
    );
    if (own.length !== 1 || !own[0].closed)
      throw new InputError(
        `${label(doc)} needs exactly one closed \`\`\`text fence under "## ${wanted}", found ${own.length}`,
      );
    return { code: 0, out: [own[0].text], err: [] };
  }

  const checked = [];
  const findings = [];
  const add = (name, found) => {
    checked.push(name);
    findings.push(...found);
  };
  if (!values["no-doc"]) add(label(doc), lintDoc(readText(doc), label(doc)));
  if (!values["no-fixture"])
    for (const file of values.fixture ?? defaultFixtures(root))
      add(label(file), lintFixture(readText(file), label(file)));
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
  const names = checked.length > 3 ? `${checked.length} files` : checked.join(", ");
  return { code: 0, out: [`${names}: no forbidden names, ${count}`], err };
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
