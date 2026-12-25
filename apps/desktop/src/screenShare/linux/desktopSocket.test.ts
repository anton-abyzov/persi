import type { ScreenShareAuditEntry, ScreenShareLocalState } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DESKTOP_MAX_LINE_BYTES,
  DesktopLineReader,
  DesktopSocketError,
  encodeDesktopLine,
  fitDesktopState,
  parseDesktopHello,
  parseFromSettings,
  parseFromWindows,
  parseToAgent,
  parseToSettings,
  parseToWindows,
  type DesktopSocketMessage,
} from "./desktopSocket.ts";

const sid = "00000000-0000-4000-8000-000000000001";
const prompt = {
  sid,
  label: "Laptop",
  shortId: "Q4MX",
  stage: "ask",
  code: "482913",
  expiresAt: 60_000,
} as const;
const banner = { label: "Laptop", shortId: "Q4MX", startedAt: 1, controlling: true } as const;
const state: ScreenShareLocalState = {
  platform: "linux",
  systemService: "on",
  passwordlessSudo: false,
  loginGrants: [],
  supported: true,
  enabled: true,
  link: "attached",
  screenRecording: true,
  storeHealthy: true,
  storeWritable: true,
  grants: [],
  audit: [],
  active: null,
};
const grant = (index: number) => ({
  thumbprint: String(index).padStart(43, "a"),
  label: `Device ${index}`,
  shortId: "Q4MX",
  grantedAt: "2026-12-24T10:00:00.000Z",
  lastUsedAt: "2026-12-24T10:00:00.000Z",
});
const audit = (index: number): ScreenShareAuditEntry => ({
  id: String(index),
  at: "2026-12-24T10:00:00.000Z",
  label: "Laptop",
  shortId: "Q4MX",
  mode: "view",
  outcome: "allowed_by_grant",
});

const through = (message: DesktopSocketMessage): unknown => {
  const seen: Array<unknown> = [];
  new DesktopLineReader().push(encodeDesktopLine(message), (value) => seen.push(value));
  return seen[0];
};

