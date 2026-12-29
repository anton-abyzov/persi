import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ScreenShareAwayCard } from "./ScreenShareAwayCard";
import {
  SCREEN_SHARE_GRANT_IDLE_MS,
  type ScreenShareLocalState,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";
import { awayCard } from "./screenShareAwayCard.logic";

const now = Date.UTC(2026, 0, 28);
const stamp = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const grant = {
  thumbprint: "key",
  label: "Viewer",
  shortId: "ABCD",
  machine: { environmentId: "linked", name: "Laptop" },
  grantedAt: stamp(1),
  lastUsedAt: stamp(23),
};
const entry = {
  id: "session",
  label: grant.label,
  shortId: grant.shortId,
  machine: grant.machine,
  mode: "view",
  at: stamp(23),
  outcome: "allowed_by_grant",
  lock: [{ event: "unlock_ok", at: stamp(23) }],
} as const;
const state = {
  supported: true,
  enabled: true,
  link: "attached",
  controlBlocked: null,
  screenRecording: true,
  storeHealthy: true,
  storeWritable: true,
  active: null,
  grants: [grant],
  controlGrants: [grant],
  unlockGrants: [grant],
  audit: [entry],
  away: {
    linked: [grant.thumbprint],
    helper: true,
    power: "pass",
    sleep: "pass",
    fileVault: "warn",
    installs: "pass",
    lockDelay: "pass",
    app: { status: "held", since: now - 1000 },
    service: { status: "waiting", since: now - 500 },
  },
} as const satisfies ScreenShareLocalState;
const read = (overrides: Partial<ScreenShareLocalState> = {}) =>
  awayCard({ ...state, ...overrides }, grant, now);

describe("Ready while away", () => {
  it("caps the headline at the earliest grant and warns before it ends", () => {
    const card = read({ grants: [{ ...grant, lastUsedAt: stamp(2) }] });
    expect(card.until).toBe(Date.parse(stamp(2)) + SCREEN_SHARE_GRANT_IDLE_MS);
    expect(card.missing).toBeUndefined();
    expect(card.rows).toContainEqual(expect.objectContaining({ check: "view", status: "warn" }));
    expect(card.rows).toContainEqual(
      expect.objectContaining({ check: "test", time: Date.parse(stamp(23)) }),
    );
  });
  it("never credits a different device or a test before re-consent", () => {
    expect(
      read({ audit: [{ ...entry, machine: { name: "Laptop", environmentId: "other" } }] }).missing
        ?.check,
    ).toBe("test");
    expect(read({ audit: [{ ...entry, shortId: "DEFG" }] }).missing?.check).toBe("test");
    expect(read({ grants: [grant, { ...grant, thumbprint: "other" }] }).missing?.check).toBe(
      "test",
    );
    expect(read({ unlockGrants: [{ ...grant, grantedAt: stamp(24) }] }).missing?.check).toBe(
      "test",
    );
  });
  it("names missing prerequisites rather than reporting readiness", () => {
    expect(read({ enabled: false }).missing?.check).toBe("sharing");
    expect(read({ storeWritable: false }).missing?.check).toBe("store");
    expect(read({ controlBlocked: "accessibility" }).missing?.check).toBe("access");
    expect(read({ away: { ...state.away, helper: false } }).missing?.check).toBe("helper");
    expect(read({ away: { ...state.away, linked: [] } }).missing?.check).toBe("link");
    expect(read({ unlockGrants: [] }).missing?.check).toBe("canUnlock");
    expect(read({ grants: [] }).missing?.check).toBe("view");
  });
  it("shows blocking changes in red before restart warnings", () => {
    expect(read().tone).toBe("normal");
    const risk = { ...state.away, installs: "warn" } as const;
    expect(read({ away: risk }).tone).toBe("warning");
    expect(read({ away: { ...risk, fileVault: "pass" } }).tone).toBe("normal");
    for (const overrides of [
      { audit: [] },
      { unlockGrants: [] },
      { grants: [] },
      { away: { ...risk, sleep: "fail" } },
      { away: { ...risk, autoLogout: "fail" } },
    ] as const) {
      expect(read(overrides).tone).toBe("error");
    }
    expect(read({ away: { ...risk, autoLogout: "fail" } }).missing?.check).toBe("autoLogout");
  });
  it("distinguishes both update histories and retains unknown probe results", () => {
    const { rows } = read({ away: { ...state.away, sleep: "unknown" } });
    expect(rows).toContainEqual(
      expect.objectContaining({ check: "app", update: "held", time: now - 1000 }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({ check: "service", update: "waiting", time: now - 500 }),
    );
    expect(rows).toContainEqual(expect.objectContaining({ check: "sleep", status: "unknown" }));
  });
});

it("renders a read-only checklist with separate updater states", () => {
  const html = renderToStaticMarkup(createElement(ScreenShareAwayCard, { state, grant }));
  expect(html).toContain("Ready while away");
  expect(html).toContain("Held");
  expect(html).toContain("Waiting for quiet");
  expect(html).toContain("On this Mac: Allow Screen Recording for Persi.");
  expect(html).not.toMatch(/<(button|input|select)\b/);
});

describe("Ready while away on a Linux computer", () => {
  const pass = "pass" as const;
  const linux = {
    ...state,
    platform: "linux",
    loginGrants: [grant],
    away: {
      ...state.away,
      power: pass,
      sleep: pass,
      clamshell: pass,
      restart: pass,
      app: { status: "current", version: "1.3.50" },
      service: { status: "current", version: "1.3.50" },
      linux: { boot: pass, network: pass, loginSleep: pass, disk: pass },
    },
  } as const satisfies ScreenShareLocalState;
  const readLinux = (overrides: Partial<ScreenShareLocalState> = {}) =>
    awayCard({ ...linux, ...overrides }, grant, now);

  it("passes with nothing left to check, and has no row about macOS", () => {
    const { rows, missing, tone } = readLinux();
    expect(rows.filter((row) => row.status !== "pass")).toEqual([]);
    expect(missing).toBeUndefined();
    expect(tone).toBe("normal");
    const html = renderToStaticMarkup(
      createElement(ScreenShareAwayCard, { state: linux, grant, machine: "Workshop" }),
    );
    expect(html).toContain("On Workshop: ");
    expect(html).not.toMatch(/Mac|FileVault|Screen Recording/);
  });
  it("says what a missing display, a new permission and an app that cannot tell leave open", () => {
    expect(readLinux({ controlBlocked: "no_display" }).missing?.check).toBe("display");
    // Any permission given after the last unlock asks for a new test.
    expect(readLinux({ loginGrants: [{ ...grant, grantedAt: stamp(24) }] }).missing?.check).toBe(
      "linuxTest",
    );
    // The login screen matters only after a restart, so its absence is a gap and not a failure.
    const without = readLinux({ loginGrants: [] });
    expect(without.missing).toBeUndefined();
    expect(without.rows).toContainEqual(
      expect.objectContaining({ check: "canSignIn", status: "warn" }),
    );
    const { linux: _rows, restart: _restart, ...older } = linux.away;
    const statuses = readLinux({ away: older }).rows.filter((row) => row.status === "unknown");
    expect(statuses.map((row) => row.check)).toEqual([
      "boot",
      "network",
      "loginSleep",
      "restart",
      "disk",
    ]);
  });
});
