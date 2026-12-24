import * as NodeAssert from "node:assert/strict";

import * as Effect from "effect/Effect";
import { describe, it } from "vite-plus/test";

import {
  awaitCodexElicitationTurn,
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
  const live = { status: "running" } as const;
  const subagents = new Map([
    ["child-thread", { parentContext: rootTurn, task: live }],
    ["grandchild-thread", { parentContext: childTurn, task: live }],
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

  it("never reaches a parent's turn from a subagent that is no longer working", () => {
    // A finished or idle subagent's MCP server can still ask; the parent's
    // later turn (perhaps in Full access) must not answer for it (2026 review round 2).
    for (const status of ["idle", "completed", "failed", "cancelled", "interrupted"] as const) {
      const ended = new Map([["child-thread", { parentContext: rootTurn, task: { status } }]]);
      NodeAssert.equal(
        codexElicitationTurnWithoutTurnId("child-thread", [rootTurn], ended),
        undefined,
        status,
      );
    }
    for (const status of ["pending", "running", "waiting"] as const) {
      const working = new Map([["child-thread", { parentContext: rootTurn, task: { status } }]]);
      NodeAssert.equal(
        codexElicitationTurnWithoutTurnId("child-thread", [rootTurn], working),
        rootTurn,
        status,
      );
    }
    // An ended subagent in the middle of the chain stops the walk too.
    const midEnded = new Map([
      ["child-thread", { parentContext: rootTurn, task: { status: "completed" as const } }],
      ["grandchild-thread", { parentContext: childTurn, task: live }],
    ]);
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("grandchild-thread", [rootTurn], midEnded),
      undefined,
    );
  });

  it("stops on a subagent map that loops", () => {
    const looped = new Map([
      ["a-thread", { parentContext: turn("a", "b-thread"), task: live }],
      ["b-thread", { parentContext: turn("b", "a-thread"), task: live }],
    ]);
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("a-thread", new Array<Turn>(), looped),
      undefined,
    );
  });
});

describe("waiting for the turn of a prompt without a turn id", () => {
  /** A turn found on the `foundOn`th look (never when undefined), and how often it looked. */
  const lookups = (foundOn: number | undefined) => {
    let looks = 0;
    const find = Effect.sync(() => {
      looks += 1;
      return foundOn !== undefined && looks >= foundOn ? "turn" : undefined;
    });
    return { find, looks: () => looks };
  };

  it("waits while the thread's turn is starting", async () => {
    const turn = lookups(3);
    NodeAssert.equal(
      await Effect.runPromise(awaitCodexElicitationTurn(turn.find, Effect.succeed(true))),
      "turn",
    );
    NodeAssert.equal(turn.looks(), 3);
  });

  it("does not wait when no turn is starting", async () => {
    const turn = lookups(3);
    NodeAssert.equal(
      await Effect.runPromise(awaitCodexElicitationTurn(turn.find, Effect.succeed(false))),
      undefined,
    );
    NodeAssert.equal(turn.looks(), 1);
  });

  it("gives up after a bounded number of looks", async () => {
    const turn = lookups(undefined);
    NodeAssert.equal(
      await Effect.runPromise(awaitCodexElicitationTurn(turn.find, Effect.succeed(true), 5)),
      undefined,
    );
    NodeAssert.equal(turn.looks(), 6);
  });
});
