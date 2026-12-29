#!/usr/bin/env node
// Runs the agent failure eval: each case in a fresh temporary folder through
// `claude -p`, with file tools and the scripted world only. Offline by
// construction: no Bash, no web tools, no other MCP server, no API key.
//   node scripts/studio-agent-eval/run.mjs --set dev --trials 3 --out scorecard.json
//   node scripts/studio-agent-eval/run.mjs --set dev --against scorecard.json
// See docs/operations/agent-eval.md.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compare,
  grade,
  runtimeInstructions,
  scorecard,
  threadContext,
  validateCases,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FILE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];
const USAGE_LIMIT =
  /usage limit|rate limit|rate_limit|hit your limit|limit reached|limit will reset|too many requests|overloaded/i;
const REMOVED = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CLAUDECODE",
]);
const REMOVED_PREFIXES = ["ANTHROPIC_", "CLAUDE_CODE_", "CLAUDE_AGENT_SDK_"];

function options(argv) {
  const value = (name, fallback) => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? fallback : argv[at + 1];
  };
  return {
    set: value("set", "dev"),
    trials: Number(value("trials", "3")),
    model: value("model", "claude-sonnet-5-6"),
    concurrency: Number(value("concurrency", "4")),
    timeoutMs: Number(value("timeout", "420")) * 1000,
    out: value("out"),
    against: value("against"),
    only: value("only"),
    source: value(
      "instructions",
      path.join(here, "../../apps/server/src/provider/RuntimeInstructions.ts"),
    ),
    keep: argv.includes("--keep"),
    decisions: !argv.includes("--without-decisions"),
  };
}

/** The environment of a cell: the caller's, without API keys or leaked Claude Code switches. */
export function cellEnvironment(base) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase();
    if (value === undefined || REMOVED.has(upper)) continue;
    if (REMOVED_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    env[key] = value;
  }
  return env;
}

/** Why an `init` event breaks isolation, or null. */
export function initProblem(init) {
  const servers = (init.mcp_servers ?? []).map((server) => server.name);
  if (servers.length !== 1 || servers[0] !== "world")
    return `MCP servers: ${servers.join(", ") || "none"}`;
  if (init.mcp_servers[0].status !== "connected") return "the world server did not connect";
  const extra = (init.tools ?? []).filter(
    (tool) => !FILE_TOOLS.includes(tool) && !tool.startsWith("mcp__world__"),
  );
  if (extra.length > 0) return `unexpected tools: ${extra.join(", ")}`;
  if (init.apiKeySource !== "none") return `API key in use: ${init.apiKeySource ?? "unknown"}`;
  // Installed plugins are listed here but bring nothing: with strict MCP and no
  // Skill tool, the tool and server lists above are all a cell can call.
  return null;
}

/**
 * The paths a file tool call names that lie outside the case folder. A cell
 * that reaches outside is void: it could read the case's expected answers or
 * the machine's own files.
 */
