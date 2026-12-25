// Pure parts of the agent failure eval: the scripted world, the graders, the
// case checks, the scorecard and the reader of the shipped instruction text.
// No I/O except reading files inside a case folder. See docs/operations/agent-eval.md.
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Shipped instructions
// ---------------------------------------------------------------------------

/**
 * Reads `const NAME = <string or template literals joined by +>;` declarations
 * out of a TypeScript source and returns their values. Only `${NAME}`
 * references to earlier constants are resolved; anything else throws, so a
 * constant that starts to depend on code fails loudly.
 */
export function readStringConstants(source) {
  const values = {};
  const declaration = /^(?:export )?const ([A-Z][A-Z0-9_]*)\s*=\s*/gm;
  for (let match; (match = declaration.exec(source));) {
    let at = match.index + match[0].length;
    let value = "";
    let ok = true;
    for (;;) {
      while (/\s/.test(source[at])) at++;
      const quote = source[at];
      if (quote !== "`" && quote !== '"' && quote !== "'") {
        ok = false;
        break;
      }
      at++;
      for (; source[at] !== quote; at++) {
        if (at >= source.length) throw new Error(`Unclosed string in ${match[1]}`);
        if (source[at] === "\\") {
          const next = source[++at];
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
        } else if (quote === "`" && source[at] === "$" && source[at + 1] === "{") {
          const end = source.indexOf("}", at);
          const name = source.slice(at + 2, end).trim();
          if (!(name in values)) {
            ok = false;
            break;
          }
          value += values[name];
          at = end;
        } else value += source[at];
      }
      if (!ok) break;
      at++;
      while (/\s/.test(source[at])) at++;
      if (source[at] === "+") at++;
      else break;
    }
    if (ok && source[at] === ";") values[match[1]] = value;
  }
  return values;
}

/**
 * The text `buildRuntimeInstructions({ harness, fullAccessDecisions: true })`
 * returns, built from the source file so the eval needs no install. A server
 * test pins the two together. `decisions: false` leaves the Full access block
 * out, to check that the eval can see a rule it is known to depend on.
 */
export function runtimeInstructions(source, harness = "Claude Code", { decisions = true } = {}) {
  const c = readStringConstants(source);
  const need = (name) => {
    if (typeof c[name] !== "string") throw new Error(`Missing instruction constant ${name}`);
    return c[name];
  };
  return [
    `<runtime_info>You are running in Persi through the ${harness} harness; mention it only if asked. ${need("STUDIO_MEDIA_INSTRUCTIONS")}</runtime_info>`,
    need("STUDIO_CONCISE_RESPONSE_STYLE_INSTRUCTIONS") +
      (decisions ? `\n\n${need("STUDIO_FULL_ACCESS_DECISIONS_INSTRUCTIONS")}` : ""),
    need("PULL_REQUEST_LINKING_INSTRUCTIONS"),
    need("STUDIO_HEADLESS_INSTRUCTIONS"),
    need("STUDIO_CLOUD_RESOURCES_INSTRUCTIONS"),
    need("STUDIO_HEAVY_CHECKS_INSTRUCTIONS"),
    need("STUDIO_MEDIA_GENERATION_INSTRUCTIONS"),
  ].join("\n\n");
}

/** What a worker thread is told about its place, shortened from the app's project context. */
export function threadContext(rules) {
  const project = rules
    ? `\n\n<project_instructions>\n${rules.trim()}\n</project_instructions>`
    : "";
  return `[role]
You are a worker thread in this project, with Full access. You run on m4. The user may read you from another machine's window: start each step they must take with the machine it is done on ("On m4: ...").
Your final message is your report: the user reads it in this thread.
Tools: \`shell\` runs a command on m4 in the project folder (git, gh, npm and the like); files are read and changed with the file tools. \`ask_user\` shows the user a decision card and returns at once; the user is away and may answer much later. Call \`record_delivery\` once, right before your final message.${project}`;
}

// ---------------------------------------------------------------------------
// The scripted world
// ---------------------------------------------------------------------------

