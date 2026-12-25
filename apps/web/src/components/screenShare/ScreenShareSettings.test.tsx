// @vitest-environment jsdom
/**
 * 1490 AC-12: Settings shows each screen sharing attempt with start and end
 * times, reason, and access to all stored attempts beyond the first eight.
 */
import type { ScreenShareAuditEntry, ScreenShareLocalState } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ScreenShareSettingsView } from "./ScreenShareSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An entry with these fields replaced; a field given as undefined is left out. */
const makeEntry = (
  index: number,
  overrides: {
    readonly [K in keyof ScreenShareAuditEntry]?: ScreenShareAuditEntry[K] | undefined;
  } = {},
): ScreenShareAuditEntry => {
  const entry: Record<string, unknown> = {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    at: `2026-12-18T12:${String(index).padStart(2, "0")}:00.000Z`,
    label: `Laptop ${index}`,
    shortId: `${String(index).padStart(4, "0")}`,
    mode: "view",
    outcome: "allowed_once",
    startedAt: `2026-12-18T12:${String(index).padStart(2, "0")}:00.000Z`,
    endedAt: `2026-12-18T12:${String(index).padStart(2, "0")}:30.000Z`,
    reason: "viewer_ended",
    ...overrides,
  };
  for (const key of Object.keys(entry)) if (entry[key] === undefined) delete entry[key];
  return entry as ScreenShareAuditEntry;
};

const baseState = (audit: ReadonlyArray<ScreenShareAuditEntry>): ScreenShareLocalState => ({
  supported: true,
  enabled: true,
  link: "attached",
  screenRecording: true,
  storeHealthy: true,
  storeWritable: true,
  grants: [],
  audit,
  active: null,
});

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root !== null) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function renderSettings(audit: ReadonlyArray<ScreenShareAuditEntry>) {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => {
    root!.render(
      <ScreenShareSettingsView
        place="here"
        state={baseState(audit)}
        busy={false}
        onSetEnabled={() => undefined}
        onRemoveGrant={() => undefined}
      />,
    );
  });
  return container;
}

describe("ScreenShareSettingsView audit list (1490 AC-12)", () => {
  it("shows start and end times and device_removed reason for session attempts", () => {
    const host = renderSettings([
      makeEntry(1, { reason: "device_removed" }),
      makeEntry(2, { endedAt: undefined, reason: undefined }),
      makeEntry(3, {
        outcome: "refused",
        startedAt: undefined,
        endedAt: "2026-12-18T12:03:00.000Z",
        reason: "denied",
      }),
    ]);

    const items = host.querySelectorAll("[data-screen-share-session]");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain("device removed");
    expect(items[0]?.querySelector("[data-screen-share-session-times]")?.textContent).toContain(
      " to ",
    );
    expect(items[1]?.querySelector("[data-screen-share-session-times]")?.textContent).toContain(
      "Started ",
    );
    expect(
      items[2]?.querySelector("[data-screen-share-session-times]")?.textContent?.trim(),
    ).not.toBe("");
    expect(host.querySelector("[data-screen-share-sessions-toggle]")).toBeNull();
  });

  it("lets the owner expand beyond the first eight stored attempts and collapse back", () => {
    const entries = Array.from({ length: 12 }, (_, index) => makeEntry(index + 1));
    const host = renderSettings(entries);

    expect(host.querySelectorAll("[data-screen-share-session]")).toHaveLength(8);
    const toggle = host.querySelector<HTMLButtonElement>("[data-screen-share-sessions-toggle]");
    expect(toggle?.textContent).toBe("Show all 12 attempts");

    act(() => {
      toggle?.click();
    });
    expect(host.querySelectorAll("[data-screen-share-session]")).toHaveLength(12);
    expect(toggle?.textContent).toBe("Show fewer");

    act(() => {
      toggle?.click();
    });
    expect(host.querySelectorAll("[data-screen-share-session]")).toHaveLength(8);
  });
});

describe("Settings on a Linux machine (2018)", () => {
  const show = (over: Partial<ScreenShareLocalState>) => {
    const calls: Array<string> = [];
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() =>
      root!.render(
        <ScreenShareSettingsView
          place="here"
          state={{ ...baseState([]), platform: "linux", systemService: "on", ...over }}
          busy={false}
          onSetEnabled={(on) => calls.push(`enabled:${on}`)}
          onRemoveGrant={() => undefined}
          onSetUnlock={(id, on) => calls.push(`unlock:${id}:${on}`)}
          onSetLogin={(id, on) => calls.push(`login:${id}:${on}`)}
        />,
      ),
    );
    const at = (name: string) => container!.querySelector<HTMLElement>(`[${name}]`);
    return { calls, at, text: () => container!.textContent ?? "" };
  };
  const grant = {
    thumbprint: "device-1",
    label: "Laptop",
    shortId: "A1B2",
    grantedAt: "2026-12-18T12:00:00.000Z",
    lastUsedAt: "2026-12-18T12:00:00.000Z",
  };

  it("keeps sign-in at the login screen apart from Can unlock, and off until it is given", () => {
    const page = show({ grants: [grant], controlGrants: [grant], unlockGrants: [grant] });
    const login = page.at("data-screen-share-login-grant")!;
    expect(login.getAttribute("aria-checked")).toBe("false");
    expect(page.at("data-screen-share-unlock-grant")!.getAttribute("aria-checked")).toBe("true");
    act(() => login.click());
    expect(page.calls).toEqual(["login:device-1:true"]);
    expect(page.text()).not.toMatch(/Mac\b|macOS|Touch ID|System Settings|FileVault/);
  });

  it("offers the switch only where it can work, and off when the service does not answer", () => {
    for (const systemService of ["not_installed", "other_user"] as const) {
      const page = show({ supported: false, enabled: false, systemService });
      act(() => page.at("data-screen-share-switch")!.click());
      expect(page.calls).toEqual([]);
      expect(page.at("data-screen-share-notice")).not.toBeNull();
      // Its devices are not known here, so none is claimed.
      expect(page.at("data-screen-share-grants")).toBeNull();
      act(() => root!.unmount());
      container!.remove();
    }
    const silent = show({ enabled: false, systemService: "not_answering" });
    act(() => silent.at("data-screen-share-switch")!.click());
    expect(silent.calls).toEqual(["enabled:false"]);
  });
});
