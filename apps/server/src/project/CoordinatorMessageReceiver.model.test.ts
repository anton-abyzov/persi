/** The model a delivered message's turn runs on (1997). */
import { describe, expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderInstanceId,
  type ThreadId,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import {
  COORDINATOR,
  LINUX,
  callerFrom,
  request,
  deliver,
  settle,
  run,
} from "./CoordinatorMessageReceiver.testkit.ts";

describe("CoordinatorMessageReceiver picks the coordinator's model (1997)", () => {
  it.effect("starts the coordinator's turn on the model its next turn would pick", () =>
    run((receiver, harness) =>
      Effect.gen(function* () {
        const daily: ModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const asked: Array<ThreadId | null> = [];
        harness.nextTurnModel = (threadId) => {
          asked.push(threadId);
          return daily;
        };
        yield* deliver(receiver, callerFrom(LINUX), request());
        expect(yield* settle).toBe(1);
        expect(asked).toEqual([COORDINATOR]);
        expect(harness.sends[0]!.modelSelection).toEqual(daily);
      }),
    ),
  );

  it.effect("names no model when the coordinator's next turn picks none", () =>
    run((receiver, harness) =>
      Effect.gen(function* () {
        harness.nextTurnModel = () => undefined;
        yield* deliver(receiver, callerFrom(LINUX), request());
        expect(yield* settle).toBe(1);
        expect("modelSelection" in harness.sends[0]!).toBe(false);
      }),
    ),
  );
});
