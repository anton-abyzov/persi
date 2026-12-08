import { expect, it } from "vite-plus/test";

import { consoleLocked } from "./consoleGuard.logic.ts";

it("reports the lock the readiness check shows from either source", () => {
  const unlocked = { locked: false, secureInputPid: undefined };
  const unknown = { locked: undefined, secureInputPid: undefined };
  expect(consoleLocked({ locked: true, secureInputPid: undefined }, "unlocked")).toBe(true);
  expect(consoleLocked(unlocked, "locked")).toBe(true);
  expect(consoleLocked(unlocked, "unknown")).toBe(false);
  expect(consoleLocked(unknown, "unlocked")).toBe(false);
  expect(consoleLocked(unknown, "unknown")).toBeUndefined();
});
