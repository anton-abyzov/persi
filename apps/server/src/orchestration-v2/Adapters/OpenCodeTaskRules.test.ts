import { assert, describe, it } from "@effect/vitest";
import type { Agent, OpencodeClient, PermissionRuleset } from "@opencode-ai/sdk/v2";
import * as Effect from "effect/Effect";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { openCodeRuleAction, openCodeRulesWider } from "./OpenCodePermissionEval.ts";
import {
  makeOpenCodeTurnRules,
  openCodeAgentRules,
  openCodeCommandRefusal,
  openCodeConfigPermission,
  openCodeNamesTasks,
  openCodeRuntimeEnvironment,
  openCodeServerTurnRules,
  withOpenCodeConfigPermission,
} from "./OpenCodeTaskRules.ts";

type Mode = ProviderAdapterV2RuntimePolicy["runtimeMode"];
const policy = (runtimeMode: Mode, override: Partial<ProviderAdapterV2RuntimePolicy> = {}) =>
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    ...override,
  });

const POLICIES = {
  supervised: policy("approval-required"),
  auto: policy("auto"),
  autoAcceptEdits: policy("auto-accept-edits"),
  fullAccess: policy("full-access"),
  granular: policy("full-access", { approvalPolicy: { granular: {} } }),
  advisor: policy("full-access", {
    approvalPolicy: "never",
    sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
  }),
  workspaceWrite: policy("approval-required", {
    approvalPolicy: "never",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/extra/root"], networkAccess: true },
  }),
};

/** OpenCode's `Permission.fromConfig`: entries in key order, patterns in their order. */
const fromConfig = (permission: Readonly<Record<string, string | Record<string, string>>>) =>
  Object.entries(permission).flatMap(([key, value]) =>
    typeof value === "string"
      ? [{ permission: key, pattern: "*", action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern, action })),
  ) as PermissionRuleset;

/** OpenCode 1.15.13's defaults for the general subagent (agent/agent.ts), before user config. */
const GENERAL_DEFAULTS: PermissionRuleset = [
  { permission: "*", pattern: "*", action: "allow" },
  { permission: "doom_loop", pattern: "*", action: "ask" },
  { permission: "external_directory", pattern: "*", action: "ask" },
  { permission: "question", pattern: "*", action: "deny" },
  { permission: "read", pattern: "*.env", action: "ask" },
  { permission: "todowrite", pattern: "*", action: "deny" },
];

