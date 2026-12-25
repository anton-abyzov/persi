import * as OS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure join for the config of a server this adapter spawns.
import * as Path from "node:path";

import type { Agent, OpencodeClient, PermissionRuleset } from "@opencode-ai/sdk/v2";
import type { OrchestrationV2ProviderFailure } from "@specweave-studio/contracts";
import { parseSemver } from "@specweave-studio/shared/semver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveOpenCodeConfigContent, runOpenCodeSdk } from "../../provider/opencodeRuntime.ts";
import type { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { makeProviderFailure } from "../ProviderFailure.ts";
import {
  fromLastCatchAll,
  openCodeRuleAction,
  openCodeRulesWider,
} from "./OpenCodePermissionEval.ts";

/**
 * Where OpenCode takes a Task child's rules from. From 1.14.19 through 1.16.x
 * the task tool resets the child session's own rules on every prompt to
 * `task` and `todowrite` denies whenever its agent names no `task` rule
 * (`tool/task.ts`, `session/prompt.ts` `setPermission`), and the child runs
 * on `[...agent.permission, ...session.permission]` read once when its loop
 * starts. The agent's rules end with the server's config `permission`, so a
 * server started with the thread mode's rules as config keeps its children
 * within them, unless an agent's own config overrides them. From 1.17 on
 * there is no reset: a task_id resume runs on the rules the session stored,
 * which may be another thread's or another mode's, so such a server, like
 * one of unknown version, gets Task denied below Full access
 * (`openCodeTaskResetsRules`). The rules the adapter writes on a child only
 * count where no reset happens.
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
 * so OpenCode (through 1.16.x) keeps resetting a child's own rules, and
 * `todowrite` is denied, as OpenCode's subagents have it. Undefined when an object cannot hold the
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
 * OpenCode's folder for truncated tool output, as `Truncate.GLOB`:
 * `<xdg data>/opencode/tool-output/*`. It holds every session's output on the
 * machine, and OpenCode appends an allow for it as every agent's last rule.
 */
export const openCodeToolOutputGlob = (environment: NodeJS.ProcessEnv) =>
  Path.join(
    environment.XDG_DATA_HOME ||
      Path.join(
        (process.platform === "win32" ? environment.USERPROFILE : environment.HOME) || OS.homedir(),
        ".local",
        "share",
      ),
    "opencode",
    "tool-output",
    "*",
  );

/**
 * The environment for a server the adapter starts for one thread mode: its
 * config carries the mode's rules, unchanged when they or the user's config
 * content cannot be written. A mode change restarts the runtime, so the
 * config follows the thread's mode. Whether it holds is read back from the
 * server's agents (`openCodeAgentRules`). A mode that does not allow
 * OpenCode's tool-output folder denies it by its exact glob, the one rule
 * that stops OpenCode appending its allow (`agent/agent.ts`); a Task child
 * would otherwise run on that allow. A mode that narrows nothing, Full
 * access, leaves the user's config as they wrote it.
 */
export function openCodeRuntimeEnvironment(
  environment: NodeJS.ProcessEnv,
  rules: PermissionRuleset,
): NodeJS.ProcessEnv {
  if (!openCodeRulesWider(undefined, rules)) return environment;
  const toolOutput = openCodeToolOutputGlob(environment);
  const config = openCodeConfigPermission(
    openCodeRuleAction(rules, "external_directory", toolOutput) === "allow"
      ? rules
      : [...rules, { permission: "external_directory", pattern: toolOutput, action: "deny" }],
  );
  const content =
    config === undefined
      ? undefined
      : withOpenCodeConfigPermission(resolveOpenCodeConfigContent(environment), config.permission);
  return content === undefined ? environment : { ...environment, OPENCODE_CONFIG_CONTENT: content };
}

/**
 * Whether a server's task tool resets a resumed child's rules: OpenCode
 * 1.14.19 to 1.16.x. Any other or unreadable version does not count.
 */
export function openCodeTaskResetsRules(version: string | undefined): boolean {
  const parsed = version === undefined ? null : parseSemver(version);
  return parsed !== null && parsed.major === 1 && parsed.minor >= 14 && parsed.minor < 17;
}

/**
 * The rules a Task child can run under on a server whose task tool resets
 * the child (`openCodeTaskResetsRules`), one set per agent the server
 * reports: the agent's rules from its last catch-all on, then the reset's
 * `task` deny. OpenCode's own tool-output allow counts like any other rule:
 * a server whose config does not deny that folder runs its children with it.
 * Undefined when the list fails or is empty, or an agent names a `task`
 * rule: OpenCode then keeps the child's stored rules, which may be another
 * thread's or another mode's.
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
      return data.map((agent): PermissionRuleset => [
        ...fromLastCatchAll(agent.permission),
        OPENCODE_TASK_DENY,
      ]);
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("OpenCode could not list its agents", { cause }).pipe(Effect.as(undefined)),
    ),
  );

/**
 * The rules a turn writes: Task is denied when a Task child could run wider
 * than the turn, on a server the adapter did not start, one whose task tool
 * keeps a resumed child's stored rules (1.17 and later, or an unknown
 * version), one whose agents could not be read or escape the reset
 * (`childRules` undefined), or one whose agents grant more than the turn. Nothing is wider than rules that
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

/**
 * The turn rules for a runtime: on a server the adapter started whose task
 * tool resets the child, its agents decide whether Task stays allowed; on
 * any other, Task is denied below Full access.
 */
export const openCodeServerTurnRules = (
  client: OpencodeClient,
  connection: { readonly external: boolean; readonly version?: string | undefined },
  base: (policy: ProviderAdapterV2RuntimePolicy) => PermissionRuleset,
) =>
  Effect.gen(function* () {
    const agents =
      connection.external || !openCodeTaskResetsRules(connection.version)
        ? undefined
        : yield* openCodeAgentRules(
            runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })),
          );
    return makeOpenCodeTurnRules(base, agents);
  });

