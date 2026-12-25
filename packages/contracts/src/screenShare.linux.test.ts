import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  ScreenShareHostInbound,
  ScreenShareHostOutbound,
  ScreenShareSessionState,
  screenShareHostPlatformOf,
} from "./screenShare.ts";

const decodeState = Schema.decodeUnknownSync(ScreenShareSessionState);
const live = {
  phase: "live",
  displays: [{ id: "1", label: "Display", primary: true }],
  displayId: "1",
  endsAt: 1_000,
};

describe("a Linux host (2018)", () => {
  it("reads a live state from a machine that names a later system, reason or failure", () => {
    const later = {
      ...live,
      platform: "later",
      lockScreen: { state: "still_locked", picture: true, failure: "later_reason" },
    };
    expect(decodeState(later)).toEqual(later);
    expect(decodeState({ phase: "locked", block: "later_reason" }).phase).toBe("locked");
    expect(screenShareHostPlatformOf("later")).toBeNull();
    // Only Macs hosted before a machine named its system.
    expect(screenShareHostPlatformOf(undefined)).toBe("darwin");
  });

  it("bounds what a machine may send", () => {
    expect(() => decodeState({ ...live, platform: "x".repeat(17) })).toThrow();
    expect(() => decodeState({ phase: "locked", block: "x".repeat(41) })).toThrow();
  });

  it("takes only a nonce and a signature of their exact length", () => {
    const inbound = Schema.is(ScreenShareHostInbound);
    const outbound = Schema.is(ScreenShareHostOutbound);
    expect(outbound({ t: "system_hello", v: 1 })).toBe(true);
    expect(outbound({ t: "system_hello", v: 2 })).toBe(false);
    expect(inbound({ t: "challenge", nonce: "a".repeat(43) })).toBe(true);
    expect(inbound({ t: "challenge", nonce: "a".repeat(44) })).toBe(false);
    expect(outbound({ t: "system_proof", sig: "a".repeat(86) })).toBe(true);
    expect(outbound({ t: "system_proof", sig: `${"a".repeat(86)}\n` })).toBe(false);
    expect(outbound({ t: "system_proof", sig: `${"a".repeat(84)}==` })).toBe(false);
  });
});
