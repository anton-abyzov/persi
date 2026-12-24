import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import {
  CODEX_FULL_ACCESS_APPROVAL_POLICY,
  codexElicitationTurnWithoutTurnId,
  codexFullAccessFieldlessElicitationResponse,
  codexTurnUsesFullAccessPolicy,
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
  it("lets MCP access prompts reach the app; Codex rejects the other categories", () => {
    // Codex reads `false` as "rejected instead of shown to the user"
    // (codex-rs protocol GranularApprovalConfig). It still asks about a
    // command it flags as dangerous, which "never" forbids: the adapter
    // refuses those itself (see codexTurnUsesFullAccessPolicy).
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

describe("the turns that run under Full access's granular policy", () => {
  it("is a Full access turn without its own policy", () => {
    NodeAssert.equal(codexTurnUsesFullAccessPolicy({ runtimeMode: "full-access" }), true);
  });

  it("is not an advisor's turn, which sends its own never", () => {
    NodeAssert.equal(
      codexTurnUsesFullAccessPolicy({ runtimeMode: "full-access", approvalPolicy: "never" }),
      false,
    );
  });

  it("is no turn in another mode", () => {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const)
      NodeAssert.equal(codexTurnUsesFullAccessPolicy({ runtimeMode }), false);
  });
});

describe("a fieldless MCP prompt in a Full access turn", () => {
  const form = (requestedSchema: unknown, meta?: unknown) =>
    ({
      threadId: "thread",
      turnId: "turn",
      serverName: "github",
      mode: "form",
      message: 'Allow the github MCP server to run tool "create_issue"?',
      ...(meta === undefined ? {} : { _meta: meta }),
      requestedSchema,
    }) as unknown as Parameters<typeof codexFullAccessFieldlessElicitationResponse>[0];

  it("is accepted with empty content, as Codex itself did under never", () => {
    NodeAssert.deepStrictEqual(
      codexFullAccessFieldlessElicitationResponse(
        form({ type: "object", properties: {} }, { codex_approval_kind: "mcp_tool_call" }),
      ),
      { action: "accept", content: {} },
    );
  });

  it("is never a form with a field, a required key, a schema it cannot read, or a link", () => {
    for (const payload of [
      form({ type: "object", properties: { allow: { type: "boolean" } } }),
      form({ type: "object", properties: {}, required: ["allow"] }),
      form(null),
      form("object"),
      form({ type: "object" }),
      form([]),
      {
        threadId: "thread",
        turnId: "turn",
        serverName: "github",
        mode: "url",
        message: "Sign in",
        url: "https://example.com",
        elicitationId: "link",
      } as unknown as Parameters<typeof codexFullAccessFieldlessElicitationResponse>[0],
    ])
      NodeAssert.equal(codexFullAccessFieldlessElicitationResponse(payload), undefined);
  });
});