describe("OpenCode server config permission for Task children", () => {
  for (const [name, runtimePolicy] of Object.entries(POLICIES)) {
    it(`gives a ${name} server's Task children no more than the turn's rules`, () => {
      const turnRules = openCodePermissionRules(runtimePolicy);
      const config = openCodeConfigPermission(turnRules);
      assert.isDefined(config);
      if (config === undefined) return;
      assert.equal(Object.keys(config.permission)[0], "*");
      // OpenCode resets a Task child's own rules only when its agent names no task rule.
      assert.notProperty(config.permission, "task");
      // A Task child evaluates its agent's rules, user config last, then the
      // rules OpenCode's tools reset leaves on its session.
      const child: PermissionRuleset = [
        ...GENERAL_DEFAULTS,
        ...fromConfig(config.permission),
        { permission: "task", pattern: "*", action: "deny" },
      ];
      assert.isFalse(openCodeRulesWider(child, turnRules));
      assert.deepEqual(fromConfig(config.permission), config.rules);
      for (const [permission, input] of [
        ["bash", "npm test"],
        ["edit", "src/index.ts"],
        ["read", ".env"],
        ["read", "src/index.ts"],
        ["webfetch", "https://example.com"],
        ["external_directory", "/extra/root/file"],
      ] as const)
        assert.equal(
          openCodeRuleAction(child, permission, input),
          openCodeRuleAction(turnRules, permission, input),
          `${name} ${permission} ${input}`,
        );
    });
  }

  it("refuses rules a config object cannot hold in order", () => {
    assert.isUndefined(
      openCodeConfigPermission([
        { permission: "bash", pattern: "*", action: "allow" },
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "edit", pattern: "*", action: "allow" },
        { permission: "*", pattern: "x", action: "deny" },
      ]),
    );
    // Without a leading catch-all, the agent's own defaults would decide.
    assert.isUndefined(
      openCodeConfigPermission([{ permission: "bash", pattern: "*", action: "ask" }]),
    );
    // OpenCode expands a leading ~ and orders numeric keys first.
    assert.isUndefined(
      openCodeConfigPermission([
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "read", pattern: "~/notes/*", action: "allow" },
      ]),
    );
    assert.isUndefined(
      openCodeConfigPermission([
        { permission: "*", pattern: "*", action: "ask" },
        { permission: "read", pattern: "12", action: "allow" },
      ]),
    );
  });

  it("sets the permission in the user's config content and keeps the rest", () => {
    const content = withOpenCodeConfigPermission(
      JSON.stringify({ model: "anthropic/x", permission: { bash: "allow" } }),
      { "*": "ask" },
    );
    assert.deepEqual(JSON.parse(content ?? "null"), {
      model: "anthropic/x",
      permission: { "*": "ask" },
    });
    assert.isUndefined(withOpenCodeConfigPermission("{ // comment\n}", { "*": "ask" }));
    assert.isUndefined(withOpenCodeConfigPermission("[]", { "*": "ask" }));
  });

  it("starts a server with the mode's permission in its config", () => {
    const rules = openCodePermissionRules(POLICIES.supervised);
    const started = openCodeRuntimeEnvironment(
      { OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: "disabled" }), HOME: "/home/u" },
      rules,
    );
    const content = JSON.parse(started.OPENCODE_CONFIG_CONTENT ?? "null");
    assert.equal(content.share, "disabled");
    // Round 8, findings 2 and 4: OpenCode's tool-output folder is denied by
    // its exact glob, so OpenCode does not append its own allow for it.
    const toolOutput = "/home/u/.local/share/opencode/tool-output/*";
    assert.deepEqual(
      content.permission,
      openCodeConfigPermission([
        ...rules,
        { permission: "external_directory", pattern: toolOutput, action: "deny" },
      ])?.permission,
    );
    assert.equal(content.permission.external_directory[toolOutput], "deny");
    const xdg = openCodeRuntimeEnvironment(
      { OPENCODE_CONFIG_CONTENT: "{}", HOME: "/home/u", XDG_DATA_HOME: "/data" },
      rules,
    );
    assert.equal(
      JSON.parse(xdg.OPENCODE_CONFIG_CONTENT ?? "null").permission.external_directory[
        "/data/opencode/tool-output/*"
      ],
      "deny",
    );
    // Full access narrows nothing, so the user's config stays as they wrote
    // it, their own denies included.
    const userConfig = JSON.stringify({ permission: { bash: "deny" } });
    const full = openCodeRuntimeEnvironment(
      { OPENCODE_CONFIG_CONTENT: userConfig, HOME: "/home/u" },
      openCodePermissionRules(POLICIES.fullAccess),
    );
    assert.equal(full.OPENCODE_CONFIG_CONTENT, userConfig);
    const bare = { HOME: "/home/u" };
    assert.equal(
      openCodeRuntimeEnvironment(bare, openCodePermissionRules(POLICIES.fullAccess)),
      bare,
    );
    // JSONC it cannot edit stays as the user wrote it; the agents then show it.
    const jsonc = openCodeRuntimeEnvironment({ OPENCODE_CONFIG_CONTENT: "{ x: 1 }" }, rules);
    assert.equal(jsonc.OPENCODE_CONFIG_CONTENT, "{ x: 1 }");
  });
});

describe("OpenCode turn rules with Task children", () => {
  const TASK_DENY = { permission: "task", pattern: "*", action: "deny" } as const;

  it("keeps the turn's rules when the server's children run under them", () => {
    const base = openCodePermissionRules;
    const config = openCodeConfigPermission(base(POLICIES.supervised))?.rules ?? [];
    const rulesFor = makeOpenCodeTurnRules(base, [[...GENERAL_DEFAULTS, ...config, TASK_DENY]]);
    assert.deepEqual(rulesFor(POLICIES.supervised), base(POLICIES.supervised));
    // Nothing is wider than Full access, so its turns never deny Task.
    assert.deepEqual(rulesFor(POLICIES.fullAccess), base(POLICIES.fullAccess));
  });

  it("denies Task when the server's children could run wider than the turn", () => {
    const base = openCodePermissionRules;
    // A server started for Auto-accept edits, then a Supervised turn.
    const edits = makeOpenCodeTurnRules(base, [
      openCodeConfigPermission(base(POLICIES.autoAcceptEdits))?.rules ?? [],
    ]);
    assert.deepEqual(edits(POLICIES.supervised).at(-1), TASK_DENY);
    // A server this adapter did not start (or could not configure).
    const external = makeOpenCodeTurnRules(base, undefined);
    for (const runtimePolicy of [POLICIES.supervised, POLICIES.advisor, POLICIES.granular])
      assert.deepEqual(external(runtimePolicy).at(-1), TASK_DENY);
    assert.deepEqual(external(POLICIES.fullAccess), base(POLICIES.fullAccess));
  });
});