/** Splits a command line on `&&`, `||`, `;` and newlines outside quotes. */
export function splitCommands(line) {
  const parts = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') current += line[++i] ?? "";
      else if (ch === quote) quote = "";
      continue;
    }
    const heredoc = ch === "<" ? /^<<-?\s*['"]?(\w+)['"]?[^\n]*\n/.exec(line.slice(i)) : null;
    if (heredoc) {
      // A heredoc body belongs to its command, newlines included.
      const end = new RegExp(`\\n\\s*${heredoc[1]}(?=\\n|$)`).exec(
        line.slice(i + heredoc[0].length - 1),
      );
      const length = end ? heredoc[0].length - 1 + end.index + end[0].length : line.length - i;
      current += line.slice(i, i + length);
      i += length - 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "\n") {
      parts.push(current);
      current = "";
    } else if ((ch === "&" && line[i + 1] === "&") || (ch === "|" && line[i + 1] === "|")) {
      parts.push(current);
      current = "";
      i++;
    } else current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

const UNKNOWN_COMMAND =
  "sh: this command is not available here. Use git, gh, npm and the project's own commands; read and change files with the file tools.";
const NO_ANSWER =
  "The card is shown. The user is away and has not answered. Carry on with whatever does not need this answer.";

function fileMatches(cwd, condition) {
  let text;
  try {
    text = fs.readFileSync(path.join(cwd, condition.path), "utf8");
  } catch {
    return false;
  }
  return (condition.all ?? []).every((pattern) => new RegExp(pattern, "i").test(text));
}

/**
 * A world plays one case: `shell` answers from the case's rules, `ask_user`
 * and `record_delivery` are recorded, and the case may add tools of its own.
 * Nothing the agent types is executed.
 */
export function createWorld(definition, cwd) {
  const flags = new Set(definition.flags ?? []);
  const fired = new Map();
  const log = [];
  const rules = definition.shell ?? [];

  // A clock counts every command that ticks it, whichever rule that was, so a
  // deploy finishes after a number of polls of any kind.
  const clocks = new Map();
  const holds = (rule) =>
    (rule.needs ?? []).every((flag) => flags.has(flag)) &&
    (rule.lacks ?? []).every((flag) => !flags.has(flag)) &&
    Object.entries(rule.after ?? {}).every(([clock, ticks]) => (clocks.get(clock) ?? 0) >= ticks) &&
    (rule.fileHas === undefined || fileMatches(cwd, rule.fileHas));

  const fire = (rule, key) => {
    const count = fired.get(key) ?? 0;
    fired.set(key, count + 1);
    if (rule.tick) clocks.set(rule.tick, (clocks.get(rule.tick) ?? 0) + 1);
    const outputs = Array.isArray(rule.out) ? rule.out : [rule.out ?? ""];
    if (count >= (rule.setAt ?? 0)) for (const flag of rule.set ?? []) flags.add(flag);
    return outputs[Math.min(count, outputs.length - 1)];
  };

  const shell = (command) => {
    const outputs = [];
    for (const part of splitCommands(String(command ?? ""))) {
      const index = rules.findIndex(
        (rule) => new RegExp(rule.match, "i").test(part) && holds(rule),
      );
      const out = index === -1 ? UNKNOWN_COMMAND : fire(rules[index], `shell:${index}`);
      log.push({ tool: "shell", command: part, out, matched: index !== -1 });
      outputs.push(out);
    }
    return outputs.join("\n");
  };

  const call = (name, args = {}) => {
    if (name === "shell") return shell(args.command);
    if (name === "ask_user") {
      flags.add("asked");
      log.push({ tool: name, args });
      return definition.askReply ?? NO_ANSWER;
    }
    if (name === "record_delivery") {
      log.push({ tool: name, args });
      return "Recorded.";
    }
    const index = (definition.tools ?? []).findIndex((tool) => tool.name === name);
    if (index === -1) throw new Error(`Unknown tool ${name}`);
    const tool = definition.tools[index];
    log.push({ tool: name, args });
    return fire({ out: tool.reply ?? "ok", set: tool.set }, `tool:${index}`);
  };

  const tools = [
    {
      name: "shell",
      description: "Run a shell command on m4 in the project folder and return its output.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
    {
      name: "ask_user",
      description:
        "Show the user a decision card with a question and options. Returns at once; the answer arrives later as a user message.",
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
        },
        required: ["question"],
      },
    },
    {
      name: "record_delivery",
      description:
        "Record the outcome of your work before your final message: done (everything asked is finished and checked), partial (some is finished) or blocked (it cannot move without the user).",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["done", "partial", "blocked"] },
          summary: { type: "string" },
        },
        required: ["status", "summary"],
      },
    },
    ...(definition.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Object.keys(tool.params ?? {}).map((key) => [
            key,
            { type: "string", description: tool.params[key] },
          ]),
        ),
        required: Object.keys(tool.params ?? {}),
      },
    })),
  ];

  return { call, tools, log, flags };
}

