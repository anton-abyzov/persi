import type { ScreenShareAccessDevice, ScreenShareGrantKinds } from "@specweave-studio/contracts";
import { expect, it } from "vite-plus/test";

import { accessKinds, accessNote, takeBackWords, type TakeBackAnswer } from "./screenAccess.logic";

const device = (grants?: ScreenShareGrantKinds): ScreenShareAccessDevice => ({
  thumbprint: "thumbprint-of-a-phone",
  label: "Phone",
  shortId: "7K3Q",
  ...(grants === undefined ? {} : { grants }),
});

it("names only what a device may do, and nothing when the machine did not say", () => {
  const all = { view: true, control: true, unlock: true, login: true };
  expect(accessKinds(device(all))).toEqual(["View", "Control", "Unlock", "Login screen"]);
  expect(accessKinds(device({ ...all, control: false, unlock: false, login: false }))).toEqual([
    "View",
  ]);
  expect(accessKinds(device())).toEqual([]);
});

it("says no device may open the screen only when the machine itself listed none", () => {
  const none = "No device may open the screen of {machine} without asking.";
  expect(accessNote({ state: "listed", devices: [] })).toBe(none);
  expect(accessNote({ state: "listed", devices: [device()] })).toBeNull();
  for (const answer of ["old", "refused", "unreachable"] as const) {
    expect(accessNote(answer)).not.toBeNull();
    expect(accessNote(answer)).not.toBe(none);
  }
  // Without the app's answer the list is the approved devices, and the note says so.
  for (const state of ["not_running", "no_answer", "old_app"] as const)
    expect(accessNote({ state, devices: [] })).toContain("These are its approved devices.");
});

it("says access was taken back only when the machine confirmed it", () => {
  const done = takeBackWords({ state: "taken_back" });
  expect(done).toMatchObject({ kind: "success", title: "Access taken back" });
  const unconfirmed: ReadonlyArray<readonly [TakeBackAnswer, string, string]> = [
    [{ state: "waiting", reason: "not_running" }, "info", "Refused from now on"],
    [{ state: "waiting", reason: "no_answer" }, "info", "Refused from now on"],
    [{ state: "waiting", reason: "old_app" }, "info", "Refused from now on"],
    [{ state: "waiting", reason: "not_saved" }, "info", "Refused from now on"],
    [{ state: "failed", reason: "not_saved" }, "error", "Not taken back for good"],
    ["unreachable", "error", "Not confirmed"],
    ["refused", "error", "Nothing was taken back"],
  ];
  for (const [answer, kind, title] of unconfirmed)
    expect(takeBackWords(answer), JSON.stringify(answer)).toMatchObject({ kind, title });
});