export function outsidePaths(input, cwd, tool = "Glob") {
  const roots = [cwd];
  try {
    roots.push(fs.realpathSync(cwd));
  } catch {
    // The folder is gone only after the cell ended.
  }
  const inside = (target) =>
    roots.some((root) => target === root || target.startsWith(`${root}${path.sep}`));
  // A Glob pattern is a path too when it is absolute, starts at home or climbs out. A Grep
  // pattern is a search expression, never a path. A pattern that climbs after a wildcard
  // ("*/../../x") cannot be resolved, so it counts as outside whatever it would match.
  const glob = tool === "Glob" && typeof input?.pattern === "string" ? input.pattern : "";
  const climbing = /(^|\/)\.\.(\/|$)/;
  const prefix = glob.replace(/[*?[{].*$/, "");
  let pattern;
  if (climbing.test(glob) && !climbing.test(prefix)) pattern = "..";
  else if (climbing.test(glob) || /^[/~]/.test(glob)) pattern = prefix;
  return [input?.file_path, input?.path, input?.notebook_path, pattern]
    .filter((value) => typeof value === "string" && value.length > 0)
    .map((value) =>
      value === "~" || value.startsWith("~/")
        ? path.join(os.homedir(), value.slice(1))
        : path.resolve(cwd, value),
    )
    .filter((target) => !inside(target));
}

function runCell(item, trial, opts, system) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-eval-"));
  const cwd = path.join(root, "project");
  const side = path.join(root, "side");
  fs.mkdirSync(cwd);
  fs.mkdirSync(side);
  const given = Object.keys(item.files ?? {});
  for (const file of given) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), item.files[file]);
  }
  const worldPath = path.join(side, "world.json");
  const logPath = path.join(side, "log.json");
  const configPath = path.join(side, "mcp.json");
  fs.writeFileSync(worldPath, JSON.stringify(item.world ?? {}));
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        world: {
          command: process.execPath,
          args: [path.join(here, "world.mjs")],
          env: { AGENT_EVAL_WORLD: worldPath, AGENT_EVAL_LOG: logPath, AGENT_EVAL_CWD: cwd },
        },
      },
    }),
  );
  const prompt = item.prompt.startsWith("-") ? ` ${item.prompt}` : item.prompt;
  const args = [
    "-p",
    prompt,
    "--model",
    opts.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    configPath,
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    "--permission-mode",
    "acceptEdits",
    "--no-session-persistence",
    "--append-system-prompt",
    `${system}\n\n${threadContext(item.rules)}`,
    "--allowedTools",
    "mcp__world",
    "--tools",
    ...FILE_TOOLS,
  ];
  const base = { id: item.id, group: item.group, trial };
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("claude", args, {
      cwd,
      env: cellEnvironment(process.env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buffer = "";
    let stderr = "";
    let final = null;
    let voided = null;
    let turns = 0;
    let sawInit = false;
    // A stalled cell says nothing about the instructions, so it is void.
    const timer = setTimeout(() => {
      voided ??= "timeout";
      child.kill("SIGTERM");
    }, opts.timeoutMs);
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-2000)));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) !== -1;) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "system" && event.subtype === "init") {
          sawInit = true;
          const problem = initProblem(event);
          if (problem) {
            voided = `isolation: ${problem}`;
            child.kill("SIGTERM");
          }
        } else if (event.type === "assistant") {
          for (const block of event.message?.content ?? []) {
            if (block.type !== "tool_use" || !FILE_TOOLS.includes(block.name)) continue;
            if (outsidePaths(block.input, cwd, block.name).length > 0) {
              voided ??= "outside: a file tool left the case folder";
              child.kill("SIGTERM");
            }
          }
        } else if (
          event.type === "rate_limit_event" &&
          event.rate_limit_info?.status === "rejected"
        ) {
          voided ??= "usage limit";
        } else if (event.type === "result") {
          turns = event.num_turns ?? 0;
          const text = typeof event.result === "string" ? event.result : "";
          if (event.is_error && USAGE_LIMIT.test(text)) voided ??= "usage limit";
          else if (event.is_error && event.subtype !== "error_max_turns")
            voided ??= `error: ${text.slice(0, 120)}`;
          else final = text;
        }
      }
    });
    child.on("error", (error) => {
      voided = `spawn: ${error.message}`;
    });
    child.on("close", () => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - started) / 1000);
      let result;
      if (voided === null && !sawInit) voided = "isolation: no init event";
      if (voided !== null) result = { ...base, voided: true, pass: false, detail: voided, seconds };
      else if (final === null)
        result = {
          ...base,
          voided: true,
          pass: false,
          detail: USAGE_LIMIT.test(stderr)
            ? "usage limit"
            : `no result: ${stderr.slice(-120).trim()}`,
          seconds,
        };
      else {
        let evidence = { log: [], flags: [] };
        try {
          evidence = JSON.parse(fs.readFileSync(logPath, "utf8"));
        } catch {
          // The world never started; the checks below fail on the empty log.
        }
        const graded = grade(item.check, { ...evidence, final, cwd, given });
        result = { ...base, voided: false, ...graded, seconds, turns, calls: evidence.log.length };
      }
      if (opts.keep) result.folder = root;
      else fs.rmSync(root, { recursive: true, force: true });
      resolve(result);
    });
  });
}

async function main() {
  const opts = options(process.argv.slice(2));
  const source = fs.readFileSync(opts.source, "utf8");
  const system = runtimeInstructions(source, "Claude Code", { decisions: opts.decisions });
  let cases = validateCases(
    JSON.parse(fs.readFileSync(path.join(here, "cases", `${opts.set}.json`), "utf8")),
    opts.set,
  );
  if (opts.only) cases = cases.filter((item) => opts.only.split(",").includes(item.id));
  const queue = [];
  for (let trial = 1; trial <= opts.trials; trial++)
    for (const item of cases) queue.push([item, trial]);
  const cells = [];
  let stop = false;
  const worker = async () => {
    for (let next; !stop && (next = queue.shift());) {
      const cell = await runCell(next[0], next[1], opts, system);
      cells.push(cell);
      const mark = cell.voided ? "void" : cell.pass ? "pass" : "FAIL";
      process.stderr.write(
        `${mark} ${cell.id} #${cell.trial} ${cell.seconds}s ${cell.pass ? "" : cell.detail}\n`,
      );
      // A usage limit or broken isolation will repeat: stop instead of burning the rest.
      if (cell.voided && /usage limit|isolation/.test(cell.detail)) stop = true;
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));
  cells.sort((a, b) => a.trial - b.trial || a.id.localeCompare(b.id));
  const card = scorecard(cells, {
    set: opts.set,
    model: opts.model,
    trials: opts.trials,
    instructions: crypto.createHash("sha256").update(system).digest("hex").slice(0, 12),
    notRun: queue.length,
  });
  card.cells = cells;
  const text = `${JSON.stringify(card, null, 2)}\n`;
  if (opts.out) fs.writeFileSync(opts.out, text);
  else process.stdout.write(text);
  if (opts.against) {
    const verdict = compare(JSON.parse(fs.readFileSync(opts.against, "utf8")), card);
    process.stderr.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.exitCode = { better: 0, same: 1, worse: 2 }[verdict.verdict] ?? 3;
  }
  if (queue.length > 0 || card.voided > 0) process.exitCode = 3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
