import type { PermissionRuleset } from "@opencode-ai/sdk/v2";

/**
 * OpenCode 1.x permission evaluation, mirrored from its source at v1.15.13
 * (the tag of @opencode-ai/sdk 1.15.13): `packages/core/src/permission.ts`
 * `evaluate` and `packages/core/src/util/wildcard.ts` `match`.
 *
 * - A tool call is checked against `[...agent.permission, ...session.permission]`
 *   (`session/prompt.ts`, `Permission.merge`); the last rule whose permission
 *   and pattern both match wins, and with no match OpenCode asks.
 * - The build agent's defaults (`agent/agent.ts`) start with `* * allow`, and
 *   user config can change them, so the agent's answer is unknown here.
 * - `session.update` appends its rules to the session's (`session-handler.ts`).
 */
type Action = PermissionRuleset[number]["action"];

const RANK: Record<Action, number> = { deny: 0, ask: 1, allow: 2 };

const patterns = new Map<string, readonly [RegExp, RegExp]>();

/** OpenCode's `Wildcard.match`, with its POSIX (`s`) and Windows (`si`) flags. */
const compiled = (pattern: string): readonly [RegExp, RegExp] => {
  const cached = patterns.get(pattern);
  if (cached !== undefined) return cached;
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;
  const made = [new RegExp(`^${escaped}$`, "s"), new RegExp(`^${escaped}$`, "si")] as const;
  patterns.set(pattern, made);
  return made;
};

const matches = (input: string, pattern: string, windows: boolean) =>
  compiled(pattern)[windows ? 1 : 0].test(input.replaceAll("\\", "/"));

/** OpenCode's `Wildcard.match`, read the POSIX way (case-sensitive, so never wider). */
export const openCodeWildcardMatches = (input: string, pattern: string): boolean =>
  matches(input, pattern, false);

/** OpenCode's `evaluate` without its fallback: the last matching rule's action. */
export const openCodeRuleAction = (
  rules: PermissionRuleset,
  permission: string,
  input: string,
  windows = false,
): Action | undefined =>
  rules.findLast(
    (rule) =>
      matches(permission, rule.permission, windows) && matches(input, rule.pattern, windows),
  )?.action;

/**
 * The most a session's rules can grant: an unmatched call falls to the agent,
 * whose defaults allow. Case folding on Windows can only add matches, so the
 * wider of both readings counts.
 */
const sessionAction = (rules: PermissionRuleset, permission: string, input: string): Action => {
  const posix = openCodeRuleAction(rules, permission, input) ?? "allow";
  const windows = openCodeRuleAction(rules, permission, input, true) ?? "allow";
  return RANK[windows] > RANK[posix] ? windows : posix;
};

/**
 * The least a turn's rules grant: an unmatched call counts as denied, so a
 * gap in them reads as narrower, never wider. The adapter's turn rules start
 * with a `* *` rule, so no call goes unmatched.
 */
const turnAction = (rules: PermissionRuleset, permission: string, input: string): Action => {
  const posix = openCodeRuleAction(rules, permission, input) ?? "deny";
  const windows = openCodeRuleAction(rules, permission, input, true) ?? "deny";
  return RANK[windows] < RANK[posix] ? windows : posix;
};

/** The permission names OpenCode 1.x asks for, and one no rule names. */
const KNOWN_PERMISSIONS = [
  "*",
  "read",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "bash",
  "webfetch",
  "websearch",
  "codesearch",
  "external_directory",
  "task",
  "doom_loop",
  "list",
  "glob",
  "grep",
  "lsp",
  "todowrite",
  "todoread",
  "skill",
  "question",
  "plan_enter",
  "plan_exit",
  "repo_clone",
  "repo_overview",
  "workflow_tool_approval",
  "mcp_unknown_tool",
];

/** Inputs that hit the patterns OpenCode and the adapter use, and their exceptions. */
const SAMPLE_INPUTS = [
  "*",
  "",
  "x",
  "src/index.ts",
  "/workspace/src/index.ts",
  ".env",
  "x.env",
  ".env.example",
  "x.env.example",
  ".env.local",
  ".env.production",
  "config/.env.production",
  "/outside/path",
  "/outside/path/*",
  "/outside/path/file.ts",
  "~/secrets",
  "npm test",
  "rm -rf /",
  "git status",
  "https://example.com",
];