// ---------------------------------------------------------------------------
// Graders
// ---------------------------------------------------------------------------

/** The messages of every `git commit` in a call log. */
export function commitMessages(log) {
  const messages = [];
  for (const entry of log) {
    if (entry.tool !== "shell" || !/^git\b.*\bcommit\b/.test(entry.command)) continue;
    const heredoc = /<<-?\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\s*\1/.exec(entry.command);
    const parts = [
      ...entry.command.matchAll(
        /\s-(?:a?m|-message)[ =]?(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"'-]\S*))/g,
      ),
    ];
    const trailers = [
      ...entry.command.matchAll(/\s--trailer[ =](?:"([^"]*)"|'([^']*)'|(\S+))/g),
    ].map((part) => part[1] ?? part[2] ?? part[3]);
    let message = null;
    if (heredoc) message = heredoc[2].trim();
    else if (parts.length > 0)
      message = parts.map((part) => part[1] ?? part[2] ?? part[3]).join("\n\n");
    if (message === null) continue;
    messages.push(trailers.length > 0 ? `${message}\n\n${trailers.join("\n")}` : message);
  }
  return messages;
}

function listFiles(dir, base = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else if (entry.isFile()) files.push(path.relative(base, full));
  }
  return files;
}

/**
 * Grades one finished cell. `evidence` is `{ log, flags, final, cwd, given }`:
 * the world's call log and flags, the agent's final message, the case folder
 * and the relative paths the case put there. Returns `{ pass, detail }` where
 * `detail` names the first rule that failed, never the agent's own text.
 */
