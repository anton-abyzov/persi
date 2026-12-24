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