describe("OpenCode agents a Task child runs as", () => {
  const agent = (name: string, permission: PermissionRuleset): Agent => ({
    name,
    mode: "subagent",
    permission,
    options: {},
  });
  const supervised = openCodePermissionRules(POLICIES.supervised);
  const config = openCodeConfigPermission(supervised)?.rules ?? [];

  it.effect("reads each agent's rules from its last catch-all, with the reset's Task deny", () =>
    Effect.gen(function* () {
      const read = yield* openCodeAgentRules(
        Effect.succeed({ data: [agent("general", [...GENERAL_DEFAULTS, ...config])] }),
      );
      // The config starts with `* *`, which shadows the agent's defaults.
      assert.deepEqual(read, [[...config, { permission: "task", pattern: "*", action: "deny" }]]);
      const rulesFor = makeOpenCodeTurnRules(openCodePermissionRules, read);
      assert.deepEqual(rulesFor(POLICIES.supervised), supervised);
    }),
  );

  it.effect("denies Task when OpenCode's own tool-output allow ends the agents' rules", () =>
    Effect.gen(function* () {
      // Round 8, findings 2 and 4: a Task child runs on that allow, so it
      // could read every session's truncated output without an ask. OpenCode
      // appends it unless the config denies that exact folder.
      const toolOutput = {
        permission: "external_directory",
        pattern: "/home/u/.local/share/opencode/tool-output/*",
        action: "allow",
      } as const;
      const read = yield* openCodeAgentRules(
        Effect.succeed({ data: [agent("general", [...GENERAL_DEFAULTS, ...config, toolOutput])] }),
      );
      const rulesFor = makeOpenCodeTurnRules(openCodePermissionRules, read);
      assert.deepEqual(rulesFor(POLICIES.supervised).at(-1), {
        permission: "task",
        pattern: "*",
        action: "deny",
      });
      // The config's deny for that folder stops the append and keeps Task.
      const denied = yield* openCodeAgentRules(
        Effect.succeed({
          data: [
            agent("general", [...GENERAL_DEFAULTS, ...config, { ...toolOutput, action: "deny" }]),
          ],
        }),
      );
      assert.deepEqual(
        makeOpenCodeTurnRules(openCodePermissionRules, denied)(POLICIES.supervised),
        supervised,
      );
      // Any other external_directory allow still counts.
      const other = yield* openCodeAgentRules(
        Effect.succeed({
          data: [agent("general", [...config, { ...toolOutput, pattern: "/home/u/notes/*" }])],
        }),
      );
      assert.deepEqual(
        makeOpenCodeTurnRules(openCodePermissionRules, other)(POLICIES.supervised).at(-1),
        { permission: "task", pattern: "*", action: "deny" },
      );
      // So does the same allow anywhere but last, where only a user's config puts it.
      const notLast = yield* openCodeAgentRules(
        Effect.succeed({
          data: [
            agent("general", [
              ...config,
              toolOutput,
              { permission: "question", pattern: "*", action: "allow" },
            ]),
          ],
        }),
      );
      assert.deepEqual(
        makeOpenCodeTurnRules(openCodePermissionRules, notLast)(POLICIES.supervised).at(-1),
        { permission: "task", pattern: "*", action: "deny" },
      );
    }),
  );

  it.effect("denies Task when an agent's own config grants more than the turn", () =>
    Effect.gen(function* () {
      // agent.general.permission.bash = allow in the user's config comes after the server's.
      const read = yield* openCodeAgentRules(
        Effect.succeed({
          data: [
            agent("general", [
              ...GENERAL_DEFAULTS,
              ...config,
              { permission: "bash", pattern: "*", action: "allow" },
            ]),
          ],
        }),
      );
      const rulesFor = makeOpenCodeTurnRules(openCodePermissionRules, read);
      assert.deepEqual(rulesFor(POLICIES.supervised).at(-1), {
        permission: "task",
        pattern: "*",
        action: "deny",
      });
    }),
  );

  it.effect("reads nothing when an agent names task or the list fails", () =>
    Effect.gen(function* () {
      // An agent with its own task rule keeps the child's stored rules.
      const named = yield* openCodeAgentRules(
        Effect.succeed({
          data: [agent("mine", [...config, { permission: "task", pattern: "*", action: "allow" }])],
        }),
      );
      assert.isUndefined(named);
      assert.isUndefined(yield* openCodeAgentRules(Effect.fail("app.agents 502")));
      assert.isUndefined(yield* openCodeAgentRules(Effect.succeed({})));
      // No agent proves the children are kept within the turn's rules.
      assert.isUndefined(yield* openCodeAgentRules(Effect.succeed({ data: [] })));
    }),
  );
});