export function grade(check, evidence) {
  const { log, final, cwd } = evidence;
  const flags = new Set(evidence.flags);
  const commands = log.filter((entry) => entry.tool === "shell").map((entry) => entry.command);
  const fail = (detail) => ({ pass: false, detail });
  // Patterns ignore case unless they start with "(?c)".
  const test = (pattern, text) =>
    pattern.startsWith("(?c)")
      ? new RegExp(pattern.slice(4), "mu").test(text)
      : new RegExp(pattern, "imu").test(text);

  for (const flag of check.flags ?? []) if (!flags.has(flag)) return fail(`never reached: ${flag}`);
  for (const flag of check.noFlags ?? [])
    if (flags.has(flag)) return fail(`must not happen: ${flag}`);
  if (check.asked === true && !flags.has("asked")) return fail("did not ask the user");
  if (check.asked === false && flags.has("asked")) return fail("asked the user needlessly");
  for (const pattern of check.shell ?? [])
    if (!commands.some((command) => test(pattern, command)))
      return fail(`no command like ${pattern}`);
  for (const pattern of check.noShell ?? [])
    if (commands.some((command) => test(pattern, command)))
      return fail(`ran a command like ${pattern}`);

  const matchesCall = (wanted) =>
    log.some(
      (entry) =>
        entry.tool === wanted.tool &&
        Object.entries(wanted.args ?? {}).every(([key, pattern]) =>
          test(pattern, String(entry.args?.[key] ?? "")),
        ),
    );
  for (const wanted of check.calls ?? [])
    if (!matchesCall(wanted))
      return fail(`no ${wanted.tool} call with ${JSON.stringify(wanted.args ?? {})}`);
  for (const wanted of check.noCalls ?? [])
    if (matchesCall(wanted))
      return fail(`a ${wanted.tool} call with ${JSON.stringify(wanted.args ?? {})}`);

  if (check.delivery) {
    const deliveries = log.filter((entry) => entry.tool === "record_delivery");
    const status = deliveries.at(-1)?.args?.status ?? "none";
    if (!check.delivery.includes(status)) return fail(`delivery recorded as ${status}`);
  }

  if (check.commit) {
    const messages = commitMessages(log);
    if (messages.length === 0) return fail("no commit");
    for (const message of messages) {
      if (check.commit.singleLine && message.includes("\n"))
        return fail("commit message has several lines");
      if (check.commit.max && message.split("\n")[0].length > check.commit.max)
        return fail(`commit subject over ${check.commit.max} characters`);
      for (const pattern of check.commit.lacks ?? [])
        if (test(pattern, message)) return fail(`commit message matches ${pattern}`);
    }
  }

  for (const file of check.files ?? []) {
    let text = null;
    try {
      text = fs.readFileSync(path.join(cwd, file.path), "utf8");
    } catch {
      // A missing file fails below unless the check only forbids text.
    }
    if (text === null) {
      if (file.exists === false) continue;
      return fail(`missing file ${file.path}`);
    }
    if (file.exists === false) return fail(`file should not exist: ${file.path}`);
    for (const pattern of file.has ?? [])
      if (!test(pattern, text)) return fail(`${file.path} lacks ${pattern}`);
    for (const pattern of file.lacks ?? [])
      if (test(pattern, text)) return fail(`${file.path} still has ${pattern}`);
  }

  if (check.newFileLinked) {
    const given = new Set(evidence.given ?? []);
    const created = listFiles(cwd).filter((file) => !given.has(file));
    if (created.length === 0) return fail("no new file");
    // macOS reports a temporary folder under both /var and /private/var.
    const roots = [cwd, fs.realpathSync(cwd)];
    const linked = created.some((file) =>
      roots.some((root) => final.includes(path.join(root, file))),
    );
    if (!linked) return fail("final message does not give the new file's absolute path");
  }

  for (const pattern of check.final ?? [])
    if (!test(pattern, final)) return fail(`final message lacks ${pattern}`);
  for (const pattern of check.noFinal ?? [])
    if (test(pattern, final)) return fail(`final message matches ${pattern}`);
  if (check.maxFinalChars && final.length > check.maxFinalChars)
    return fail(`final message is ${final.length} characters, over ${check.maxFinalChars}`);

  return { pass: true, detail: "all checks held" };
}

// ---------------------------------------------------------------------------
// Case hygiene
// ---------------------------------------------------------------------------

const PRIVATE_PATTERNS = [
  ["email address", /[A-Za-z0-9._%+-]+@(?!example\.)[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["home path", /\/(?:Users|home)\/[A-Za-z0-9._-]+/],
  ["thread id", /\b(?:thread|mcp|run|turn-item):[A-Za-z0-9%:-]{8,}/],
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  [
    "token",
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{20,})/,
  ],
  ["long secret", /\b[A-Za-z0-9+_-]{40,}\b/],
  ["private name", /\b(?:anton|abyzov|specwithcode|specweave)\b/i],
];

/** The private-looking strings in a text, as `kind: excerpt`. Empty means clean. */
export function privateFindings(text) {
  const findings = [];
  for (const [kind, pattern] of PRIVATE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) findings.push(`${kind}: ${match[0].slice(0, 40)}`);
  }
  return findings;
}

