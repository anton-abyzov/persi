import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
} from "@specweave-studio/contracts";
import { executeEnvironmentHttpRequest } from "@specweave-studio/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));

import {
  accountJoinFailureMessage,
  allowWorkersFailureMessage,
  fleetAddFailureMessage,
} from "./fleet";

const failureOf = (error: Error) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      executeEnvironmentHttpRequest(
        "http://server/api/studio/fleet/machines",
        1000,
        Effect.fail(error),
      ),
    );
    if (!Exit.isFailure(exit)) throw new Error("expected a failure");
    return exit.cause;
  });

describe("fleetAddFailureMessage", () => {
  it.effect("keeps the server's words through the request layer", () =>
    Effect.gen(function* () {
      const message = "This line was made for a different main machine, so it no longer works.";
      const cause = yield* failureOf(new EnvironmentHttpBadRequestError({ message }));
      expect(fleetAddFailureMessage(cause)).toBe(message);
    }),
  );

  it.effect("falls back only when the server said nothing", () =>
    Effect.gen(function* () {
      const cause = yield* failureOf(new TypeError("network down"));
      expect(fleetAddFailureMessage(cause)).toBe(
        "Could not add this machine. Refresh, then retry.",
      );
    }),
  );
});

describe("allowWorkersFailureMessage", () => {
  it.effect("keeps the server's words, such as how long to wait, and falls back without any", () =>
    Effect.gen(function* () {
      const message = "Wait a minute before allowing workers on this machine again.";
      const refused = yield* failureOf(new EnvironmentHttpBadRequestError({ message }));
      expect(allowWorkersFailureMessage(refused)).toBe(message);
      const silent = yield* failureOf(new TypeError("network down"));
      expect(allowWorkersFailureMessage(silent)).toBe(
        "Could not allow workers on this machine. Refresh, then retry.",
      );
    }),
  );
});

describe("accountJoinFailureMessage", () => {
  it.effect("says to update a machine whose older build refuses every Connect sign-in", () =>
    Effect.gen(function* () {
      const message =
        "Only a sign-in through this machine's own SpecWithCode Connect account can add a machine this way. Use Join one of your machines on the other machine, then Add a machine here.";
      const cause = yield* failureOf(new EnvironmentHttpForbiddenError({ message }));
      expect(accountJoinFailureMessage(cause, "M4", true)).toBe(
        "M4 runs an older Persi that cannot do this yet. Update Persi on M4, then choose Allow again.",
      );
      // Not through Connect, the refusal is meant: keep that machine's words.
      expect(accountJoinFailureMessage(cause, "M4")).toBe(message);
    }),
  );

  it.effect("keeps the words of a current build that refuses a Connect sign-in", () =>
    Effect.gen(function* () {
      const message =
        "Only the desktop app signed in to this machine's own Persi account can add a machine this way. Sign in to Persi with the same account on both machines, then choose Allow again.";
      const cause = yield* failureOf(new EnvironmentHttpForbiddenError({ message }));
      expect(accountJoinFailureMessage(cause, "M4", true)).toBe(message);
    }),
  );

  it.effect("says a retry is safe and where to tidy up when the machine never answered", () =>
    Effect.gen(function* () {
      const said = accountJoinFailureMessage(yield* failureOf(new TypeError("timed out")), "M4");
      expect(said).toContain("M4 did not answer in time.");
      expect(said).toContain("a retry is safe if it added this machine anyway");
      expect(said).toContain("Settings > Machines > Authorized clients on this machine");
    }),
  );
});
