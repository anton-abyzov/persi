import * as NodeAssert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { captureShots } from "./capture-shots.mjs";

function fixture() {
  const stop = new AbortController();
  const calls = [];
  const pending = { scope: "private-project", shots: ["overview"] };
  const session = {
    scope: pending.scope,
    authorizedShots: ["overview", "details"],
    expiresAt: Date.now() + 60_000,
    signal: stop.signal,
    readPending: () => pending,
    capture: (shot) => calls.push(shot),
    revoke: () => calls.push("revoked"),
  };
  return { session, calls, stop, pending };
}

test("collects an authorized follow-up during the first take, then closes once", async () => {
  const { session, pending, calls } = fixture();
  session.expiresAt = Date.now() + 30 * 86_400_000;
  session.capture = async (shot) => {
    calls.push(shot);
    pending.shots.push("details");
  };
  NodeAssert.deepEqual(await captureShots(session), ["overview", "details"]);
  NodeAssert.deepEqual(calls, ["overview", "details", "revoked"]);
});

test("does not wait for more work or acquire a replacement when idle", async () => {
  const { session, calls, pending } = fixture();
  pending.shots = [];
  await captureShots(session);
  NodeAssert.deepEqual(calls, ["revoked"]);
});

test.each([
  ["null snapshot", null],
  ["missing scope", { shots: ["overview"] }],
  ["non-array list", { scope: "private-project", shots: "overview" }],
  ["invalid ID", { scope: "private-project", shots: ["overview", 42] }],
  ["sparse list", { scope: "private-project", shots: Array(1).concat("details") }],
])(
  "rejects a malformed pending shot list (%s) before capture and revokes once",
  async (_, value) => {
    const { session, calls } = fixture();
    session.readPending = () => value;
    await NodeAssert.rejects(captureShots(session), /Invalid pending shot list/);
    NodeAssert.deepEqual(calls, ["revoked"]);
  },
);

test("a simultaneous Stop takes priority over a malformed pending list", async () => {
  const { session, calls, stop } = fixture();
  session.readPending = () => {
    stop.abort(new Error("Stopped"));
    return null;
  };
  await NodeAssert.rejects(captureShots(session), /Stopped/);
  NodeAssert.deepEqual(calls, ["revoked"]);
});

test("rejects an invalid authorized shot list before reading pending shots", async () => {
  const { session, calls } = fixture();
  session.authorizedShots = Array(1);
  session.readPending = () => calls.push("read");
  await NodeAssert.rejects(captureShots(session), /Invalid authorized shot list/);
  NodeAssert.deepEqual(calls, ["revoked"]);
});

test("keeps the pending list error if cleanup fails after a valid take", async () => {
  const { session, calls, pending } = fixture();
  const failed = new Error("Revoke failed");
  session.readPending = () =>
    calls.length === 0 ? pending : { scope: session.scope, shots: null };
  session.revoke = () => {
    calls.push("revoked");
    throw failed;
  };
  await NodeAssert.rejects(captureShots(session), (error) => {
    NodeAssert.ok(error instanceof AggregateError);
    NodeAssert.match(error.errors[0].message, /Invalid pending shot list/);
    NodeAssert.equal(error.errors[1], failed);
    return true;
  });
  NodeAssert.deepEqual(calls, ["overview", "revoked"]);
});

test.each(["scope", "shot"])(
  "stops on changed %s even when the old list was mutated",
  async (change) => {
    const { session, pending, calls } = fixture();
    session.capture = (shot) => {
      calls.push(shot);
      session.authorizedShots.push("private");
      if (change === "scope") pending.scope = "other";
      else pending.shots.push("private");
    };
    await NodeAssert.rejects(captureShots(session), /scope changed/);
    NodeAssert.deepEqual(calls, ["overview", "revoked"]);
  },
);

test("Stop during a stalled take triggers revocation immediately", async () => {
  const { session, stop, calls } = fixture();
  session.capture = (_, signal) => {
    stop.abort(new Error("Stopped"));
    NodeAssert.equal(signal.aborted, true);
    return new Promise(() => {});
  };
  await NodeAssert.rejects(captureShots(session), /Stopped/);
  NodeAssert.deepEqual(calls, ["revoked"]);
});

test("expiry interrupts an unfinished snapshot even when it ignores abort", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ now: 1_000 });
  onTestFinished(() => vi.useRealTimers());
  const { session, calls } = fixture();
  session.readPending = () => new Promise(() => {});
  const result = captureShots(session);
  vi.advanceTimersByTime(60_000);
  await NodeAssert.rejects(result, /deadline/);
  NodeAssert.deepEqual(calls, ["revoked"]);
});

test("does not start expired work and cleans up recorder failures", async () => {
  for (const expired of [true, false]) {
    const { session, calls } = fixture();
    if (expired) session.expiresAt = Date.now() - 1;
    session.capture = () => {
      throw new Error("Recorder failed");
    };
    await NodeAssert.rejects(captureShots(session), expired ? /expired/ : /Recorder failed/);
    NodeAssert.deepEqual(calls, ["revoked"]);
  }
});

test("reports a failed revocation instead of claiming success", async () => {
  const { session } = fixture();
  session.revoke = () => {
    throw new Error("Revoke failed");
  };
  await NodeAssert.rejects(captureShots(session), /Revoke failed/);
});

test("reports both Stop and failed revocation without waiting for a late take", async () => {
  const { session, stop, calls, pending } = fixture();
  const late = Promise.withResolvers();
  const stopped = new Error("Stopped");
  const failed = new Error("Could not verify revocation");
  pending.shots.push("details");
  session.capture = (shot) => {
    calls.push(shot);
    stop.abort(stopped);
    return late.promise;
  };
  session.revoke = () => {
    calls.push("revoked");
    throw failed;
  };
  await NodeAssert.rejects(captureShots(session), (error) => {
    NodeAssert.ok(error instanceof AggregateError);
    NodeAssert.deepEqual(error.errors, [stopped, failed]);
    return true;
  });
  late.resolve();
  await late.promise;
  NodeAssert.deepEqual(calls, ["overview", "revoked"]);
});