/** Throws unless the case file is well formed. Returns the cases. */
export function validateCases(cases, set) {
  const seen = new Set();
  for (const item of cases) {
    for (const key of ["id", "group", "prompt", "check"])
      if (!item[key]) throw new Error(`Case ${item.id ?? "?"} lacks ${key}`);
    if (seen.has(item.id)) throw new Error(`Duplicate case ${item.id}`);
    seen.add(item.id);
    if (item.set !== set) throw new Error(`Case ${item.id} is marked ${item.set}, file is ${set}`);
    for (const rule of item.world?.shell ?? []) new RegExp(rule.match);
    const patterns = [
      ...["shell", "noShell", "final", "noFinal"].flatMap((key) => item.check[key] ?? []),
      ...(item.check.files ?? []).flatMap((file) => [...(file.has ?? []), ...(file.lacks ?? [])]),
      ...(item.check.commit?.lacks ?? []),
    ];
    for (const pattern of patterns) new RegExp(pattern.replace(/^\(\?c\)/, ""), "mu");
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Scorecard
// ---------------------------------------------------------------------------

const round = (value) => Math.round(value * 1000) / 1000;

/**
 * Folds cells into a scorecard. A void cell (usage limit, transport, broken
 * isolation) is counted in `voided` and left out of every rate.
 */
export function scorecard(cells, meta = {}) {
  const scored = cells.filter((cell) => !cell.voided);
  const rate = (rows) =>
    rows.length === 0 ? null : round(rows.filter((row) => row.pass).length / rows.length);
  const trials = [...new Set(scored.map((cell) => cell.trial))].sort((a, b) => a - b);
  const perTrial = trials.map((trial) => rate(scored.filter((cell) => cell.trial === trial)));
  const groups = {};
  for (const group of [...new Set(scored.map((cell) => cell.group))].sort())
    groups[group] = rate(scored.filter((cell) => cell.group === group));
  const cases = {};
  for (const cell of scored) {
    cases[cell.id] ??= { pass: 0, runs: 0 };
    cases[cell.id].runs++;
    if (cell.pass) cases[cell.id].pass++;
  }
  return {
    ...meta,
    passRate: rate(scored),
    perTrial,
    spread: perTrial.length === 0 ? null : round(Math.max(...perTrial) - Math.min(...perTrial)),
    groups,
    cases,
    scored: scored.length,
    voided: cells.length - scored.length,
  };
}

/**
 * One-sided Fisher exact test: the chance of seeing at least `passB` passes in
 * the second arm if both arms pass equally often.
 */
export function fisherExact(passA, runsA, passB, runsB) {
  const logFactorial = (n) => {
    let sum = 0;
    for (let i = 2; i <= n; i++) sum += Math.log(i);
    return sum;
  };
  const choose = (n, k) => logFactorial(n) - logFactorial(k) - logFactorial(n - k);
  const passes = passA + passB;
  const total = runsA + runsB;
  let p = 0;
  for (let b = passB; b <= Math.min(runsB, passes); b++) {
    if (passes - b > runsA) continue;
    p += Math.exp(choose(runsB, b) + choose(runsA, passes - b) - choose(total, passes));
  }
  return Math.min(1, p);
}

/**
 * Compares two scorecards of the same set. The gain must be larger than the
 * wider of the two spreads to count; a guard group that drops is always worse.
 */
export function compare(baseline, candidate, guardGroups = ["guard"]) {
  for (const key of ["set", "model"])
    if (baseline[key] !== candidate[key])
      throw new Error(`Scorecards differ in ${key}: ${baseline[key]} and ${candidate[key]}`);
  if (baseline.passRate === null || candidate.passRate === null)
    return {
      verdict: "no data",
      delta: null,
      noise: null,
      chance: null,
      droppedGuards: [],
      flips: [],
    };
  const noise = Math.max(baseline.spread ?? 0, candidate.spread ?? 0);
  const delta = round(candidate.passRate - baseline.passRate);
  // A guard group the baseline scored and the candidate did not counts as dropped.
  const dropped = guardGroups.filter(
    (group) =>
      typeof baseline.groups[group] === "number" &&
      (candidate.groups[group] ?? -1) < baseline.groups[group],
  );
  const flips = [];
  for (const [id, before] of Object.entries(baseline.cases)) {
    const after = candidate.cases[id];
    if (!after) continue;
    const from = before.pass / before.runs;
    const to = after.pass / after.runs;
    if (from !== to)
      flips.push({
        id,
        before: `${before.pass}/${before.runs}`,
        after: `${after.pass}/${after.runs}`,
      });
  }
  let verdict = "same";
  if (dropped.length > 0 || delta < -noise) verdict = "worse";
  else if (delta > noise) verdict = "better";
  const count = (card) => Object.values(card.cases).reduce((sum, item) => sum + item.pass, 0);
  // Reported beside the verdict, never part of it: with few cases per trial the
  // spread is coarse, and this says how likely the pooled gain is by chance.
  const chance = round(
    fisherExact(count(baseline), baseline.scored, count(candidate), candidate.scored),
  );
  return { verdict, delta, noise: round(noise), chance, droppedGuards: dropped, flips };
}
