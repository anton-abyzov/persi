import { describe, expect, it } from "vite-plus/test";

import { isValidSecretName } from "../auth/ServerSecretStore.ts";
import { CLOUD_REPLAY_MARKER_PREFIXES } from "./CloudLink.ts";
import {
  isHashedReplayMarkerFile,
  legacyReplayMarkerName,
  replayMarkerName,
} from "./cloudReplayMarkers.ts";

describe("replayMarkerName", () => {
  it("keeps a hostile proof value inside the secrets folder", () => {
    for (const value of ["../../x", "a/b", "a\\b", "..", "nul\u0000"]) {
      const name = replayMarkerName("cloud-health-jti-", value);
      expect(isValidSecretName(name)).toBe(true);
      expect(name).toMatch(/^cloud-health-jti-[0-9a-f]{64}$/u);
    }
  });

  it("maps one value to one name, so a replayed proof meets its own marker", () => {
    expect(replayMarkerName("cloud-mint-nonce-", "n-1")).toBe(
      replayMarkerName("cloud-mint-nonce-", "n-1"),
    );
    expect(replayMarkerName("cloud-mint-nonce-", "n-1")).not.toBe(
      replayMarkerName("cloud-mint-nonce-", "n-2"),
    );
  });
});

describe("isHashedReplayMarkerFile", () => {
  it("knows every hashed marker file and nothing that only looks like one", () => {
    for (const prefix of CLOUD_REPLAY_MARKER_PREFIXES) {
      const name = replayMarkerName(prefix, "n-1");
      expect(isHashedReplayMarkerFile(`${name}.bin`)).toBe(true);
      expect(isHashedReplayMarkerFile(name)).toBe(false);
      expect(isHashedReplayMarkerFile(`${name}0.bin`)).toBe(false);
      expect(isHashedReplayMarkerFile(`${name}.bin.0000.tmp`)).toBe(false);
      expect(isHashedReplayMarkerFile(`${prefix}a1b2-c3.bin`)).toBe(false);
    }
    expect(isHashedReplayMarkerFile("cloud-mint-ed25519-public-key.bin")).toBe(false);
  });
});

describe("legacyReplayMarkerName", () => {
  it("names the plain marker an earlier build wrote, only when that was a valid name", () => {
    expect(legacyReplayMarkerName("cloud-mint-jti-", "a1b2-c3")).toBe("cloud-mint-jti-a1b2-c3");
    for (const value of ["../x", "a/b", "a\\b", "nul\u0000"]) {
      expect(legacyReplayMarkerName("cloud-mint-jti-", value)).toBeUndefined();
    }
  });
});
