import { describe, expect, it } from "vite-plus/test";

import {
  COMPUTER_USE_LOCKED_REFUSAL,
  consoleRefusal,
  parseConsoleState,
  secureInputRefusal,
} from "./consoleGuard.logic.ts";
import { JXA_AX_ACTION_SCRIPT } from "./computerUseJxaScripts.ts";

const ioreg = (fields: { locked?: "Yes" | "No"; screenLocked?: boolean; securePid?: number }) =>
  [
    "+-o Root  <class IORegistryEntry, id 0x100000100, retain 49>",
    "    {",
    ...(fields.locked === undefined ? [] : [`      "IOConsoleLocked" = ${fields.locked}`]),
    `      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes${
      fields.screenLocked === true ? ',"CGSSessionScreenIsLocked"=Yes' : ""
    }${fields.securePid === undefined ? "" : `,"kCGSSessionSecureInputPID"=${fields.securePid}`},"kCGSSessionUserIDKey"=501})`,
    "    }",
  ].join("\n");

describe("parseConsoleState", () => {
  it("reads the console lock, the session lock and secure keyboard entry", () => {
    expect(parseConsoleState(ioreg({ locked: "No" }))).toEqual({
      locked: false,
      secureInputPid: undefined,
    });
    expect(parseConsoleState(ioreg({ locked: "Yes" })).locked).toBe(true);
    expect(parseConsoleState(ioreg({ locked: "No", screenLocked: true })).locked).toBe(true);
    expect(parseConsoleState(ioreg({ locked: "No", securePid: 812 })).secureInputPid).toBe(812);
    expect(parseConsoleState("")).toEqual({ locked: undefined, secureInputPid: undefined });
  });

  it("ignores another logged-in session's lock or secure input when the active console session is unlocked", () => {
    const multiSession = [
      "+-o Root  <class IORegistryEntry, id 0x100000100, retain 49>",
      "    {",
      '      "IOConsoleLocked" = No',
      '      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=No,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionSecureInputPID"=999,"kCGSSessionUserIDKey"=502},{"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=No,"kCGSSessionUserIDKey"=501})',
      "    }",
    ].join("\n");
    expect(parseConsoleState(multiSession)).toEqual({
      locked: false,
      secureInputPid: undefined,
    });
  });

  it("still refuses background Accessibility actions on AXSecureTextField", () => {
    expect(JXA_AX_ACTION_SCRIPT).toContain("AXSecureTextField");
    expect(JXA_AX_ACTION_SCRIPT).toContain("ax-secure-text-field");
  });
});

describe("consoleRefusal", () => {
  const open = { locked: false, secureInputPid: undefined } as const;
  const locked = { locked: true, secureInputPid: undefined } as const;

  it("refuses screenshots and every input on a locked Mac, named app or not", () => {
    for (const kind of [
      "screenshot",
      "click",
      "move",
      "drag",
      "scroll",
      "type",
      "key",
      "open",
    ] as const) {
      expect(consoleRefusal(kind, locked, "unlocked")).toBe(COMPUTER_USE_LOCKED_REFUSAL);
      // A lock event counts even when the registry could not be read.
      expect(consoleRefusal(kind, { locked: undefined, secureInputPid: undefined }, "locked")).toBe(
        COMPUTER_USE_LOCKED_REFUSAL,
      );
    }
    // Reading app names and status changes nothing on screen.
    for (const kind of ["status", "appInfo", "appAt"] as const)
      expect(consoleRefusal(kind, locked, "locked")).toBeNull();
  });

  it("refuses keystrokes while a password field holds secure keyboard entry", () => {
    const secure = { locked: false, secureInputPid: 812 } as const;
    expect(consoleRefusal("type", secure, "unlocked", "loginwindow")).toBe(
      secureInputRefusal("loginwindow"),
    );
    expect(consoleRefusal("key", secure, "unlocked")).toBe(secureInputRefusal(undefined));
    // Looking and pointing stay possible, so the agent can move focus away or report.
    for (const kind of ["screenshot", "click", "scroll", "open"] as const)
      expect(consoleRefusal(kind, secure, "unlocked")).toBeNull();
  });

  it("lets everything run on an unlocked Mac, and on a probe that could not tell", () => {
    for (const kind of ["screenshot", "click", "type", "key"] as const) {
      expect(consoleRefusal(kind, open, "unlocked")).toBeNull();
      expect(
        consoleRefusal(kind, { locked: undefined, secureInputPid: undefined }, "unknown"),
      ).toBeNull();
    }
  });
});
