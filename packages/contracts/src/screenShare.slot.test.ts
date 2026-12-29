import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { ScreenShareHostStatus, ScreenShareSessionState } from "./screenShare.ts";

const decodeState = Schema.decodeUnknownSync(ScreenShareSessionState);
const decodeHostStatus = Schema.decodeUnknownSync(ScreenShareHostStatus);

describe("screen share slot arbitration contracts (2090)", () => {
  it("accepts optional arbitrates on host status and remains compatible when absent", () => {
    expect(decodeHostStatus({ enabled: true, supported: true, busy: false })).toEqual({
      enabled: true,
      supported: true,
      busy: false,
    });
    expect(
      decodeHostStatus({ enabled: true, supported: true, busy: true, arbitrates: true }),
    ).toEqual({
      enabled: true,
      supported: true,
      busy: true,
      arbitrates: true,
    });
  });

  it("decodes sealed ended busy detail and single-use takeover token while tolerating future words", () => {
    const token = "AbCdEf0123456789_-xyz123";
    expect(
      decodeState({ phase: "ended", reason: "busy", busy: "viewing", takeOver: token }),
    ).toEqual({
      phase: "ended",
      reason: "busy",
      busy: "viewing",
      takeOver: token,
    });
    expect(decodeState({ phase: "ended", reason: "busy", busy: "later_busy_kind" })).toEqual({
      phase: "ended",
      reason: "busy",
      busy: "later_busy_kind",
    });
  });

  it("rejects malformed takeover tokens and overlong busy words", () => {
    expect(() => decodeState({ phase: "ended", reason: "busy", busy: "x".repeat(41) })).toThrow();
    expect(() =>
      decodeState({ phase: "ended", reason: "busy", busy: "viewing", takeOver: "short" }),
    ).toThrow();
    expect(() =>
      decodeState({
        phase: "ended",
        reason: "busy",
        busy: "viewing",
        takeOver: "bad token with spaces!!",
      }),
    ).toThrow();
  });
});
