import { describe, expect, it } from "vite-plus/test";

import {
  connect,
  decoder,
  type Device,
  live,
  makeDevice,
  rig,
  type Rig,
  settle,
  SID,
} from "./screenShareSession.testkit.ts";
import { screenShareHostAccess } from "./screenShareTakeBack.logic.ts";

const TAKER = { label: "Travel laptop", shortId: "9C1E" };

/** The host's answers, wired as the Mac app and the Linux service wire them. */
const accessOf = (r: Rig) =>
  screenShareHostAccess(r.store, (thumbprint, by) => r.sessions.removeGrant(thumbprint, by));

/** Everything a person at this machine can allow one device. */
const allowAll = (r: Rig, { device }: Device) => {
  expect(r.store.addGrant(device)).toBe(true);
  expect(r.store.addControlGrant(device)).toBe(true);
  expect(r.store.addUnlockGrant(device.thumbprint)).toBe(true);
  expect(r.store.addLoginGrant(device.thumbprint)).toBe(true);
};

const grantsOf = (r: Rig, { device: { thumbprint } }: Device) => ({
  view: r.store.hasGrant(thumbprint),
  control: r.store.hasControlGrant(thumbprint),
  unlock: r.store.hasUnlockGrant(thumbprint),
  login: r.store.hasLoginGrant(thumbprint),
});

const ALL = { view: true, control: true, unlock: true, login: true };
const NONE = { view: false, control: false, unlock: false, login: false };

const takenBack = (r: Rig) => r.store.audit.filter((entry) => entry.takenBackBy !== undefined);

describe("screenShareHostAccess", () => {
  it("lists each allowed device once, with what it may do", async () => {
    const r = rig();
    const viewOnly = await makeDevice("Tablet");
    const both = await makeDevice();
    both.device = { ...both.device, machine: { environmentId: "env-office", name: "Office Mac" } };
    const controlOnly = await makeDevice("Old laptop");
    r.store.addGrant(viewOnly.device);
    allowAll(r, both);
    r.store.addControlGrant(controlOnly.device);

    expect(accessOf(r).list()).toEqual([
      {
        thumbprint: viewOnly.device.thumbprint,
        label: "Tablet",
        shortId: "7F3A",
        grants: { ...NONE, view: true },
      },
      // Named by its machine, as on this machine's own lists.
      {
        thumbprint: both.device.thumbprint,
        label: "Office Mac",
        shortId: "7F3A",
        grants: ALL,
      },
      {
        thumbprint: controlOnly.device.thumbprint,
        label: "Old laptop",
        shortId: "7F3A",
        grants: { ...NONE, control: true },
      },
    ]);
  });

  it("a take-back removes every grant, ends the session and names the device that asked", async () => {
    const r = rig({ control: true });
    const lost = await makeDevice();
    const kept = await makeDevice("Tablet");
    allowAll(r, lost);
    allowAll(r, kept);
    const viewer = (await connect(r, lost))!;
    expect(viewer.states.at(-1)).toMatchObject({ phase: "live" });

    expect(accessOf(r).takeBack(lost.device.thumbprint, TAKER)).toBe(true);
    await viewer.drain();
    expect(grantsOf(r, lost)).toEqual(NONE);
    // It types the code again at its next open.
    expect(r.store.knowsDevice(lost.device.thumbprint)).toBe(false);
    expect(viewer.states.at(-1)).toMatchObject({ phase: "ended", reason: "grant_removed" });
    expect(r.closes).toEqual([{ sid: SID, reason: "grant_removed" }]);
    expect(takenBack(r)).toEqual([
      expect.objectContaining({
        label: "Work laptop",
        shortId: "7F3A",
        reason: "grant_removed",
        takenBackBy: TAKER,
      }),
    ]);
    expect(grantsOf(r, kept)).toEqual(ALL);
  });

  it("a take-back that cannot be written says so, keeps the grant and works when asked again", async () => {
    const r = rig();
    const device = await makeDevice();
    allowAll(r, device);
    const access = accessOf(r);
    r.file.failWrites = true;
    expect(access.takeBack(device.device.thumbprint, TAKER)).toBe(false);
    expect(grantsOf(r, device)).toEqual(ALL);
    expect(takenBack(r)).toEqual([]);

    r.file.failWrites = false;
    expect(access.takeBack(device.device.thumbprint, TAKER)).toBe(true);
    expect(grantsOf(r, device)).toEqual(NONE);
    const stored = JSON.parse(decoder.decode(r.file.bytes!)) as Record<string, unknown>;
    expect(stored).toMatchObject({ grants: [], controlGrants: [], unlockGrants: [] });
    expect(stored).not.toHaveProperty("loginGrants");
    expect(takenBack(r)).toHaveLength(1);
  });

  it("a device let in once is listed too when its view is ended this way", async () => {
    const r = rig();
    const device = await makeDevice();
    const viewer = await live(r, device);
    expect(grantsOf(r, device)).toEqual(NONE);
    expect(accessOf(r).takeBack(device.device.thumbprint, TAKER)).toBe(true);
    await viewer.drain();
    expect(viewer.states.at(-1)).toMatchObject({ phase: "ended", reason: "grant_removed" });
    expect(takenBack(r)).toEqual([expect.objectContaining({ takenBackBy: TAKER })]);
  });

  it("a device with no grant is taken back already, and nothing is listed for it", async () => {
    const r = rig();
    const device = await makeDevice();
    expect(accessOf(r).takeBack(device.device.thumbprint, TAKER)).toBe(true);
    expect(r.store.audit).toEqual([]);
  });

  it("Remove pressed at this machine names no other device", async () => {
    const r = rig();
    const device = await makeDevice();
    allowAll(r, device);
    expect(r.sessions.removeGrant(device.device.thumbprint)).toBe(true);
    await settle(r);
    expect(grantsOf(r, device)).toEqual(NONE);
    // The removed unlock is listed as before, without a device that asked.
    expect(r.store.audit.length).toBeGreaterThan(0);
    for (const entry of r.store.audit) expect(entry).not.toHaveProperty("takenBackBy");
  });
});
