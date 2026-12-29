// Runs under `node --test` (the docs-only CI job, with no install) and under the
// repository's Vitest run alike: both provide `it`, so the file takes whichever loads it.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  findTerms,
  LISTING_HEADINGS,
  lintDoc,
  lintFixture,
  lintNotes,
  NOTES_HEADING,
  run,
} from "./app-store-listing.mjs";

const { it } = process.env.VITEST ? await import("vite-plus/test") : await import("node:test");

const terms = (text, options) => findTerms(text, options).map(({ term }) => term);
const brief = (findings) => findings.map(({ field, term, message }) => [field, term ?? message]);

function inTempDir(body) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "app-store-listing-"));
  try {
    return body(directory);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

function write(directory, file, text) {
  const path = NodePath.join(directory, file);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, text);
  return path;
}

const APP_INFO = {
  name: "Persi",
  subtitle: "All your work",
  privacyPolicyUrl: "https://github.com",
};
const VERSION = {
  description: "Your assistant.",
  keywords: "agents,factory",
  promotionalText: "Try it.",
  whatsNew: "Faster.",
  supportUrl: "https://github.com/support",
};

/** Two locales and two versions, with `changes` applied to the last of each. */
function metadata(directory, changes = {}) {
  const appInfo = { ...APP_INFO };
  const version = { ...VERSION };
  for (const [field, text] of Object.entries(changes))
    (field in APP_INFO ? appInfo : version)[field] = text;
  write(directory, "app-info/en-US.json", JSON.stringify(APP_INFO));
  write(directory, "app-info/ja.json", JSON.stringify(appInfo));
  write(directory, "version/1.0.0/en-US.json", JSON.stringify(VERSION));
  write(directory, "version/1.0.1/en-US.json", JSON.stringify(VERSION));
  write(directory, "version/1.0.1/ja.json", JSON.stringify(version));
  return directory;
}
const lintPull = (directory, ...flags) =>
  run(["--no-doc", "--no-fixture", "--metadata", directory, ...flags], directory);

const doc = (changes = {}) =>
  `# Listing\n\n${[...LISTING_HEADINGS, NOTES_HEADING]
    .map(
      (heading) =>
        `## ${heading}\n\nLimit 30.\n\n\`\`\`text\n${changes[heading] ?? "Persi"}\n\`\`\`\n`,
    )
    .join("\n")}`;

for (const field of ["name", "subtitle", "description", "keywords", "promotionalText", "whatsNew"])
  it(`fails on a forbidden name in the ${field} of a metadata pull`, () => {
    inTempDir((directory) => {
      const { code, err } = lintPull(metadata(directory, { [field]: "agents, Claude" }));
      NodeAssert.equal(code, 1);
      NodeAssert.equal(err.length, 2);
      NodeAssert.match(
        err[1],
        new RegExp(`ja\\.json \\[${field}\\]: "Claude" in "agents, Claude"`),
      );
    });
  });

for (const heading of LISTING_HEADINGS)
  it(`fails on a forbidden name in the doc's ${heading}`, () => {
    const findings = lintDoc(doc({ [heading]: "Works with\nTailscale" }), "doc");
    NodeAssert.deepEqual(brief(findings), [[heading, "Tailscale"]]);
  });

it("passes a clean pull and leaves its URL fields alone", () => {
  inTempDir((directory) => {
    const { code, out, err } = lintPull(metadata(directory));
    NodeAssert.deepEqual([code, out.length, err], [0, 1, []]);
  });
});

it("warns about git, and fails on it under --strict", () => {
  inTempDir((directory) => {
    metadata(directory, { keywords: "workflow,git,factory" });
    const relaxed = lintPull(directory);
    NodeAssert.equal(relaxed.code, 0);
    NodeAssert.match(relaxed.err[0], /^warning: .*\[keywords\]: "git"/);
    NodeAssert.equal(lintPull(directory, "--strict").code, 1);
  });
});

it("lets the review notes name Tailscale, Google and GitHub, and nothing else", () => {
  const notes = "Sign in with Apple, Google or GitHub. A private network such as Tailscale works.";
  NodeAssert.deepEqual(lintNotes(notes, "notes"), []);
  NodeAssert.deepEqual(lintDoc(doc({ [NOTES_HEADING]: notes }), "doc"), []);
  NodeAssert.deepEqual(brief(lintNotes(`${notes} Claude, Google Play.`, "notes")), [
    [NOTES_HEADING, "Claude"],
    [NOTES_HEADING, "Google Play"],
  ]);
});

it("passes Apple's own names", () => {
  const text =
    "iPhone, iPad, Mac, Siri, Apple Watch, App Store, TestFlight, Sign in with Apple, Keychain";
  NodeAssert.deepEqual(terms(text), []);
});

