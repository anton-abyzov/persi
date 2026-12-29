import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { PermissionRuleset } from "@opencode-ai/sdk/v2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { openCodePermissionRules } from "./OpenCodeAdapterV2.ts";
import { openCodeSessionLowering, openCodeSessionTier } from "./OpenCodeSessionMode.ts";

type Mode = ProviderAdapterV2RuntimePolicy["runtimeMode"];
type Rule = PermissionRuleset[number];

const policy = (runtimeMode: Mode, override: Partial<ProviderAdapterV2RuntimePolicy> = {}) =>
  ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    ...override,
  });

const READ_ONLY = {
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", networkAccess: false },
} as const;
// The advisor's policy (RuntimePolicy.ts): read-only, reads outside the workspace.
const ADVISOR = {
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
} as const;

/** The turns the adapter makes, each with the rules it writes. */
const TURNS = {
  "full-access": policy("full-access"),
  "auto-accept-edits": policy("auto-accept-edits"),
  auto: policy("auto"),
  "approval-required": policy("approval-required"),
  "read-only": policy("approval-required", READ_ONLY),
  advisor: policy("full-access", ADVISOR),
} as const;
type Turn = keyof typeof TURNS;
const rulesOf = (turn: Turn) => openCodePermissionRules(TURNS[turn]);

const lowered = (session: PermissionRuleset | undefined, turn: Turn) =>
  openCodeSessionLowering({
    sessionRules: session,
    turnRules: rulesOf(turn),
    runtimeMode: TURNS[turn].runtimeMode,
  });

const rule = (permission: string, pattern: string, action: Rule["action"]): Rule => ({
  permission,
  pattern,
  action,
});

/** Every `permission` ruleset in the recorded OpenCode 1.14.39 transcript. */
const transcriptRules = Effect.fn("transcriptRules")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(
    yield* path.fromFileUrl(
      new URL("../testkit/fixtures/opencode_subagent/opencode_transcript.ndjson", import.meta.url),
    ),
  );
  const found: Array<PermissionRuleset> = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "permission" && Array.isArray(child)) found.push(child as PermissionRuleset);
      else visit(child);
    }
  };
  for (const line of text.split("\n")) if (line.trim().length > 0) visit(JSON.parse(line));
  return found as ReadonlyArray<PermissionRuleset>;
});

describe("OpenCode 1.x rules: a raise or the same mode keeps the session", () => {
  const keeps: ReadonlyArray<readonly [Turn, Turn]> = [
    ["full-access", "full-access"],
    ["auto-accept-edits", "auto-accept-edits"],
    ["auto", "auto"],
    ["approval-required", "approval-required"],
    ["read-only", "read-only"],
    ["advisor", "advisor"],
    ["approval-required", "full-access"],
    ["approval-required", "auto-accept-edits"],
    ["approval-required", "auto"],
    ["auto", "approval-required"],
    ["auto", "auto-accept-edits"],
    ["auto", "full-access"],
    ["auto-accept-edits", "full-access"],
    ["read-only", "approval-required"],
    ["read-only", "auto"],
    ["read-only", "auto-accept-edits"],
    ["read-only", "full-access"],
    ["advisor", "full-access"],
  ];
  for (const [held, next] of keeps) {
    it(`keeps a ${held} session for a ${next} turn`, () => {
      assert.isNull(lowered(rulesOf(held), next));
    });
  }
});

describe("OpenCode 1.x rules: a narrower turn replaces the session", () => {
  const lowers: ReadonlyArray<readonly [Turn, Turn]> = [
    ["full-access", "auto-accept-edits"],
    ["full-access", "auto"],
    ["full-access", "approval-required"],
    ["full-access", "read-only"],
    ["full-access", "advisor"],
    ["auto-accept-edits", "auto"],
    ["auto-accept-edits", "approval-required"],
    ["auto-accept-edits", "read-only"],
    // Supervised asks where a read-only turn denies.
    ["approval-required", "read-only"],
    ["auto", "read-only"],
    ["approval-required", "advisor"],
    // The advisor reads outside the workspace without asking; Supervised asks.
    ["advisor", "approval-required"],
  ];
  for (const [held, next] of lowers) {
    it(`replaces a ${held} session for a ${next} turn`, () => {
      assert.isNotNull(lowered(rulesOf(held), next));
    });
  }
});

