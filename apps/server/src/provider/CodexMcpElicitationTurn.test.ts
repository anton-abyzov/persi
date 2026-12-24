import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import {
  CODEX_FULL_ACCESS_APPROVAL_POLICY,
  codexElicitationTurnWithoutTurnId,
} from "./CodexMcpElicitation.ts";

interface Turn {
  readonly name: string;
  readonly providerThread: { readonly nativeThreadRef?: { readonly nativeId: string } | null };
}

const turn = (name: string, nativeThreadId: string): Turn => ({
  name,
  providerThread: { nativeThreadRef: { nativeId: nativeThreadId } },
});

describe("the turn an MCP prompt without a turn id belongs to", () => {
  const rootTurn = turn("root", "root-thread");
  const childTurn = turn("child", "child-thread");
  const subagents = new Map([
    ["child-thread", { parentContext: rootTurn }],
    ["grandchild-thread", { parentContext: childTurn }],
  ]);

  it("is the thread's own active turn", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("child-thread", [rootTurn, childTurn], subagents),
      childTurn,
    );
  });

  it("is the parent thread's active turn for a subagent thread with none", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("child-thread", [rootTurn], subagents),
      rootTurn,
    );
  });

  it("walks up through a nested subagent to the first ancestor with an active turn", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("grandchild-thread", [rootTurn], subagents),
      rootTurn,
    );
  });

  it("is none when no thread in the chain has an active turn", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("child-thread", new Array<Turn>(), subagents),
      undefined,
    );
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("unknown-thread", [rootTurn], subagents),
      undefined,
    );
  });

  it("stops on a subagent map that loops", () => {
    const looped = new Map([
      ["a-thread", { parentContext: turn("a", "b-thread") }],
      ["b-thread", { parentContext: turn("b", "a-thread") }],
    ]);
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("a-thread", new Array<Turn>(), looped),
      undefined,
    );
  });
});

describe("Codex Full access approval policy", () => {
  it("lets only MCP access prompts reach the app; Codex refuses every other category", () => {
    // Codex reads `false` as "rejected instead of shown to the user", as with
    // "never" (codex-rs protocol GranularApprovalConfig).
    NodeAssert.deepStrictEqual(CODEX_FULL_ACCESS_APPROVAL_POLICY, {
      granular: {
        mcp_elicitations: true,
        request_permissions: false,
        rules: false,
        sandbox_approval: false,
        skill_approval: false,
      },
    });
  });
});
