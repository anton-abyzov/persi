import { describe, expect, it } from "vite-plus/test";

import { addDevicePlan } from "./AddDeviceDialog.logic";

const on = { kind: "on", account: "sam@example.com" } as const;
const machine = "M4";

describe("addDevicePlan", () => {
  it("folds finished setup into one line that counts the phones", () => {
    expect(addDevicePlan({ choice: "phone", connect: on, phones: 1, machine }).ready?.text).toBe(
      "{machine} is on Persi as {account}. 1 phone linked.",
    );
    expect(addDevicePlan({ choice: "phone", connect: on, phones: 3, machine }).ready).toEqual({
      text: "{machine} is on Persi as {account}. {count} phones linked.",
      values: { machine, account: "sam@example.com", count: 3 },
    });
    expect(
      addDevicePlan({ choice: "phone", connect: on, phones: "loading", machine }).ready,
    ).toEqual({
      text: "{machine} is on Persi as {account}.",
      values: { machine, account: "sam@example.com" },
    });
  });

  it("asks for Connect first while this machine is signed out or off", () => {
    for (const connect of [
      { kind: "signed-out" } as const,
      { kind: "off", account: "sam@example.com" } as const,
      { kind: "unknown" } as const,
    ]) {
      for (const choice of ["phone", "computer"] as const) {
        const plan = addDevicePlan({ choice, connect, phones: null, machine });
        expect(plan.needsConnect).toBe(true);
        expect(plan.ready).toBeNull();
      }
    }
  });

  it("asks for nothing in a build without Connect: the fallback is the way in", () => {
    const plan = addDevicePlan({
      choice: "phone",
      connect: { kind: "unavailable" },
      phones: null,
      machine,
    });
    expect(plan.needsConnect).toBe(false);
    expect(plan.ready).toBeNull();
  });
});
