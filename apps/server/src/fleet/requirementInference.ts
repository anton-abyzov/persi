import type { MachineNeeds, OrchestratorMcpLaunchNeed } from "@specweave-studio/contracts";
import { MachineProgram } from "@specweave-studio/contracts";
import * as Schema from "effect/Schema";

type Resolution = {
  readonly needs: OrchestratorMcpLaunchNeed[];
  readonly unknown: string | undefined;
  readonly uncertain?: string;
};

const knownProgram = Schema.is(MachineProgram);
const osName = (name: string): OrchestratorMcpLaunchNeed | undefined => {
  if (name === "macos" || name === "mac") return "macos";
  if (name === "linux" || name === "windows") return name;
  return undefined;
};
const programId = (name: string): OrchestratorMcpLaunchNeed | undefined => {
  if (knownProgram(name)) return name;
  if (name === "xcode" || name === "xcodebuild") return "xcode";
  return undefined;
};

const reference =
  /\b(?:compare|comparison|alternatives?|document(?:ation)?|docs?|write about|describe how to|explain how to)\b/iu;
const negated = /\b(?:not|no|never|avoid|without|don't|doesn't|isn't|cannot|can't|skip)\b/iu;
// Require a whole version number (1-4 digit major, dotted, or .x wildcard),
// not a function call like randomBytes(32), IPv4 address, Blender 3D, a count,
// or a bare 8-digit YYYYMMDD date.
const releaseSuffix =
  /^(?:\s+[@:(]?|\s*[@:]|(?=[<>=~^]))\s*(?:(?:minimum|exact|at least|at most)\s+)?(?:version\s*)?(?:[<>=~^]+\s*)?v?(?!\d+\.\d+\.\d+\.\d+\b)\d{1,4}(?:\.(?:\d+|x))*\b(?!\s*(?:times?|runs?|copies|files?|frames?|clips?|videos?|seconds?|minutes?)\b)/iu;
// Catalog programs and OS names also allow parenthesized versions without a space (Blender(4.2), macOS(15)).
const knownReleaseSuffix =
  /^\s*[@:(]?\s*(?:(?:minimum|exact|at least|at most)\s+)?(?:version\s*)?(?:[<>=~^]+\s*)?v?(?!\d+\.\d+\.\d+\.\d+\b)\d{1,4}(?:\.(?:\d+|x))*\b(?!\s*(?:times?|runs?|copies|files?|frames?|clips?|videos?|seconds?|minutes?)\b)/iu;
const explicitVersionSuffix =
  /^(?:\s+[@:(]?|\s*[@:]|(?=[<>=~^]))\s*(?:(?:minimum|exact|at least|at most)\s+)?(?:version\s*v?\d+(?:\.(?:\d+|x))*|(?:[<>=~^]+\s*v?|v)\d+(?:\.(?:\d+|x))*)\b/iu;
const cliFileOrIpArg =
  /^\s*(?:0\d\b|\d+(?:[-.]+[a-z0-9_]+)*\.(?:sh|bash|zsh|py|mjs|cjs|js|ts|rb|pl|txt|json|ya?ml|md|csv|log)\b|\d{4}-\d{2}-\d{2}\b|\d+\.\d+\.\d+\.\d+\b)/iu;
const cliNumericPathArg =
  /^\s*\d+(?:-+[a-z0-9_]+)*(?:(?:\/\d+)*\/[a-z_]|(?:\/[a-z0-9_.-]+)+\.(?:sh|bash|zsh|py|mjs|cjs|js|ts|rb|pl|txt|json|ya?ml|md|csv|log)\b)/iu;
const namedRelease = /\b(?:macOS|Mac OS X)\s+(?:Sonoma|Sequoia|Ventura|Tahoe|Monterey|Big Sur)\b/iu;
const releaseFirst =
  /\b(?:(?:latest|newest|current|specific|exact|minimum)\s+(?:version of )?|version\s+v?\d[\w.+-]*\s+of\s+)(?:ffmpeg|blender|skydive|xcode|macos|windows|linux|ios simulator)\b/iu;
function versionRequested(clause: string) {
  if (namedRelease.test(clause) || releaseFirst.test(clause)) return true;
  for (const match of clause.matchAll(
    /\b(?:skydive|ffmpeg|blender|xcode(?:build)?|ios simulator|macos|windows|linux)\b/giu,
  )) {
    if (knownReleaseSuffix.test(clause.slice(match.index + match[0].length))) return true;
  }
  return false;
}
const versionReason =
  "Cannot verify the required program or OS version. Machine checks establish availability only.";
const appReason = "Cannot identify the required program. Specify the program and OS in needs.";
// Formats, programming languages, HTTP verbs, common technical acronyms, and
// calendar words are not requests to operate a local desktop application.
// Explicit program declarations and software markers still take precedence.
const ordinary = new Set([
  "api",
  "aws",
  "cli",
  "cpu",
  "css",
  "csv",
  "git",
  "github",
  "html",
  "http",
  "https",
  "json",
  "jsx",
  "jwt",
  "markdown",
  "mcp",
  "tdd",
  "english",
  "ascii",
  "unicode",
  "ci",
  "pdf",
  "png",
  "pr",
  "readme",
  "react",
  "rest",
  "sql",
  "ssh",
  "svg",
  "toml",
  "tsx",
  "typescript",
  "javascript",
  "go",
  "rust",
  "php",
  "java",
  "jsonl",
  "xml",
  "yaml",
  "ui",
  "url",
  "utc",
  "utf-8",
  "utf8",
  "uuid",
  "ux",
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "connect",
  "trace",
  "est",
  "edt",
  "pst",
  "pdt",
  "gmt",
  "cet",
  "pid",
  "dom",
  "dns",
  "tls",
  "ssl",
  "wal",
  "sse",
  "ocr",
  "tts",
  "stt",
  "llm",
  "rag",
  "sdk",
  "rpc",
  "ipc",
  "cdn",
  "waf",
  "rss",
  "seo",
  "cors",
  "csrf",
  "xss",
  "csp",
  "hmac",
  "sha",
  "md5",
  "aes",
  "rsa",
  "iso",
  "uri",
  "urn",
  "crud",
  "acid",
  "ansi",
  "posix",
  "stdin",
  "stdout",
  "stderr",
  "eof",
  "tty",
  "gpu",
  "ram",
  "ssd",
  "hdd",
  "fps",
  "dpi",
  "hdr",
  "rgb",
  "hex",
  "oauth",
  "totp",
  "otp",
  "mfa",
  "sso",
  "gui",
  "tui",
  "acl",
  "e2e",
  "uat",
  "lan",
  "wan",
  "vpn",
  "nat",
  "smtp",
  "imap",
  "grpc",
  "cdp",
  "lsp",
  "dap",
  "acp",
  "jpg",
  "jpeg",
  "webp",
  "avif",
  "gif",
  "mp3",
  "mp4",
  "mov",
  "wav",
  "aac",
  "hls",
  "srt",
  "vtt",
  "zip",
  "tar",
  "tsv",
  "ndjson",
  "scss",
  "mdx",
  "raw",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]);
// Standard OS, shell, and developer CLI executables that routinely appear in
// command examples with flags (e.g. "run curl -s ...", "run python3 -I ...").
// Explicit software markers ("installed", "app", "Required program:") and
// version constraints ("Run Python 3.12", "Use Node 22") still take precedence.
const standardCli = new Set([
  "curl",
  "wget",
  "python",
  "python3",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "bash",
  "sh",
  "zsh",
  "fish",
  "env",
  "git",
  "gh",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sed",
  "awk",
  "find",
  "xargs",
  "sort",
  "uniq",
  "cut",
  "tr",
  "head",
  "tail",
  "cat",
  "ls",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "chmod",
  "chown",
  "ps",
  "pgrep",
  "pkill",
  "kill",
  "lsof",
  "df",
  "du",
  "wc",
  "diff",
  "patch",
  "tar",
  "zip",
  "unzip",
  "gzip",
  "gunzip",
  "shasum",
  "sha256sum",
  "openssl",
  "ssh",
  "scp",
  "rsync",
  "sqlite3",
  "jq",
  "yq",
  "make",
  "cmake",
  "vitest",
  "jest",
  "pytest",
  "mypy",
  "ruff",
  "eslint",
  "prettier",
  "tsc",
  "tsx",
  "cargo",
  "rustc",
  "go",
  "ruby",
  "perl",
  "php",
  "java",
  "javac",
  "swift",
  "clang",
  "gcc",
  "plutil",
  "ioreg",
  "defaults",
  "osascript",
  "launchctl",
  "pbcopy",
  "pbpaste",
  "persi",
  "specweave",
  "specweave-studio",
  "wrangler",
  "vp",
  "vite",
  "playwright",
  "pip",
  "pip3",
  "uv",
  "brew",
  "date",
  "printf",
  "echo",
  "sleep",
  "timeout",
  "nice",
  "tee",
  "stat",
  "readlink",
  "realpath",
  "mktemp",
  "which",
  "uname",
  "sw_vers",
  "sysctl",
  "touch",
  "ln",
  "rmdir",
  "file",
  "basename",
  "dirname",
  "pwd",
  "whoami",
  "hostname",
  "killall",
  "nohup",
  "dig",
  "ping",
  "nc",
]);
// Standard CLI runtimes and toolchains where a bare major version number
// ("Use Node 22", "Run python 3.12") is a version constraint rather than a
// positional numeric argument ("run sleep 60", "run date 20270102").
const versionedCli = new Set([
  "python",
  "python3",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "ruby",
  "perl",
  "php",
  "java",
  "javac",
  "swift",
  "clang",
  "gcc",
  "go",
  "rustc",
  "cargo",
  "bash",
  "zsh",
  "git",
  "cmake",
  "openssl",
  "sqlite3",
  "playwright",
  "vite",
  "uv",
]);
// Unmarked web services, SaaS dashboards, and Persi itself are not local
// third-party desktop applications. Explicit markers (".app", "desktop app",
// "installed", "Required program:") still take precedence.
const webServices = new Set([
  "bing",
  "gitlab",
  "bitbucket",
  "cloudflare",
  "vercel",
  "netlify",
  "gmail",
  "postiz",
  "blotato",
  "youtube",
  "instagram",
  "tiktok",
  "threads",
  "twitter",
  "reddit",
  "linkedin",
  "facebook",
  "stripe",
  "clerk",
  "hetzner",
  "yandex",
  "higgsfield",
  "jira",
  "confluence",
  "airtable",
  "supabase",
  "firebase",
  "sentry",
  "datadog",
  "persi",
]);
// Single-word desktop applications that should never be treated as a person's
// name in human-context heuristics (e.g. "Requires Photoshop at the Mac").
const knownDesktopApps = new Set([
  "photoshop",
  "illustrator",
  "indesign",
  "premiere",
  "lightroom",
  "acrobat",
  "figma",
  "sketch",
  "docker",
  "chrome",
  "firefox",
  "safari",
  "slack",
  "discord",
  "zoom",
  "spotify",
  "notion",
  "linear",
  "obsidian",
  "raycast",
  "alfred",
  "finder",
  "terminal",
  "iterm",
  "warp",
  "cursor",
  "zed",
  "vscode",
  "sublime",
  "neovim",
  "vim",
  "emacs",
  "gimp",
  "krita",
  "inkscape",
  "audacity",
  "obs",
  "vlc",
  "handbrake",
  "steam",
  "unity",
  "unreal",
  "godot",
  "maya",
  "houdini",
  "zbrush",
  "cubase",
  "ableton",
  "reaper",
  "logic",
  "keynote",
  "pages",
  "numbers",
  "excel",
  "word",
  "outlook",
  "teams",
  "telegram",
  "whatsapp",
  "signal",
  "authy",
  "bitwarden",
  "postman",
  "insomnia",
  "orbstack",
  "colima",
  "parallels",
  "vmware",
  "virtualbox",
  "wireshark",
  "charles",
  "proxyman",
  "transmit",
  "cyberduck",
  "fork",
  "sourcetree",
  "tower",
  "kaleidoscope",
]);
const generic =
  /^(?:a|an|any|all|and|available|build|check|checks|current|data|default|dependencies|existing|file|files|fixtures|helpers|it|its|local|logs|me|my|new|one|or|our|output|packages|project|report|scripts|shell|source|style|suite|task|test|tests|that|the|their|these|this|tools|unit|us|what|whatever|your|care|caution|discretion|reasoning|lint|typecheck|feedback|evidence|examples|bullets|tables|screenshots|names|numbers|defaults|permissions|only|best|changes|now|locally|again|commands?|quickly|manually|automatically|benchmarks?|migration|verification|context|code|codebase|plan|issues?|branch|repository|notes|formatting|history|summaries|comments|instructions|directly|safely|step|phase|stage|part|section|chapter|round|pass|option|choice|track|tier|level|mode|method|approach|case|rule|policy|status|state|result|receipt|proof|claim|audit|probe|scan|watch|monitor|metric|draft|copy|backup|snapshot|diff|patch|commit|tag|release|thread|message|reply|post|caption|title|link|endpoint|route|query|request|response|header|cookie|session|token|secret|grant|scope|role|account|profile|channel|feed|routine|prompt|brief|spec|schema|format|template|layout|cache|memory|storage|network|headless|unattended|quietly|silently|alone|separately|independently|once|twice|saw|finished|failed|passed|started|stopped|skipped|ran|worked)$/iu;
const namedProduct = (token: string) =>
  /^[A-Z][a-z]/u.test(token) || /[a-z][A-Z]/u.test(token) || /^[A-Z]{3,}$/u.test(token);
// Multi-letter lowercase-start camelCase code/API parameter names such as
// transferId, clientRequestId, useState, runPolicy. Leaves product names like
// iMovie and openSCAD untouched.
const camelIdentifier =
  /^[a-z]{2,}[a-zA-Z0-9]*(?:Ids?|Keys?|Paths?|Urls?|Uri|Dir|File|Name|Mode|State|Status|Flags?|Config|Options?|Params?|Args?|Token|Ref|Tag|Hash|Digest|Count|Limit|Offset|Timeout|Interval|Date|Time|Type|Kind|Role|Scope|Track|Effort|Policy|Prompt|Text|Body|Headers?|Payload|Event|Action|Target|Source|Result|Error|Message|Thread|Task|Run|Job|Step|Check|Rule|Size|Width|Height|Values?|Data|Info|Meta|Spec|Schema|List|Map|Set|Array|Object|Json|Html|String|Number|Bool|Boolean|Handler|Callback|Hook|Effect|Service|Store|Client|Helper|Context|Provider|Request|Response|Version|Revision|Branch|Commit|Repo|Workspace|Project|Machine|Session|Account|Profile|Channel|Window|Tab|Node|Item|Entry|Record|Row|Field|Column|Index|Order|Sort|Filter|Query|Cursor|Page|Batch|Chunk|Stream|Buffer|Queue|Cache|Lock|Lease|Grant|Permit|Receipt|Proof|Claim|Signal|Metric|Report|Summary|Detail|Output|Input)$/u;
const normalize = (token: string) => token.toLowerCase().replace(/\.app$/u, "");

// Preceding determiner + modifiers that mark "run" or "use" as a noun phrase
// rather than an imperative verb (e.g. "the run saw", "its run status",
// "a later successful scheduled run alone", "in normal use"). Bare ordinals
// ("First run X") and agent subjects ("Have the agent run X") are excluded.
const nounRunBefore =
  /(?:^|\s)(?:the|a|an|this|that|these|those|its|my|our|your|their|same|another|such)\s+(?:(?:scheduled|manual|normal|quiet|idle|daily|hourly|weekly|monthly|first|second|third|final|next|last|latest|previous|prior|failed|successful|recent|current|earlier|later|live|active|short|long|dry|full|single|test|routine|ci|audit|check|monitor)\s+){0,3}$/iu;
const pronounBeforeRun =
  /\b(?:do|after|for|done|from|with|to|about|like|into|onto|over|under|by)\s+(?:this|that)\s+$/iu;
const nounUseBefore =
  /(?:^|\s)(?:the|a|an|this|that|its|my|our|your|their|normal|screen|daily|continuous|heavy|light|actual|real|cpu|memory|disk|token|tool|computer|in|for|of|during|under|with)\s+$/iu;
// Advisory recommendations directing a human role (not an agent) to open or use something.
const advisoryHuman =
  /\b(?:recommend|suggest|advise|ask|tell|prompt|remind|instruct)(?:s|ed|ing)?\s+(?:that\s+)?(?:the\s+)?(?:owner|user|person|human|reviewer|admin)\s+(?:to\s+)?$/iu;

const codeOrWebQualifier =
  /^\s+(?:class|function|method|interface|type|variable|component|module|(?:(?:webmaster|search|developer|cloud|rest|graphql|http)\s+)?(?:api|sdk|webmaster tools|search console|webhook|endpoint|website|web site))\b/iu;
const serviceUiQualifier =
  /^\s+(?:(?:webmaster|search|developer|cloud|admin|billing)\s+)?(?:dashboard|console|portal|site|page|pages|analytics|settings|preferences|account|profile|channel|service|platform|scheduler|integration|integrations)\b/iu;
const googleWebProduct =
  /^\s+(?:search console|analytics|cloud console|webmaster tools|docs|sheets|slides|forms|calendar|ads|workspace|maps|fonts|translate|trends|colab|scholar|news)\b/iu;
const personNameShape = /^[A-Z][a-z]{1,15}$/u;
const personContext =
  /^(\s+and\s+([A-Z][a-z]{1,15}))?\s+(?:to\s+(?:approve|confirm|decide|unlock|sign in|log in|sign off|authenticate|authorize|reply|respond|answer|consent|acknowledge|pay|buy|book)\b|for\s+(?:approval|confirmation|sign-off|a decision|permission|unlock|2fa|two-factor|passcode|face id|touch id)\b|at\s+(?:the\s+|his\s+|her\s+|their\s+)?(?:mac|desk|keyboard|office|home)\b|(?:in person|on the (?:call|phone)|awake)\b)/iu;
const tailNewClause =
  /^(?:'s\b|\s+(?:will|would|can|could|should|must|may|might|shall|is|are|was|were|has|have|had|does|did|said|asked|noted|wrote|replied|reported|told|needs?|requires?|checks?|reviews?|confirms?|approves?|runs?|opens?|uses?)\b)/iu;

function hasCliVersion(action: string, token: string, name: string, rest: string): boolean {
  if (cliFileOrIpArg.test(rest)) return false;
  if (/^(?:run|execute)$/iu.test(action) && token === name && cliNumericPathArg.test(rest))
    return false;
  if (versionedCli.has(name) && releaseSuffix.test(rest)) return true;
  if (standardCli.has(name) && explicitVersionSuffix.test(rest)) return true;
  return false;
}

// Code inspection, project commands, web services/APIs, and requests involving
// a person are common in routine and worker briefs. Explicit software markers
// always win. Returns the length of any consumed trailing qualifier in `rest`
// (so list scanning can continue with subsequent operands), or null if the
// target is not ordinary.
function ordinaryTargetSpan(action: string, token: string, rest: string): number | null {
  const name = normalize(token);
  if (/^inspect$/iu.test(action)) return 0;
  const isPersonLike = personNameShape.test(token) && !knownDesktopApps.has(name);
  if (/^(?:needs?|requires?)$/iu.test(action) && isPersonLike) {
    if (/^'s\b/iu.test(rest)) return 0;
    const person = personContext.exec(rest);
    if (person) {
      if (person[2]) {
        const second = normalize(person[2]);
        if (programId(second) || osName(second) || knownDesktopApps.has(second)) return 0;
      }
      return person[1]?.length ?? 0;
    }
  }
  if (name === "google") {
    const gwp = googleWebProduct.exec(rest);
    if (gwp) return gwp[0].length;
    return null;
  }
  const codeOrWeb = codeOrWebQualifier.exec(rest);
  if (codeOrWeb) return codeOrWeb[0].length;
  if (webServices.has(name)) {
    const ui = serviceUiQualifier.exec(rest);
    return ui ? ui[0].length : 0;
  }
  if (
    /^(?:use|using|invoke)$/iu.test(action) &&
    (/^\s*\(/u.test(rest) ||
      camelIdentifier.test(token) ||
      (/^[a-z]\w*[A-Z]\w*$/u.test(token) && /^\s+(?:in|from|with|as|instead of)\b/iu.test(rest)))
  )
    return 0;
  // A gerund introducing a named method, e.g. "using Test Driven Development".
  if (/^using$/iu.test(action) && /^\s+[A-Z]\w+\s+[A-Z]\w+/u.test(rest)) return 0;
  return null;
}

/**
 * Resolve dependencies before any placement. Recognition is intentionally
 * broader than the probe allowlist. A product name never becomes a command.
 * Declared `needs` combine with inferred requirements by union so an explicit
 * declaration never silently drops a clearly stated extra requirement.
 */
export function resolveNeeds(
  declared: MachineNeeds | undefined,
  title: string | undefined,
  message: string | undefined,
): Resolution {
  const needs = new Set(declared);
  let unknown: string | undefined;
  let uncertain: string | undefined;
  let separateVersion = false;
  const record = (token: string) => {
    const name = normalize(token);
    const id = programId(name) ?? osName(name);
    if (id) needs.add(id);
    else unknown ??= name.slice(0, 80);
  };

  const text = [title, message]
    .join("\n")
    .replace(/[^\S\n]+/gu, " ")
    // Keep the first step number out of the preceding OS or application name.
    .replace(/:\s+1\.(?=\s+[a-z])/giu, ":\n")
    .replace(/[‘’]/gu, "'")
    .replace(/[\x60*]/gu, "");
  // Handle an explicit list before splitting clauses at commas.
  for (const line of text.split(/[\n;!?]|\.(?=\s|$)/u)) {
    const declaration =
      /\brequired (?:programs?|apps?|applications?|executables?|tools?)\s*:\s*(.*)$/iu.exec(line);
    if (declaration && !negated.test(line.slice(0, declaration.index))) {
      const list = declaration[1]!;
      if (!list.trim()) uncertain ??= appReason;
      if (/\b(?:or|either)\b/iu.test(list)) uncertain ??= appReason;
      if (/\bversion\b|(?:[>=<@]|\s)v?\d+\b/iu.test(list)) uncertain ??= versionReason;
      for (const item of list.split(/,|\band\b/iu)) {
        const token = /^[\s"']*([a-z0-9_.+-]+)\b/iu.exec(item)?.[1];
        if (token) record(token);
        else uncertain ??= appReason;
      }
      continue;
    }
    for (const part of line.split(
      /(?:,|\band\b)(?=\s+(?:then\s+)?(?:but|use|using|do|run|open|launch|inspect|execute|requires?|needs?|not|never|check|test|render|edit|build|encode|convert|export|debug|record|process|create|start|invoke|boot)\b)|\b(?:but|instead)\b/iu,
    )) {
      // Documentation or a negative after an action does not undo it. A
      // reference before an action ("document how to open ...") is not use.
      const clause = part.split(negated, 1)[0]!.split(reference, 1)[0]!;
      if (!clause.trim()) continue;
      if (
        /\b(?:(?:minimum|exact|required)\s+version|version\s*(?:must be|>=?|<=?|:)\s*v?\d)/iu.test(
          clause,
        )
      )
        separateVersion = true;
      if (
        versionRequested(clause) ||
        /\b(?:use|run|requires?|needs?|launch) (?:the )?(?:(?:latest|newest|specific|exact|minimum) version of |version v?\d[\w.+-]* of )/iu.test(
          clause,
        )
      )
        uncertain ??= versionReason;
      if (
        /\b(?:requires?|needs?|use|run|launch|open)\s+(?:(?:a|an|the|some|locally|installed|required|local|appropriate|unspecified)\s+)*(?:app|application|program|executable)\s*$/iu.test(
          clause,
        )
      )
        uncertain ??= appReason;

      const os =
        /\b(?:must run on (?:a )?|OS:\s*|requires? (?:a )?|(?:only )?runs? on |(?:use|using|on) )([a-z][\w-]*)\b/giu;
      for (const match of clause.matchAll(os)) {
        const token = match[1]!;
        const name = osName(token.toLowerCase());
        if (name) {
          needs.add(name);
          if (/^\s+or\s+/iu.test(clause.slice(match.index + match[0].length)))
            uncertain ??= "Cannot verify alternative operating systems. Specify one OS in needs.";
        } else if (/^(?:must run on|os:)/iu.test(match[0]))
          uncertain ??= "Cannot verify the required operating system " + token.slice(0, 80) + ".";
      }
      for (const match of clause.matchAll(/\b(mac|macos|linux|windows)-only\b/giu))
        needs.add(osName(match[1]!.toLowerCase())!);
      if (/\b(?:run|test|launch|boot|use|requires?)\b.{0,60}\bios simulator\b/iu.test(clause))
        needs.add("ios_simulator");
      if (/\bxcode build\b/iu.test(clause)) needs.add("xcode");

      for (const match of clause.matchAll(/\b(skydive|ffmpeg|blender|xcode(?:build)?)\b/giu)) {
        const before = clause.slice(Math.max(0, match.index - 96), match.index);
        const after = clause.slice(
          match.index + match[0].length,
          match.index + match[0].length + 64,
        );
        const action =
          /\b(?:use|using|run|launch|open|inspect|execute|requires?|needs?|via|installed|inside|(?:check|test|edit|open|render|build|encode|convert|export|run|launch|debug|record|process|create)\b.{0,64}\b(?:with|in))\s+(?:the\s+)?(?:(?:installed|local)\s+)?(?:copy of\s+)?$/iu;
        const artifact =
          /^(?:\.app\b|(?:'s)?\s+(?:internals|binary|executable|debugger)\b|\s+(?:is )?(?:required|needed|installed)\b)/iu;
        if (action.test(before) || artifact.test(after)) record(match[0]);
      }

      // A direct action plus a product-like name, named app or executable
      // invocation is stronger evidence than a bare mention in a brief.
      const direct =
        /\b(open [\w -]{1,45}? in|(?:render|build|encode|convert|export) with|use|using|run|launch|open|execute|inspect|requires?|needs?|start|invoke)\s+(?:the\s+)?((?:installed copy of |(?:installed |local )?(?:program|app|application|executable) |(?:installed|local) )?)["']?([a-z][\w.+-]*\b)/giu;
      for (const match of clause.matchAll(direct)) {
        const action = match[1]!;
        const beforeAction = clause.slice(Math.max(0, match.index - 96), match.index);
        if (advisoryHuman.test(beforeAction)) continue;

        const token = match[3]!;
        const name = normalize(token).replace(/^(macos|mac|linux|windows)-only$/u, "$1");
        if (/^open$/iu.test(action) && name === "source") continue;
        const rest = clause.slice(
          match.index + match[0].length,
          match.index + match[0].length + 128,
        );
        const named = /copy of |(?:program|app|application|executable) /iu.test(match[2]!);
        const installedPrefix = /\binstalled\b/iu.test(match[2]!);
        const explicitApp =
          /\.app$/iu.test(token) ||
          /^\s+(?:(?:desktop|local)\s+)?(?:app|application|executable|binary)\b/iu.test(rest);
        const cliFlag = /^\s+--?[\w-]+\b/iu.test(rest);
        const executable = explicitApp || cliFlag;
        const known = programId(name) ?? osName(name);
        const hasVersion = known ? knownReleaseSuffix.test(rest) : releaseSuffix.test(rest);

        if (
          /^run$/iu.test(action) &&
          nounRunBefore.test(beforeAction) &&
          !known &&
          !named &&
          !installedPrefix &&
          !explicitApp &&
          (!pronounBeforeRun.test(beforeAction) || (!cliFlag && !namedProduct(token)))
        )
          continue;
        if (
          /^use$/iu.test(action) &&
          nounUseBefore.test(beforeAction) &&
          !known &&
          !named &&
          !installedPrefix &&
          !explicitApp &&
          !cliFlag &&
          !namedProduct(token)
        )
          continue;

        let tailOffset = 0;
        let checkVersion = false;
        let tailMode: "none" | "known-only" | "full" = "none";
        if (known) {
          needs.add(known);
          checkVersion = true;
          tailMode = "full";
        } else {
          const isIosSimulator = name === "ios" && /^\s+simulator\b/iu.test(rest);
          const isDocFile = /\.(?:md|txt|html?|tsx?|jsx?|json|py|csv|ya?ml|pdf)$/iu.test(name);
          const isScriptFile = /\.(?:py|sh|bash|zsh|mjs|cjs|js|ts|rb|pl)$/iu.test(name);
          const isStandardCli = standardCli.has(name);
          const isInspectOrdinary =
            /^inspect$/iu.test(action) && !named && !installedPrefix && !explicitApp;
          const ordinarySpan =
            !named && !installedPrefix && !explicitApp
              ? ordinaryTargetSpan(action, token, rest)
              : null;

          if (isIosSimulator || isInspectOrdinary) {
            // Handled by iOS Simulator rule or ordinary code/artifact inspection.
          } else if (
            !generic.test(name) &&
            ((hasVersion &&
              (named ||
                installedPrefix ||
                explicitApp ||
                (namedProduct(token) && !ordinary.has(name) && !isStandardCli))) ||
              hasCliVersion(action, token, name, rest))
          ) {
            checkVersion = true;
            if (named || installedPrefix || explicitApp || namedProduct(token)) record(token);
            tailMode = "full";
          } else if (!explicitApp && !named && !installedPrefix && isStandardCli) {
            // Standard OS/dev CLI command example; still inspect list tail for
            // real programs or version pins ("Use Git and Blender", "Use Node and Python 3.12").
            tailMode = "full";
          } else if (!explicitApp && !named && (isDocFile || ordinary.has(name))) {
            // Format, language, HTTP verb, acronym, or document file; only surface
            // known catalog programs in the tail ("Use HTML and Blender").
            tailMode = "known-only";
          } else if (!explicitApp && !named && !installedPrefix && isScriptFile) {
            // Script filename without software markers; still detect catalog programs in tail.
            tailMode = "known-only";
          } else if (!explicitApp && generic.test(name)) {
            // Generic English prose word; still detect catalog programs in tail.
            tailMode = "known-only";
          } else if (ordinarySpan !== null) {
            tailOffset = ordinarySpan;
            tailMode = namedProduct(token) ? "full" : "known-only";
          } else if (named || installedPrefix || executable || namedProduct(token)) {
            checkVersion = true;
            record(token);
            tailMode = "full";
          }
        }
        if (checkVersion && hasVersion) uncertain ??= versionReason;
        if (tailMode === "none") continue;

        // Keep all operands in a direct list, exempting one operand at a time.
        // "Or" is not representable by the conjunction in MachineNeeds, so do
        // not silently choose a side.
        let tail = rest.slice(tailOffset);
        while (tail) {
          const more = /^\s*(?:,\s*(?:and\s+)?|\s+(and|or)\s+)([a-z][\w.+-]*\b)/iu.exec(tail);
          if (!more) break;
          const next = more[2]!;
          const key = normalize(next);
          const afterNext = tail.slice(more[0].length);
          const nextExplicitApp =
            /\.app$/iu.test(next) ||
            /^\s+(?:(?:desktop|local)\s+)?(?:app|application|executable|binary)\b/iu.test(
              afterNext,
            );
          if (programId(key)) {
            if (more[1]?.toLowerCase() === "or")
              uncertain ??=
                "Cannot verify alternative programs. Specify the required program in needs.";
            else record(next);
            if (knownReleaseSuffix.test(afterNext)) uncertain ??= versionReason;
            tail = afterNext;
            continue;
          }
          if (tailMode === "known-only") {
            tail = afterNext;
            continue;
          }
          if (tailNewClause.test(afterNext)) break;
          if (!nextExplicitApp && hasCliVersion(action, next, key, afterNext)) {
            uncertain ??= versionReason;
            if (namedProduct(next)) record(next);
            tail = afterNext;
            continue;
          }
          if (!nextExplicitApp && (ordinary.has(key) || standardCli.has(key))) {
            tail = afterNext;
            continue;
          }
          const nextOrdinarySpan = !nextExplicitApp
            ? ordinaryTargetSpan(action, next, afterNext)
            : null;
          if (nextOrdinarySpan !== null) {
            tail = afterNext.slice(nextOrdinarySpan);
            continue;
          }
          if (!nextExplicitApp && !namedProduct(next)) break;
          if (more[1]?.toLowerCase() === "or")
            uncertain ??=
              "Cannot verify alternative programs. Specify the required program in needs.";
          else record(next);
          if (releaseSuffix.test(afterNext)) uncertain ??= versionReason;
          tail = afterNext;
        }
      }
    }
  }
  if (needs.size && separateVersion) uncertain ??= versionReason;
  return { needs: [...needs], unknown, ...(uncertain ? { uncertain } : {}) };
}