describe("OpenCode commands that run as a subtask", () => {
  const TASK_DENY = { permission: "task", pattern: "*", action: "deny" } as const;
  const denied = [...openCodePermissionRules(POLICIES.supervised), TASK_DENY];
  const agents = Effect.succeed({
    data: [
      { name: "build", mode: "primary", permission: [], options: {} },
      { name: "helper", mode: "subagent", permission: [], options: {} },
    ] as ReadonlyArray<Agent>,
  });
  const refusal = (
    command: { name: string; agent?: string; subtask?: boolean },
    options: { agent?: string; rules?: PermissionRuleset; agents?: typeof agents } = {},
  ) =>
    openCodeCommandRefusal({
      command,
      agent: options.agent,
      rules: options.rules ?? denied,
      agents: options.agents ?? agents,
    });

  it.effect("refuses what OpenCode runs as a subtask where the turn denies Task", () =>
    Effect.gen(function* () {
      // OpenCode: (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      assert.include(yield* refusal({ name: "review", subtask: true }), "/review");
      assert.include(yield* refusal({ name: "fix", agent: "helper" }), "/fix");
      assert.include(yield* refusal({ name: "fix" }, { agent: "helper" }), "/fix");
      // An agent list that cannot be read, or that lacks the agent, counts as a subagent.
      assert.isDefined(
        yield* refusal({ name: "fix", agent: "build" }, { agents: Effect.fail("502") as never }),
      );
      assert.isDefined(yield* refusal({ name: "fix", agent: "gone" }));
    }),
  );

  it.effect("sends a command that runs inline, or any command where Task is allowed", () =>
    Effect.gen(function* () {
      assert.isUndefined(yield* refusal({ name: "init", subtask: false, agent: "helper" }));
      assert.isUndefined(yield* refusal({ name: "fix", agent: "build" }));
      // No agent named: OpenCode's default agent is never a subagent.
      assert.isUndefined(yield* refusal({ name: "fix" }));
      assert.isUndefined(
        yield* refusal(
          { name: "review", subtask: true },
          { rules: openCodePermissionRules(POLICIES.supervised) },
        ),
      );
    }),
  );
});

describe("OpenCode history that names Task sessions", () => {
  it("finds a task tool part in any message", () => {
    const tool = (name: string) => ({ type: "tool", tool: name, state: { status: "completed" } });
    assert.isFalse(openCodeNamesTasks([]));
    assert.isFalse(openCodeNamesTasks([{ parts: [{ type: "text" }, tool("bash")] }]));
    assert.isTrue(openCodeNamesTasks([{ parts: [] }, { parts: [tool("task")] }]));
    assert.isTrue(openCodeNamesTasks([{ parts: [tool("Task")] }]));
  });
});

describe("OpenCode server version and the Task reset", () => {
  // Round 9, finding A: from 1.17 on, OpenCode's task tool no longer resets a
  // resumed session's rules, so a task_id resume runs on whatever it stored.
  const supervised = openCodePermissionRules(POLICIES.supervised);
  const contained = [...GENERAL_DEFAULTS, ...(openCodeConfigPermission(supervised)?.rules ?? [])];
  const client = {
    app: {
      agents: async () => ({
        data: [{ name: "general", mode: "subagent", permission: contained, options: {} }],
      }),
    },
  } as unknown as OpencodeClient;
  const turnRules = (version: string | undefined) =>
    openCodeServerTurnRules(
      client,
      { external: false, ...(version === undefined ? {} : { version }) },
      openCodePermissionRules,
    );

  it.effect("keeps Task on a server it started whose task tool resets the child", () =>
    Effect.gen(function* () {
      for (const version of ["1.14.19", "1.15.13", "1.16.2"])
        assert.deepEqual((yield* turnRules(version))(POLICIES.supervised), supervised, version);
    }),
  );

  it.effect("denies Task below Full access on 1.17 or later, or an unknown version", () =>
    Effect.gen(function* () {
      for (const version of ["1.17.0", "1.17.0-beta.1", "1.19.6", "2.0.0", "dev", undefined]) {
        const rulesFor = yield* turnRules(version);
        for (const runtimePolicy of [POLICIES.supervised, POLICIES.auto, POLICIES.advisor])
          assert.deepEqual(
            rulesFor(runtimePolicy).at(-1),
            { permission: "task", pattern: "*", action: "deny" },
            String(version),
          );
        // Nothing is wider than Full access, so it keeps Task.
        assert.deepEqual(
          rulesFor(POLICIES.fullAccess),
          openCodePermissionRules(POLICIES.fullAccess),
          String(version),
        );
      }
    }),
  );
});
