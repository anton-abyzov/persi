import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ServerConfig } from "./server.ts";

// The freed total rides inside the app folder measurement inside the storage
// status. A total this build cannot read must cost only itself: losing the
// storage status would hide the low disk warning.
describe("ServerConfig storage cleanupFreed", () => {
  const status = {
    level: "low",
    freeBytes: 3_200_000_000,
    totalBytes: 994_662_584_320,
    checkedAt: "2026-10-18T12:00:00.000Z",
  };
  const homeUsage = {
    level: "ok",
    path: "/data/app-home",
    totalBytes: 10_000,
    warnAboveBytes: null,
    parts: [],
    worktreeCount: 0,
    complete: true,
    checkedAt: "2026-10-18T12:00:00.000Z",
  };
  const freed = {
    days: 30,
    apparentBytes: 2_400_000_000,
    removed: 5,
    unmeasured: 1,
    rules: [{ rule: "idle-dependencies", apparentBytes: 2_400_000_000, removed: 5, unmeasured: 1 }],
  };
  const Config = Schema.Struct({
    cwd: ServerConfig.fields.cwd,
    storage: ServerConfig.fields.storage,
  });
  const decode = Schema.decodeUnknownSync(Config);
  const encode = Schema.encodeSync(Config);
  const withFreed = (cleanupFreed: unknown) => ({
    cwd: "/repo",
    storage: { ...status, homeUsage: { ...homeUsage, cleanupFreed } },
  });

  it("decodes a freed total, and a measurement from an older server without one", () => {
    expect(decode(withFreed(freed))).toEqual(withFreed(freed));
    expect(decode({ cwd: "/repo", storage: { ...status, homeUsage } })).toEqual({
      cwd: "/repo",
      storage: { ...status, homeUsage },
    });
  });

  it("reads a freed total it cannot read as null and keeps the storage status", () => {
    for (const bad of [
      { ...freed, apparentBytes: "2.4 GB" },
      { ...freed, rules: [{ rule: 7 }] },
      "lots",
      42,
    ]) {
      expect(decode(withFreed(bad))).toEqual(withFreed(null));
    }
  });

  it("encodes a freed total, and never fails the config on one", () => {
    expect(encode(withFreed(freed) as never)).toEqual(withFreed(freed));
    expect(encode(withFreed(null) as never)).toEqual(withFreed(null));
  });
});
