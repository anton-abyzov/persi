import type { Agent, OpencodeClient, PermissionRuleset } from "@opencode-ai/sdk/v2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveOpenCodeConfigContent, runOpenCodeSdk } from "../../provider/opencodeRuntime.ts";
import type { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { fromLastCatchAll, openCodeRulesWider } from "./OpenCodePermissionEval.ts";

/**
 * Where OpenCode 1.15.13 takes a Task child's rules from. The task tool
 * resets the child session's own rules on every prompt to `task` and
 * `todowrite` denies whenever its agent names no `task` rule
 * (`tool/task.ts`, `session/prompt.ts` `setPermission`), and the child runs
 * on `[...agent.permission, ...session.permission]` read once when its loop
 * starts. The agent's rules end with the server's config `permission`, so a
 * server started with the thread mode's rules as config keeps its children
 * within them, unless an agent's own config overrides them. The rules the
 * adapter writes on a child only count where no reset happens.
 */
export const OPENCODE_TASK_DENY = { permission: "task", pattern: "*", action: "deny" } as const;

type Rule = PermissionRuleset[number];
export type OpenCodeConfigPermission = Readonly<Record<string, string | Record<string, string>>>;

const sameRule = (left: Rule, right: Rule) =>
  left.permission === right.permission &&
  left.pattern === right.pattern &&
  left.action === right.action;

/**
 * A Task child's rules: the parent's current rules, then the child's own
 * denies the parent lacks (OpenCode's `task` deny, an agent's restrictions).
 * Its own allows and asks are dropped: a task_id resume keeps the rules the
 * adapter wrote in an earlier, wider mode, and OpenCode applies the last
 * match, so they would beat the parent's. A stale deny can only narrow.
 */
export function openCodeTaskChildRules(
  parentRules: PermissionRuleset,
  nativeChildRules: PermissionRuleset,
): PermissionRuleset {
  const denies = nativeChildRules.filter(
    (rule, index) =>
      rule.action === "deny" &&
      !parentRules.some((parent) => sameRule(parent, rule)) &&
      nativeChildRules.findIndex((other) => sameRule(other, rule)) === index,
  );
  return [...parentRules, ...denies];
}

const wildcard = (text: string) => text.includes("*") || text.includes("?");
// Numeric keys come first in a JSON object; OpenCode expands a leading ~ or $HOME.
const unsafeKey = (key: string) =>
  /^(0|[1-9]\d*)$/.test(key) || key.startsWith("~") || key.startsWith("$HOME");

/**
 * The rules as OpenCode config `permission`, and the rules OpenCode reads
 * back from it (`Permission.fromConfig`: keys in order, each key's patterns in
 * order). Only the last rule per permission and pattern counts, so the rest
 * are dropped; grouping by key keeps the answer because rules of two
 * different named permissions never match the same call. `task` is left out
 * so OpenCode keeps resetting a child's own rules, and `todowrite` is denied,
 * as OpenCode's subagents have it. Undefined when an object cannot hold the
 * rules: a wildcard permission after a named one, no leading `* *` rule
 * (the agent's own defaults would decide), or a key JSON or OpenCode changes.
 */
export function openCodeConfigPermission(
  rules: PermissionRuleset,
):
  | { readonly permission: OpenCodeConfigPermission; readonly rules: PermissionRuleset }
  | undefined {
  const kept = rules.filter(
    (rule, index) =>
      rule.permission !== "task" &&
      rule.permission !== "todowrite" &&
      !rules
        .slice(index + 1)
        .some((later) => later.permission === rule.permission && later.pattern === rule.pattern),
  );
  const scoped: PermissionRuleset = [
    ...kept,
    { permission: "todowrite", pattern: "*", action: "deny" },
  ];
  const first = scoped[0];
  if (first === undefined || first.permission !== "*" || first.pattern !== "*") return undefined;
  const named = scoped.findIndex((rule) => !wildcard(rule.permission));
  const misplaced = scoped.some(
    (rule, index) =>
      wildcard(rule.permission) && (rule.permission !== "*" || (named >= 0 && index > named)),
  );
  if (misplaced || scoped.some((rule) => unsafeKey(rule.permission) || unsafeKey(rule.pattern)))
    return undefined;
  const groups = new Map<string, Array<Rule>>();
  for (const rule of scoped)
    groups.set(rule.permission, [...(groups.get(rule.permission) ?? []), rule]);
  const permission = Object.fromEntries(
    [...groups].map(([key, group]) => [
      key,
      group.length === 1 && group[0]?.pattern === "*"
        ? group[0].action
        : Object.fromEntries(group.map((rule) => [rule.pattern, rule.action])),
    ]),
  );
  return { permission, rules: [...groups.values()].flat() };
}

const ConfigObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeConfig = Schema.decodeUnknownOption(ConfigObject);
const encodeConfig = Schema.encodeSync(ConfigObject);

/**
 * The user's config content with `permission` set. Undefined when it is not
 * a plain JSON object (OpenCode also reads JSONC, which this does not edit).
 */
export function withOpenCodeConfigPermission(
  content: string,
  permission: OpenCodeConfigPermission,
): string | undefined {
  const parsed = decodeConfig(content);
  return Option.isSome(parsed) ? encodeConfig({ ...parsed.value, permission }) : undefined;
}

/**
 * The environment for a server the adapter starts for one thread mode: its
 * config carries the mode's rules, unchanged when they or the user's config
 * content cannot be written. A mode change restarts the runtime, so the
 * config follows the thread's mode. Whether it holds is read back from the
 * server's agents (`openCodeAgentRules`).
 */
export function openCodeRuntimeEnvironment(
  environment: NodeJS.ProcessEnv,
  rules: PermissionRuleset,
): NodeJS.ProcessEnv {
  const config = openCodeConfigPermission(rules);
  const content =
    config === undefined
      ? undefined
      : withOpenCodeConfigPermission(resolveOpenCodeConfigContent(environment), config.permission);
  return content === undefined ? environment : { ...environment, OPENCODE_CONFIG_CONTENT: content };
}

// OpenCode appends an allow for its own truncated tool output as the last
// rule of every agent, after user and agent config (`agent/agent.ts`,
// Truncate.GLOB, `<data>/opencode/tool-output/*`).
const isToolOutputAllow = (rule: Rule | undefined): rule is Rule =>
  rule !== undefined &&
  rule.permission === "external_directory" &&
  rule.action === "allow" &&
  /[\\/]opencode[\\/]tool-output[\\/]\*$/.test(rule.pattern);

/** OpenCode's own tool-output allow: the same last rule on every agent, or undefined. */
const appendedToolOutput = (agents: ReadonlyArray<Agent>) => {
  const last = agents.map((agent) => agent.permission.at(-1));
  const first = last[0];
  return isToolOutputAllow(first) &&
    last.every((rule) => rule !== undefined && sameRule(rule, first))
    ? first
    : undefined;
};

/**
 * The rules a Task child can run under, one set per agent the server
 * reports: the agent's rules from its last catch-all on, then the reset's
 * `task` deny. OpenCode's allow for its own tool-output folder, the same
 * last rule on every agent, is left out, so it does not deny Task in every
 * mode. Undefined when the list fails or is empty, or an agent names a
 * `task` rule: OpenCode then keeps the child's stored rules, which may be
 * another thread's or another mode's.
 */
export const openCodeAgentRules = <E>(
  agents: Effect.Effect<{ readonly data?: ReadonlyArray<Agent> | undefined }, E>,
): Effect.Effect<ReadonlyArray<PermissionRuleset> | undefined> =>
  agents.pipe(
    Effect.timeout("15 seconds"),
    Effect.map(({ data }) => {
      if (
        data === undefined ||
        data.length === 0 ||
        data.some((agent) => agent.permission.some((rule) => rule.permission === "task"))
      )
        return undefined;
      const toolOutput = appendedToolOutput(data);
      return data.map((agent): PermissionRuleset => [
        ...fromLastCatchAll(
          toolOutput === undefined ? agent.permission : agent.permission.slice(0, -1),
        ),
        OPENCODE_TASK_DENY,
      ]);
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("OpenCode could not list its agents", { cause }).pipe(Effect.as(undefined)),
    ),
  );

/**
 * The rules a turn writes: Task is denied when a Task child could run wider
 * than the turn, on a server the adapter did not start, one whose agents
 * could not be read or escape the reset (`childRules` undefined), or one
 * whose agents grant more than the turn. Nothing is wider than rules that
 * allow everything, so those stay.
 */
export function makeOpenCodeTurnRules(
  base: (policy: ProviderAdapterV2RuntimePolicy) => PermissionRuleset,
  childRules: ReadonlyArray<PermissionRuleset> | undefined,
): (policy: ProviderAdapterV2RuntimePolicy) => PermissionRuleset {
  const cache = new Map<string, PermissionRuleset>();
  return (policy) => {
    const rules = base(policy);
    const key = JSON.stringify(rules);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const guarded =
      openCodeRulesWider(undefined, rules) &&
      (childRules === undefined || childRules.some((agent) => openCodeRulesWider(agent, rules)))
        ? [...rules, OPENCODE_TASK_DENY]
        : rules;
    cache.set(key, guarded);
    return guarded;
  };
}

/** The turn rules for a runtime: its server's agents decide whether Task stays allowed. */
export const openCodeServerTurnRules = (
  client: OpencodeClient,
  connection: { readonly external: boolean },
  base: (policy: ProviderAdapterV2RuntimePolicy) => PermissionRuleset,
) =>
  Effect.gen(function* () {
    const agents = connection.external
      ? undefined
      : yield* openCodeAgentRules(
          runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })),
        );
    return makeOpenCodeTurnRules(base, agents);
  });

/** Whether a session's messages hold a task tool call, whose output names a session task_id resumes. */
export const openCodeNamesTasks = (
  messages: ReadonlyArray<{ readonly parts: ReadonlyArray<unknown> }>,
): boolean =>
  messages.some((message) =>
    message.parts.some(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        part.type === "tool" &&
        "tool" in part &&
        typeof part.tool === "string" &&
        part.tool.toLowerCase() === "task",
    ),
  );