type OpenCodeCommand = {
  readonly name: string;
  readonly agent?: string | undefined;
  readonly subtask?: boolean | undefined;
};

/**
 * Why a command is not sent, or undefined. OpenCode runs a command as a
 * subtask when it says `subtask: true`, or when its agent is a subagent and it
 * does not say `subtask: false` (`session/prompt.ts` `command`). That subtask's
 * TaskTool skips the `task` check (`bypassAgentCheck`) and its child runs on
 * the agent's rules, so where the turn denies Task (a child could run wider
 * than the turn) the command would run past the thread's mode. An agent list
 * that cannot be read counts as naming a subagent.
 */
export const openCodeCommandRefusal = <E>(input: {
  readonly command: OpenCodeCommand;
  /** The agent the turn names; OpenCode's default agent is never a subagent. */
  readonly agent: string | undefined;
  readonly rules: PermissionRuleset;
  readonly agents: Effect.Effect<{ readonly data?: ReadonlyArray<Agent> | undefined }, E>;
}): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const { command } = input;
    if (command.subtask === false) return undefined;
    const name = command.agent ?? input.agent;
    const action = openCodeRuleAction(input.rules, "task", name ?? "*");
    if (action === "allow" || action === "ask") return undefined;
    if (command.subtask !== true) {
      if (name === undefined) return undefined;
      const agents = yield* input.agents.pipe(
        Effect.timeout("10 seconds"),
        Effect.map(({ data }) => data),
        Effect.catchCause(() => Effect.succeed(undefined)),
      );
      const agent = agents?.find((entry) => entry.name === name);
      if (agent !== undefined && agent.mode !== "subagent") return undefined;
    }
    return `OpenCode runs /${command.name} as a subtask that skips its Task check, and on this server that subtask could do more than this thread's mode allows, so it was not sent. Use Full access to run it, or ask for the same work in a message.`;
  });

/** The turn failure for a command `openCodeCommandRefusal` refuses, read from the server's agents. */
export const openCodeCommandFailure = (
  client: OpencodeClient,
  command: OpenCodeCommand,
  agent: string | undefined,
  rules: PermissionRuleset,
): Effect.Effect<OrchestrationV2ProviderFailure | undefined> =>
  openCodeCommandRefusal({
    command,
    agent,
    rules,
    agents: runOpenCodeSdk("app.agents", (signal) => client.app.agents(undefined, { signal })),
  }).pipe(
    Effect.map((message) =>
      message === undefined
        ? undefined
        : makeProviderFailure({ message, class: "permission_error" }),
    ),
  );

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