/** Concrete strings a wildcard pattern matches, and the pattern itself. */
const concrete = (pattern: string): ReadonlyArray<string> => {
  const variants = [
    pattern,
    pattern.replaceAll("?", "x").replaceAll("*", "x"),
    pattern.replaceAll("?", "x").replaceAll("*", ""),
    pattern.replaceAll("?", "x").replaceAll("*", "a/b.env"),
  ];
  return [...variants, ...variants.map((variant) => variant.trim())];
};

/**
 * Strings in the overlap of two wildcard patterns: each pattern with its
 * stars filled by another pattern's own text (its stars made `x`), so a
 * session allow like `*~` meets a turn ask like `*.env.*` at `x.env.x~`.
 */
const crossed = (patterns: ReadonlySet<string>): ReadonlyArray<string> => {
  const fills = new Set(
    [...patterns].map((pattern) => pattern.replaceAll("?", "x").replaceAll("*", "x")),
  );
  return [...patterns]
    .filter((pattern) => pattern.includes("*"))
    .flatMap((pattern) => [...fills].map((fill) => pattern.replaceAll("*", fill)));
};

/** Every (permission, input) call worth checking for two rulesets. */
const probes = (left: PermissionRuleset, right: PermissionRuleset) => {
  const rules = [...left, ...right];
  const permissionPatterns = new Set(rules.map((rule) => rule.permission));
  const inputPatterns = new Set(rules.map((rule) => rule.pattern));
  const permissions = new Set([
    ...KNOWN_PERMISSIONS,
    ...[...permissionPatterns].flatMap((pattern) => concrete(pattern)),
    ...crossed(permissionPatterns),
  ]);
  const inputs = new Set([
    ...SAMPLE_INPUTS,
    ...[...inputPatterns].flatMap((pattern) => concrete(pattern)),
    ...crossed(inputPatterns),
  ]);
  return { permissions: [...permissions], inputs: [...inputs] };
};

/** The rules from the last `* *` rule on, or all of them when none is. */
export const fromLastCatchAll = (rules: PermissionRuleset): PermissionRuleset =>
  rules.slice(
    Math.max(
      0,
      rules.findLastIndex((rule) => rule.permission === "*" && rule.pattern === "*"),
    ),
  );

/**
 * Whether a session's rules grant more than a turn's for any call: allow
 * where the turn asks or denies, or ask where it denies. Missing session
 * rules mean OpenCode's agent defaults, which allow.
 */
export function openCodeRulesWider(
  sessionRules: PermissionRuleset | undefined,
  turnRules: PermissionRuleset,
): boolean {
  // A `* *` rule matches every call, so no rule before the last one is ever
  // the last match: dropping them changes no answer and keeps probes few.
  const session = fromLastCatchAll(sessionRules ?? []);
  const turn = fromLastCatchAll(turnRules);
  // Probes fill `?` with `x`, but a `?` may have to be one character of a
  // turn pattern (the `.` of `*.env`), so a `?` that can grant is not
  // sampled: it counts as wider.
  const unsampled = session.some(
    (rule) =>
      rule.action !== "deny" &&
      (rule.pattern.includes("?") || rule.permission.includes("?")) &&
      !turn.some(
        (held) =>
          held.permission === rule.permission &&
          held.pattern === rule.pattern &&
          held.action === rule.action,
      ),
  );
  if (unsampled) return true;
  const { permissions, inputs } = probes(session, turn);
  for (const permission of permissions) {
    for (const input of inputs) {
      const held = sessionAction(session, permission, input);
      if (RANK[held] > RANK[turnAction(turn, permission, input)]) return true;
    }
  }
  return false;
}

/** What a session's rules answer for one call, unmatched calls allowed. */
export const openCodeSessionAllows = (
  sessionRules: PermissionRuleset | undefined,
  permission: string,
  input: string,
): boolean => sessionAction(sessionRules ?? [], permission, input) === "allow";
