import { Schema } from "effect";
import { expect, it } from "vite-plus/test";
import {
  ScreenShareSessionState,
  ScreenShareControlState,
  ScreenShareDisplay,
  ScreenShareControlReason,
  ScreenShareEndReason,
} from "./screenShare.ts";

it("old readers discard optional details without losing the session or control reason", () => {
  const oldLive = Schema.Struct({
    phase: Schema.Literal("live"),
    displays: Schema.Array(ScreenShareDisplay),
    displayId: Schema.String,
    endsAt: Schema.Number,
  });
  const oldViewing = Schema.Struct({
    mode: Schema.Literal("viewing"),
    reason: Schema.optionalKey(ScreenShareControlReason),
  });
  const live = { phase: "live", displays: [], displayId: "1", endsAt: 100 };
  const viewing = { mode: "viewing", reason: "unavailable" };
  const next = { ...live, lockScreenWhy: "no_unlock_grant", viewEndsAt: 111, controlEndsAt: 222 };
  const refused = { ...viewing, why: "locked_no_grant" };
  expect(Schema.decodeUnknownSync(ScreenShareSessionState)(next)).toEqual(next);
  expect(Schema.decodeUnknownSync(ScreenShareControlState)(refused)).toEqual(refused);
  expect(Schema.decodeUnknownSync(oldLive)(next)).toEqual(live);
  expect(Schema.decodeUnknownSync(oldViewing)(refused)).toEqual(viewing);
});

it("keeps the old end reason for readers without locked refusal detail", () => {
  const old = Schema.Struct({ phase: Schema.Literal("ended"), reason: ScreenShareEndReason });
  const value = { phase: "ended", reason: "denied", why: "locked_no_grant" };
  expect(Schema.decodeUnknownSync(ScreenShareSessionState)(value)).toEqual(value);
  expect(Schema.decodeUnknownSync(old)(value)).toEqual({ phase: "ended", reason: "denied" });
});
