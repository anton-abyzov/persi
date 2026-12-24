import { expect, it } from "vite-plus/test";
import { SCREEN_SHARE_GRANT_IDLE_MS } from "@specweave-studio/contracts";
import { awayFields, lockedRefusal } from "./screenShareAway.logic.ts";

const viewer = { thumbprint: "mine", kind: "connect", linked: true } as const;
const mine = {
  thumbprint: "mine",
  label: "Device",
  shortId: "abcd",
  grantedAt: "2026-01-01T00:00:00Z",
  lastUsedAt: "2026-01-01T00:00:00Z",
};
const other = { ...mine, thumbprint: "other", lastUsedAt: "2026-01-02T00:00:00Z" };
const store = { grants: [other, mine], controlGrants: [other], unlockGrants: [other] };
it("looks up only the proven device, even for matching names and short ids", () => {
  const end = Date.parse(mine.lastUsedAt) + SCREEN_SHARE_GRANT_IDLE_MS;
  expect(awayFields(store, viewer, true)).toEqual({
    viewEndsAt: end,
    lockScreenWhy: "no_control_grant",
  });
  const control = { ...store, controlGrants: [mine] };
  expect(awayFields(control, viewer, true)).toEqual({
    viewEndsAt: end,
    controlEndsAt: end,
    lockScreenWhy: "no_unlock_grant",
  });
  expect(awayFields({ ...control, unlockGrants: [mine] }, viewer, false)).toEqual({
    viewEndsAt: end,
    controlEndsAt: end,
    unlockEndsAt: end,
  });
  expect(awayFields(store, { kind: "connect", thumbprint: "mine" }, true).lockScreenWhy).toBe(
    "not_linked",
  );
  expect(awayFields(store, { ...viewer, kind: "phone" }, true).lockScreenWhy).toBe("not_app");
});
it("distinguishes a hard lock, a missing grant and a missing opt-in", () => {
  expect(lockedRefusal(true, "on", true)).toBe("relock_pending");
  expect(lockedRefusal(false, "on", true)).toBe("hard_lock");
  expect(lockedRefusal(false, "off", false)).toBe("helper_blocked");
  expect(lockedRefusal(false, "available", false)).toBe("locked_no_grant");
  expect(lockedRefusal(false, "on", false)).toBe("not_opted_in");
});

import { connect, makeDevice, rig } from "./screenShareSession.testkit.ts";

it.each(["linked app", "browser tab", "unlinked device", "no control", "expired control", "phone"])(
  "defers renewal after proof and admission for %s",
  async (scenario) => {
    const r = rig({ control: true, lockScreen: true });
    const d = await makeDevice();
    if (scenario !== "browser tab" && scenario !== "unlinked device")
      d.device = { ...d.device, linked: true };
    if (scenario === "phone") d.device = { ...d.device, kind: "phone" };
    if (scenario === "unlinked device")
      d.device = { ...d.device, machine: { name: "Unverified", environmentId: "unverified" } };
    const key = d.device.thumbprint;
    if (scenario !== "no control") {
      r.store.addControlGrant(d.device);
      r.store.addUnlockGrant(key);
    }
    await r.advance((scenario === "expired control" ? 31 : 29) * 86_400_000);
    r.store.addGrant(d.device);
    const prior = r.store.controlGrants[0]?.lastUsedAt;
    const v = await connect(r, d);
    expect(v?.states.some((s) => s.phase === "live")).toBe(true);
    expect(r.store.controlGrants[0]?.lastUsedAt).toBe(prior);
    await r.advance(0);
    const expected = scenario === "linked app" ? r.store.grants[0]?.lastUsedAt : prior;
    if (scenario === "linked app") expect(expected).not.toBe(prior);
    expect(r.store.controlGrants[0]?.lastUsedAt).toBe(expected);
    expect(r.store.unlockGrants[0]?.lastUsedAt).toBe(expected);
    expect(r.control.starts).toBe(0);
  },
);