describe("desktop side socket (2018)", () => {
  it("carries every message to its own reader", () => {
    const hello = { t: "hello", v: 1, role: "agent" } as const;
    expect(parseDesktopHello(through(hello))).toEqual(hello);
    const needed = { t: "windows_needed", on: true } as const;
    expect(parseToAgent(through(needed))).toEqual(needed);
    for (const message of [
      { t: "prompt", view: prompt },
      { t: "prompt", view: { ...prompt, kind: "control", unlockSaveFailed: true } },
      { t: "prompt_gone" },
      { t: "banner", id: 1, displays: 1, set: 1, view: banner },
      { t: "banner_gone" },
    ] as const)
      expect(parseToWindows(through(message))).toEqual(message);
    for (const message of [
      { t: "answer", sid, answer: "always", unlock: true },
      { t: "banner_ready", id: 1 },
      { t: "banner_lost", id: 1 },
      { t: "stop" },
    ] as const)
      expect(parseFromWindows(through(message))).toEqual(message);
    for (const message of [
      { t: "get" },
      { t: "off" },
      { t: "remove_grant", thumbprint: "tp" },
      { t: "set_unlock", thumbprint: "tp", on: true },
      { t: "set_login", thumbprint: "tp", on: false },
    ] as const)
      expect(parseFromSettings(through(message))).toEqual(message);
    expect(parseToSettings(through({ t: "state", state }))).toEqual({ t: "state", state });
  });

  it("lets no program say more than its own role may", () => {
    const always = { t: "answer", sid, answer: "always", unlock: true };
    expect(parseFromSettings(always)).toBeNull();
    expect(parseFromWindows({ t: "set_unlock", thumbprint: "tp", on: true })).toBeNull();
    // Can unlock counts only with Always allow.
    expect(parseFromWindows({ ...always, answer: "once" })).toMatchObject({ unlock: false });
    for (const bad of [
      { ...always, sid: "x" },
      { ...always, answer: "approved" },
      { ...always, unlock: "true" },
      { t: "banner_ready" },
      { t: "banner_ready", id: "1" },
    ])
      expect(parseFromWindows(bad)).toBeNull();
    for (const bad of [
      { t: "set_login", thumbprint: "tp" },
      { t: "set_login", thumbprint: "tp", on: 1 },
      { t: "remove_grant", thumbprint: "../tp" },
      { t: "remove_grant", thumbprint: "a".repeat(129) },
      { t: "enable" },
    ])
      expect(parseFromSettings(bad)).toBeNull();
    expect(parseDesktopHello({ t: "hello", v: 2, role: "agent" })).toBeNull();
    expect(parseDesktopHello({ t: "hello", v: 1, role: "rules" })).toBeNull();
  });

  it("shows only what the prompt and the banner hold", () => {
    const extra = parseToWindows({ t: "prompt", view: { ...prompt, html: "<b>" } });
    expect(extra).toEqual({ t: "prompt", view: prompt });
    expect(parseToWindows({ t: "prompt", view: { ...prompt, code: "<b>" } })).toBeNull();
    expect(parseToWindows({ t: "banner", view: banner })).toBeNull();
  });

  it("splits lines however the bytes are cut and stops at the first bad one", () => {
    const bytes = Buffer.concat([
      encodeDesktopLine({ t: "get" }),
      encodeDesktopLine({ t: "remove_grant", thumbprint: "tp" }),
    ]);
    const reader = new DesktopLineReader();
    const seen: Array<unknown> = [];
    for (const byte of bytes) reader.push(Uint8Array.of(byte), (value) => seen.push(value));
    expect(seen).toEqual([{ t: "get" }, { t: "remove_grant", thumbprint: "tp" }]);

    const most = Buffer.alloc(DESKTOP_MAX_LINE_BYTES, 0x20);
    most.write('{"t":"get"}');
    new DesktopLineReader().push(Buffer.concat([most, Buffer.from("\n")]), (value) =>
      expect(value).toEqual({ t: "get" }),
    );
    for (const bad of ["\n", "[]\n", "{\n", Buffer.concat([most, Buffer.from(" ")])]) {
      const broken = new DesktopLineReader();
      expect(() => broken.push(Buffer.from(bad), () => {})).toThrow(DesktopSocketError);
      expect(() => broken.push(bytes, () => {})).toThrow(DesktopSocketError);
    }
  });

  it("fits the state in one line without hiding a permission", () => {
    const entries = Array.from({ length: 500 }, (_, index) => audit(index));
    const fitted = fitDesktopState({ ...state, grants: [grant(1)], audit: entries })!;
    expect(encodeDesktopLine(fitted).length).toBeLessThanOrEqual(DESKTOP_MAX_LINE_BYTES + 1);
    expect(fitted.state.grants).toEqual([grant(1)]);
    expect(fitted.state.audit.length).toBeGreaterThan(50);
    expect(fitted.state.audit.at(-1)).toEqual(audit(499));

    // As many as the store keeps, in both lists.
    const most = Array.from({ length: 50 }, (_, index) => grant(index));
    const full = fitDesktopState({ ...state, grants: most, controlGrants: most, audit: entries })!;
    expect(full.state).toMatchObject({ grants: most, controlGrants: most });
    expect(full.state.audit).not.toHaveLength(0);

    const machine = { environmentId: "e".repeat(150), name: "n".repeat(80) };
    const many = Array.from({ length: 150 }, (_, index) => ({ ...grant(index), machine }));
    const plain = fitDesktopState({ ...state, grants: many })!;
    expect(plain.state.grants).toEqual(Array.from({ length: 150 }, (_, index) => grant(index)));

    const long = many.map((each) => ({ ...each, label: "x".repeat(400) }));
    expect(fitDesktopState({ ...state, grants: long })).toBeNull();
  });
});
