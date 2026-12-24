/**
 * A recording's `turn/start` approval policy against the one sent: Full access
 * sends "never", so a recording still tells "never" from a granular policy.
 */
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as CodexClient from "./client.ts";
import * as CodexReplay from "./replay.ts";

const GRANULAR = {
  granular: {
    mcp_elicitations: true,
    request_permissions: false,
    rules: false,
    sandbox_approval: false,
    skill_approval: false,
  },
} as const;

const turnStartParams = (approvalPolicy: "never" | typeof GRANULAR) => ({
  threadId: "replay-thread",
  input: [{ type: "text" as const, text: "hello", text_elements: [] }],
  approvalPolicy,
});

/** Sends one `turn/start` against a recording of `recorded`; returns the replay's verdict. */
const replayTurnStart = (recorded: "never" | typeof GRANULAR, sent: "never" | typeof GRANULAR) =>
  Effect.gen(function* () {
    const driver = yield* CodexReplay.makeReplayDriver({
      provider: "codex",
      protocol: "codex.app-server",
      version: "0.180.0",
      scenario: "approval-policy",
      entries: [
        {
          type: "expect_outbound",
          frame: { id: 1, method: "turn/start", params: turnStartParams(recorded) },
        },
        {
          type: "emit_inbound",
          frame: {
            id: 1,
            result: {
              turn: {
                id: "replay-turn",
                items: [],
                itemsView: "notLoaded",
                status: "inProgress",
                error: null,
                startedAt: 1782622440,
                completedAt: null,
                durationMs: null,
              },
            },
          },
        },
      ],
    });
    const context = yield* Layer.build(CodexReplay.layerReplayWithDriver(driver));
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(context),
    );
    const replayFailed: Effect.Effect<void> = Effect.gen(function* () {
      if ((yield* Ref.get(driver.state)).failure !== null) return;
      yield* Effect.yieldNow;
      return yield* replayFailed;
    });
    yield* Effect.raceFirst(
      client.request("turn/start", turnStartParams(sent)).pipe(Effect.ignore),
      replayFailed,
    );
    return (yield* Ref.get(driver.state)).failure?._tag ?? "matched";
  }).pipe(Effect.scoped);

describe("replayed turn/start approval policy", () => {
  it.effect("matches a recording made with never", () =>
    Effect.gen(function* () {
      assert.equal(yield* replayTurnStart("never", "never"), "matched");
    }),
  );

  it.effect("does not let a granular policy stand in for never", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* replayTurnStart("never", GRANULAR),
        "CodexAppServerReplayFrameMismatchError",
      );
    }),
  );

  it.effect("does not let never stand in for a granular policy", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* replayTurnStart(GRANULAR, "never"),
        "CodexAppServerReplayFrameMismatchError",
      );
    }),
  );
});