it("matches whole words only", () => {
  NodeAssert.deepEqual(terms("digit legit reaction metadata factory solution resolve museum"), []);
  NodeAssert.deepEqual(terms("move the cursor, meta description"), []);
  NodeAssert.deepEqual(terms("Cursor and Meta"), ["Cursor", "Meta"]);
  NodeAssert.deepEqual(terms("GitHub"), ["GitHub"]);
  NodeAssert.deepEqual(terms("ChatGPT"), ["ChatGPT"]);
  NodeAssert.deepEqual(terms("google\nplay"), ["Google Play"]);
});

it("finds names in versions, identifiers and text with no spaces", () => {
  NodeAssert.deepEqual(terms("GPT-5.5 gpt-6-mini GPT5"), ["GPT", "GPT", "GPT"]);
  NodeAssert.deepEqual(terms("claudeAgent acpRegistry_copilot"), ["Claude", "Copilot"]);
  NodeAssert.deepEqual(terms("CLAUDE's"), ["Claude"]);
  NodeAssert.deepEqual(terms("Claudeと連携"), ["Claude"]);
});

it("reads every string literal of the sample data", () => {
  const swift = String.raw`
// "Claude" in a comment, isn't visible
/* "Codex" /* nested */ "Grok" */
let url = "\(url?.scheme ?? "https")://\(host)" // Gemini
let quoted = "say \"hi\" to Opus"
let lines = "one\nSonnet"
let nested = "\(held == 1 ? "Haiku (one)" : "s are") on hold"
let empty = ""
let raw = #"a "Kimi" \n"#
let block = """
  First "line"
  Qwen \(name)
  """
let key = "openai"
`;
  NodeAssert.deepEqual(brief(lintFixture(swift, "swift")), [
    ["line 5", "Opus"],
    ["line 6", "Sonnet"],
    ["line 7", "Haiku"],
    ["line 9", "Kimi"],
    ["line 10", "Qwen"],
    ["line 14", "OpenAI"],
  ]);
});

it("skips the lines between the off and on markers", () => {
  const swift = `let a = "Claude"
// listing-lint: off
let b = "Codex"
// listing-lint: on
let c = "Grok"
`;
  NodeAssert.deepEqual(brief(lintFixture(swift, "swift")), [
    ["line 1", "Claude"],
    ["line 5", "Grok"],
  ]);
});

it("reports markers that do not pair up, and checks what follows them", () => {
  NodeAssert.deepEqual(brief(lintFixture('// listing-lint: off\nlet a = "Claude"\n', "swift")), [
    ["line 1", "listing-lint: off is never turned on again"],
    ["line 2", "Claude"],
  ]);
  NodeAssert.deepEqual(brief(lintFixture("// listing-lint: on\n", "swift")), [
    ["line 1", "listing-lint: on has no off before it"],
  ]);
});

it("reports a string that never closes instead of skipping the rest", () => {
  NodeAssert.deepEqual(brief(lintFixture('let a = "oops\nlet b = "Claude"\n', "swift")), [
    ["line 1", "string is never closed"],
    ["line 2", "Claude"],
  ]);
});

it("reports a field with no fence, an open fence or an empty one", () => {
  const missing = doc().replace("## Keywords", "## Something else");
  NodeAssert.deepEqual(brief(lintDoc(missing, "doc")), [["Keywords", "has no ```text fence"]]);
  NodeAssert.deepEqual(brief(lintDoc(doc({ Subtitle: "" }), "doc")), [
    ["Subtitle", "its ```text fence is empty"],
  ]);
  const open = doc().replace(/\n```\n$/, "\n");
  NodeAssert.deepEqual(brief(lintDoc(open, "doc")), [
    [NOTES_HEADING, "its ```text fence is never closed"],
  ]);
});

it("prints one fence, with either apostrophe in the heading", () => {
  inTempDir((directory) => {
    const file = write(directory, "doc.md", doc({ "What's New": "## Not a heading\nFaster." }));
    const print = (heading) => run(["--doc", file, "--print-fence", heading], directory);
    NodeAssert.deepEqual(print("What\u2019s New"), {
      code: 0,
      out: ["## Not a heading\nFaster."],
      err: [],
    });
    NodeAssert.equal(print("Nope").code, 2);
  });
});

it("exits 2 when an input is missing", () => {
  inTempDir((directory) => {
    NodeAssert.equal(run([], directory).code, 2);
    NodeAssert.equal(run(["--no-doc", "--no-fixture"], directory).code, 2);
    NodeAssert.equal(run(["--unknown"], directory).code, 2);
    NodeAssert.equal(lintPull(directory).code, 2);
    write(directory, "version/1.0.0/en-US.json", "{}");
    NodeAssert.equal(lintPull(directory).code, 2);
    write(directory, "app-info/en-US.json", "not json");
    NodeAssert.equal(lintPull(directory).code, 2);
  });
});
