import { describe, expect, it } from "vite-plus/test";
import {
  awayAppUpdate,
  awayServiceUpdate,
  linkedControls,
  loginItemCheck,
  readAwaySystem,
} from "./screenShareAwayProbes.ts";

describe("away readiness on the host", () => {
  it("reads AC sleep independently of display, battery and UPS sleep", async () => {
    const results = [
      "Now drawing from 'AC Power'",
      "Battery Power:\n sleep 5\nAC Power:\n displaysleep 15\n sleep 0\nUPS Power:\n sleep 3",
      "FileVault is On.",
      "1",
      "1",
      "0",
      '"AppleClamshellState" = No',
      "0",
      "0",
    ];
    const calls: string[] = [];
    const rows = await readAwaySystem("darwin", async (file, args) => {
      calls.push([file, ...args].join(" "));
      return results.shift()!;
    });
    expect(rows).toEqual({
      power: "pass",
      sleep: "pass",
      fileVault: "warn",
      installs: "warn",
      lockDelay: "pass",
      clamshell: "pass",
      autoLogout: "pass",
      restart: "unknown",
    });
    expect(calls).toEqual([
      "/usr/bin/pmset -g batt",
      "/usr/bin/pmset -g custom",
      "/usr/bin/fdesetup status",
      "/usr/bin/defaults read /Library/Preferences/com.apple.SoftwareUpdate AutomaticallyInstallMacOSUpdates",
      "/usr/bin/defaults read com.apple.screensaver askForPassword",
      "/usr/bin/defaults read com.apple.screensaver askForPasswordDelay",
      "/usr/sbin/ioreg -r -n IOPMrootDomain -d 1",
      "/usr/bin/defaults read /Library/Preferences/.GlobalPreferences com.apple.autologout.AutoLogOutDelay",
      "/usr/bin/defaults read -g com.apple.autologout.AutoLogOutDelay",
    ]);
  });
  it("isolates missing permissions and malformed output, including missing AC sleep", async () => {
    const results = [
      "Now drawing from 'Battery Power'",
      "AC Power:\n displaysleep 0\nBattery Power:\n sleep 0",
      null,
      "not set",
      "1",
      "300",
    ];
    expect(
      await readAwaySystem("darwin", async () => {
        const row = results.shift();
        if (!row) throw Error("unavailable");
        return row;
      }),
    ).toEqual({
      power: "warn",
      sleep: "unknown",
      fileVault: "unknown",
      installs: "unknown",
      lockDelay: "warn",
      clamshell: "unknown",
      autoLogout: "unknown",
      restart: "unknown",
    });
  });
  it("flags AC sleep and disabled password checks", async () => {
    const results = ["", "AC Power:\n sleep 10", "FileVault is Off.", "0", "0", ""];
    expect(await readAwaySystem("darwin", async () => results.shift()!)).toEqual({
      power: "unknown",
      sleep: "fail",
      fileVault: "pass",
      installs: "pass",
      lockDelay: "fail",
      clamshell: "unknown",
      autoLogout: "unknown",
      restart: "unknown",
    });
  });
  it("flags lid closure and a positive automatic logout delay in either domain", async () => {
    for (const logout of [
      ["0", "1800"],
      ["300.0", "0"],
    ]) {
      const rows = await readAwaySystem("darwin", async (file, args) => {
        if (file.endsWith("ioreg")) return '"AppleClamshellState" = Yes';
        if (args.at(-1)?.endsWith("AutoLogOutDelay")) return logout.shift()!;
        return "";
      });
      expect(rows).toMatchObject({ clamshell: "warn", autoLogout: "fail" });
    }
  });
  it("distinguishes enabled, missing and unreadable login items", () => {
    expect(loginItemCheck(() => "enabled")).toBe("pass");
    expect(loginItemCheck(() => "requires-approval")).toBe("warn");
    expect(loginItemCheck(() => "not-found")).toBe("warn");
    expect(loginItemCheck(() => undefined)).toBe("unknown");
    expect(
      loginItemCheck(() => {
        throw Error("unavailable");
      }),
    ).toBe("unknown");
  });
  it("runs no commands on other platforms", async () => {
    let calls = 0;
    const result = await readAwaySystem("linux", async () => {
      calls++;
      return "";
    });
    expect(calls).toBe(0);
    expect(Object.values(result).every((row) => row === "unknown")).toBe(true);
  });
  it("filters linked devices by approved connect key and live control", () => {
    const grants = ["a", "b", "c"].map((thumbprint) => ({
      thumbprint,
      label: "Device",
      shortId: "id",
      grantedAt: "",
      lastUsedAt: "",
    }));
    expect(
      linkedControls(
        JSON.stringify({
          version: 1,
          devices: [
            { key: "jkt:a", kind: "connect", machine: "environment" },
            { key: "jkt:new", kind: "future" },
            { key: "jkt:b", kind: "phone", machine: "environment" },
            { key: "jkt:c", kind: "connect", machine: " " },
            { key: "jkt:d", kind: "connect", machine: "different" },
          ],
        }),
        grants,
      ),
    ).toEqual(["a"]);
    expect(linkedControls('{"version":1,"devices":[null]}', grants)).toBeUndefined();
    expect(linkedControls('{"version":2,"devices":[]}', grants)).toBeUndefined();
  });
  it("keeps update sources independent and ignores invalid timestamps", () => {
    const checkedAt = "2026-01-01T00:00:00Z";
    expect(awayAppUpdate({ status: "up-to-date", checkedAt })).toEqual({
      status: "current",
      since: Date.parse(checkedAt),
    });
    expect(awayAppUpdate({ status: "downloaded", checkedAt: null })).toEqual({ status: "held" });
    expect(awayAppUpdate({ status: "error", checkedAt: "?" })).toEqual({ status: "failed" });
    expect(
      awayServiceUpdate(() => ({ status: "waiting-for-quiet", checkedAt, lastInstall: null })),
    ).toEqual({ status: "waiting", since: Date.parse(checkedAt) });
    expect(
      awayServiceUpdate(() => {
        throw Error("unavailable");
      }),
    ).toEqual({ status: "unknown" });
  });
});
