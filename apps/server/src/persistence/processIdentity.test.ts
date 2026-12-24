import { describe, expect, it } from "vite-plus/test";

import { liveRecordedProcess, parseStartTime, startTimeCommand } from "./processIdentity.ts";

const BOOT = Date.parse("2026-12-23T08:00:00.000Z");
const RECORD = Date.parse("2026-12-23T09:00:00.000Z");

describe("whether a recorded pid is still its writer", () => {
  it("never calls a live owner stale because its start time is unknown", () => {
    const unknown = { recordedAtMs: RECORD, startedAtMs: null, bootedAtMs: BOOT };
    expect(liveRecordedProcess({ ...unknown, unknownStart: "running" })).toBe("running");
    // A crash's record from before this boot cannot refuse past the restart.
    expect(
      liveRecordedProcess({ ...unknown, recordedAtMs: BOOT - 3_600_000, unknownStart: "running" }),
    ).toBe("stale");
    expect(
      liveRecordedProcess({ ...unknown, startedAtMs: RECORD + 60_000, unknownStart: "running" }),
    ).toBe("stale");
    expect(
      liveRecordedProcess({ ...unknown, startedAtMs: RECORD - 1_000, unknownStart: "stale" }),
    ).toBe("running");
  });

  it("reads the start time on Windows, which has no ps", () => {
    const command = startTimeCommand(4321, "win32");
    expect(command.file.toLowerCase()).toMatch(/powershell\.exe$/u);
    expect(command.args.at(-1)).toContain("Get-Process -Id 4321");
    expect(parseStartTime("1798016400000\r\n")).toBe(1_798_016_400_000);
    expect(startTimeCommand(4321, "darwin").file).toBe("ps");
    expect(parseStartTime("Wed Dec 23 09:00:00 2026\n")).toBe(
      Date.parse("Wed Dec 23 09:00:00 2026"),
    );
    expect(parseStartTime("")).toBeNull();
  });
});
