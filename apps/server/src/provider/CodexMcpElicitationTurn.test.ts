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
  readonly subagent: { readonly parent: string } | null;
  readonly input: { readonly runtimePolicy: { readonly runtimeMode: string } };
}

const turn = (
  name: string,
  nativeThreadId: string,
  options: { readonly runtimeMode?: string; readonly subagentOf?: string } = {},
): Turn => ({
  name,
  providerThread: { nativeThreadRef: { nativeId: nativeThreadId } },
  subagent: options.subagentOf === undefined ? null : { parent: options.subagentOf },
  input: { runtimePolicy: { runtimeMode: options.runtimeMode ?? "approval-required" } },
});

describe("the turn an MCP prompt without a turn id belongs to", () => {
  const rootTurn = turn("root", "root-thread");

  it("is the thread's own active root turn", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("root-thread", [turn("other", "other-thread"), rootTurn]),
      rootTurn,
    );
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"])
      NodeAssert.notEqual(
        codexElicitationTurnWithoutTurnId("root-thread", [
          turn("root", "root-thread", { runtimeMode }),
        ]),
        undefined,
        runtimeMode,
      );
  });

  it("is never a parent's turn for a subagent thread, working or not", () => {
    // A parent turn may run in another mode or for another owner (2026 review rounds 2 and 3).
    NodeAssert.equal(codexElicitationTurnWithoutTurnId("child-thread", [rootTurn]), undefined);
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("child-thread", [
        rootTurn,
        turn("child", "child-thread", { subagentOf: "root-thread" }),
      ]),
      undefined,
    );
  });

  it("is never a Full access turn, which Codex does not ask under never", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("root-thread", [
        turn("root", "root-thread", { runtimeMode: "full-access" }),
      ]),
      undefined,
    );
  });

  it("is none when the thread has no active turn", () => {
    NodeAssert.equal(
      codexElicitationTurnWithoutTurnId("root-thread", new Array<Turn>()),
      undefined,
    );
    NodeAssert.equal(codexElicitationTurnWithoutTurnId("unknown-thread", [rootTurn]), undefined);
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
