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
// Require a whole number, not the start of a word (Blender 3D) or a count.
const releaseSuffix =
  /^\s*[@:(]?\s*(?:(?:minimum|exact|at least|at most)\s+)?(?:version\s*)?(?:[<>=~^]+\s*)?v?\d+\b(?!\s*(?:times?|runs?|copies|files?|frames?|clips?|videos?|seconds?|minutes?)\b)/iu;
const namedRelease = /\b(?:macOS|Mac OS X)\s+(?:Sonoma|Sequoia|Ventura|Tahoe|Monterey|Big Sur)\b/iu;
const releaseFirst =
  /\b(?:(?:latest|newest|current|specific|exact|minimum)\s+(?:version of )?|version\s+v?\d[\w.+-]*\s+of\s+)(?:ffmpeg|blender|skydive|xcode|macos|windows|linux|ios simulator)\b/iu;
function versionRequested(clause: string) {
  if (namedRelease.test(clause) || releaseFirst.test(clause)) return true;
  for (const match of clause.matchAll(
    /\b(?:skydive|ffmpeg|blender|xcode(?:build)?|ios simulator|macos|windows|linux)\b/giu,
  )) {
    if (releaseSuffix.test(clause.slice(match.index + match[0].length))) return true;
  }
  return false;
}
const versionReason =
  "Cannot verify the required program or OS version. Machine checks establish availability only.";
const appReason = "Cannot identify the required program. Specify the program and OS in needs.";
// A format, programming language or generic instruction is not a request to
// operate a local application. Explicit program declarations take precedence.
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
  "uuid",
  "ux",
]);
const generic =
  /^(?:a|an|any|all|and|available|build|check|checks|current|data|default|dependencies|existing|file|files|fixtures|helpers|it|its|local|logs|me|my|new|one|or|our|output|packages|project|report|scripts|shell|source|style|suite|task|test|tests|that|the|their|these|this|tools|unit|us|what|whatever|your|care|caution|discretion|reasoning|lint|typecheck|feedback|evidence|examples|bullets|tables|screenshots|names|numbers|defaults|permissions|only|best|changes|now|locally|again|commands?|quickly|manually|automatically|benchmarks?|migration|verification|context|code|codebase|plan|issues?|branch|repository|notes|formatting|history|summaries|comments|instructions|directly|safely)$/iu;
const namedProduct = (token: string) =>
  /^[A-Z][a-z]/u.test(token) || /[a-z][A-Z]/u.test(token) || /^[A-Z]{3,}$/u.test(token);
const normalize = (token: string) => token.toLowerCase().replace(/\.app$/u, "");

// Code inspection, project commands and requests for a person's response
// are common in worker briefs. Explicit software markers always win.
function ordinaryTarget(action: string, token: string, rest: string) {
  if (/^inspect$/iu.test(action)) return true;
  if (
    /^needs?$/iu.test(action) &&
    /^\s+to (?:approve|confirm|decide|reply|review|sign off)\b/iu.test(rest)
  )
    return true;
  if (
    /^(?:use|using|invoke)$/iu.test(action) &&
    (/^\s*\(/u.test(rest) ||
      (/^[a-z]\w*[A-Z]\w*$/u.test(token) && /^\s+(?:in|from|with|as|instead of)\b/iu.test(rest)) ||
      /^\s+(?:class|function|method|interface|type|variable|component|module)\b/iu.test(rest))
  )
    return true;
  if (/^open$/iu.test(action) && /^persi$/iu.test(token) && /^\s+settings\b/iu.test(rest))
    return true;
  if (
    /^(?:use|using|run)$/iu.test(action) &&
    !releaseSuffix.test(rest) &&
    /^(?:make|vitest|specweave)$/iu.test(token)
  )
    return true;
  return false;
}

/**
 * Resolve dependencies before any placement. Recognition is intentionally
 * broader than the probe allowlist. A product name never becomes a command.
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
        const token = match[3]!;
        const name = normalize(token).replace(/^(macos|mac|linux|windows)-only$/u, "$1");
        const rest = clause.slice(
          match.index + match[0].length,
          match.index + match[0].length + 128,
        );
        const named = /copy of |(?:program|app|application|executable) /iu.test(match[2]!);
        const executable =
          /\.app$/iu.test(token) ||
          /^\s+(?:(?:desktop|local)\s+)?(?:app|application|executable|binary|--?[\w-]+)\b/iu.test(
            rest,
          );
        const known = programId(name) ?? osName(name);
        if (known) needs.add(known);
        else {
          if (name === "ios" && /^\s+simulator\b/iu.test(rest)) continue;
          if (
            !executable &&
            !named &&
            (/\.(?:md|txt|html?|tsx?|jsx?|json|py|csv|ya?ml|pdf)$/iu.test(name) ||
              ordinary.has(name))
          )
            continue;
          if (!executable && generic.test(name)) continue;
          if (!named && !executable && !match[2] && ordinaryTarget(match[1]!, token, rest))
            continue;
          const standalone =
            /^(?:use|run|invoke|execute|launch)$/iu.test(match[1]!) &&
            rest.trim() === "" &&
            token.length > 2;
          if (!named && !executable && !standalone && !namedProduct(token)) continue;
          // A gerund introducing a named method, e.g. "using Test Driven Development".
          if (
            /^using$/iu.test(match[1]!) &&
            !named &&
            !executable &&
            /^\s+[A-Z]\w+\s+[A-Z]\w+/u.test(rest)
          )
            continue;
          record(token);
        }
        if (releaseSuffix.test(rest)) uncertain ??= versionReason;
        // Keep all operands in a direct list. "Or" is not representable by
        // the conjunction in MachineNeeds, so do not silently choose a side.
        let tail = rest;
        while (tail) {
          const more = /^\s*(?:,\s*(?:and\s+)?|\s+(and|or)\s+)([a-z][\w.+-]*\b)/iu.exec(tail);
          if (!more) break;
          const next = more[2]!;
          const key = normalize(next);
          if (!programId(key) && (!namedProduct(next) || ordinary.has(key))) break;
          if (more[1]?.toLowerCase() === "or")
            uncertain ??=
              "Cannot verify alternative programs. Specify the required program in needs.";
          else record(next);
          tail = tail.slice(more[0].length);
        }
      }
    }
  }
  if (needs.size && separateVersion) uncertain ??= versionReason;
  return { needs: [...needs], unknown, ...(uncertain ? { uncertain } : {}) };
}