describe("OpenCode 1.x rules: edge rulesets against a Supervised turn", () => {
  const supervised = rulesOf("approval-required");
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly session: PermissionRuleset | undefined;
    readonly lowers: boolean;
  }> = [
    { name: "absent rules (the build agent allows)", session: undefined, lowers: true },
    { name: "empty rules", session: [], lowers: true },
    { name: "deny only", session: [rule("*", "*", "deny")], lowers: false },
    { name: "ask only", session: [rule("*", "*", "ask")], lowers: false },
    { name: "partial: task deny only", session: [rule("task", "*", "deny")], lowers: true },
    { name: "partial: doom_loop ask only", session: [rule("doom_loop", "*", "ask")], lowers: true },
    { name: "partial: read allow only", session: [rule("read", "*", "allow")], lowers: true },
    {
      name: "an allow a later catch-all deny overrides",
      session: [rule("bash", "*", "allow"), ...supervised],
      lowers: false,
    },
    {
      name: "an allow after the Supervised rules",
      session: [...supervised, rule("bash", "*", "allow")],
      lowers: true,
    },
    {
      name: "an allow a later ask overrides",
      session: [...supervised, rule("bash", "*", "allow"), rule("bash", "*", "ask")],
      lowers: false,
    },
    {
      name: "Full access then Supervised rules appended (session.update merges)",
      session: [...rulesOf("full-access"), ...supervised],
      lowers: false,
    },
    {
      name: "Supervised then Full access rules appended",
      session: [...supervised, ...rulesOf("full-access")],
      lowers: true,
    },
    {
      name: ".env reads without the .env asks",
      session: [rule("*", "*", "ask"), rule("read", "*", "allow")],
      lowers: true,
    },
    {
      name: "read * allow ordered after the .env asks",
      session: [...supervised, rule("read", "*", "allow")],
      lowers: true,
    },
    {
      name: ".env.production read allowed",
      session: [...supervised, rule("read", "*.env.production", "allow")],
      lowers: true,
    },
    {
      name: ".env.example read denied: narrower",
      session: [...supervised, rule("read", "*.env.example", "deny")],
      lowers: false,
    },
    {
      name: "external_directory allowed for one folder",
      session: [...supervised, rule("external_directory", "/elsewhere/*", "allow")],
      lowers: true,
    },
    {
      name: "external_directory asked",
      session: [...supervised, rule("external_directory", "*", "ask")],
      lowers: false,
    },
    {
      name: "one bash command allowed",
      session: [...supervised, rule("bash", "git status *", "allow")],
      lowers: true,
    },
    {
      name: "an unknown tool allowed by name",
      session: [...supervised, rule("mcp_github_*", "*", "allow")],
      lowers: true,
    },
  ];
  for (const { name, session, lowers } of cases) {
    it(`${lowers ? "replaces" : "keeps"} a session with ${name}`, () => {
      assert.equal(lowered(session, "approval-required") !== null, lowers);
    });
  }

  it.effect("replaces a session the recorded OpenCode 1.14.39 transcript holds", () =>
    Effect.gen(function* () {
      const recorded = yield* transcriptRules();
      assert.isAbove(recorded.length, 0);
      for (const held of recorded) {
        assert.isNotNull(lowered(held, "approval-required"), JSON.stringify(held));
        assert.isNull(lowered(held, "full-access"), JSON.stringify(held));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("replaces an asking session for a read-only turn that denies", () => {
    assert.isNotNull(lowered([rule("*", "*", "ask")], "read-only"));
    assert.isNull(lowered([rule("*", "*", "deny")], "read-only"));
  });
});

describe("OpenCode 1.x rules: a session allow that overlaps a turn's exception", () => {
  // Each allow is wider only on inputs that also match the turn's `.env`
  // asks or denies, e.g. `.env.local~` or `config/.env.d/settings`.
  const cases: ReadonlyArray<readonly [Turn, string]> = [
    ["approval-required", "*~"],
    ["approval-required", "*_bak"],
    ["approval-required", "config/*/settings"],
    ["read-only", "*q"],
  ];
  for (const [turn, pattern] of cases) {
    it(`replaces a ${turn} session that also allows reading ${pattern}`, () => {
      assert.isNotNull(lowered([...rulesOf(turn), rule("read", pattern, "allow")], turn));
    });
  }
});

describe("OpenCode 1.x rules: the tier a notice names", () => {
  const tiers: ReadonlyArray<readonly [string, PermissionRuleset | undefined, string]> = [
    ["Full access rules", rulesOf("full-access"), "full-access"],
    ["Auto-accept edits rules", rulesOf("auto-accept-edits"), "auto-accept-edits"],
    ["Auto rules", rulesOf("auto"), "approval-required"],
    ["Supervised rules", rulesOf("approval-required"), "approval-required"],
    ["read-only rules", rulesOf("read-only"), "approval-required"],
    ["the advisor's rules", rulesOf("advisor"), "approval-required"],
    ["absent rules", undefined, "full-access"],
    ["a partial ruleset", [rule("task", "*", "deny")], "full-access"],
    ["bash allowed", [rule("*", "*", "ask"), rule("bash", "*", "allow")], "full-access"],
    [
      "bash allowed, then asked",
      [...rulesOf("approval-required"), rule("bash", "*", "allow"), rule("bash", "*", "ask")],
      "approval-required",
    ],
    [
      "edits allowed outside the workspace",
      [
        rule("*", "*", "deny"),
        rule("edit", "*", "allow"),
        rule("external_directory", "*", "allow"),
      ],
      "full-access",
    ],
    [
      "edits allowed in the workspace",
      [rule("*", "*", "deny"), rule("edit", "*", "allow")],
      "auto-accept-edits",
    ],
    // Last match wins: the catch-all deny now comes last.
    [
      "Auto-accept edits rules reversed",
      rulesOf("auto-accept-edits").toReversed(),
      "approval-required",
    ],
  ];
  for (const [name, held, tier] of tiers) {
    it(`names ${name} ${tier}`, () => {
      assert.equal(openCodeSessionTier(held), tier);
    });
  }
});
