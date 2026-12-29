// @vitest-environment jsdom
import { SCREEN_SHARE_RECORD } from "@specweave-studio/contracts";
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ScreenViewerView } from "./ScreenViewer";
import { ScreenViewerClaimView } from "./ScreenViewerNotice";
import {
  initialScreenViewer,
  reduceScreenViewer,
  type ScreenViewerEvent,
  type ScreenViewerModel,
} from "./screenViewer.logic";

const NOW = 1_000_000;
const play = (events: ReadonlyArray<ScreenViewerEvent>): ScreenViewerModel =>
  events.reduce<ScreenViewerModel>(
    (model, event) => reduceScreenViewer(model, event).model,
    initialScreenViewer(NOW),
  );
const noop = () => {};
const buttons = (host: Element) =>
  [...host.querySelectorAll("button")].map((button) => button.textContent);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const view = (model: ScreenViewerModel, onTakeOver?: (token: string) => void) =>
  act(() =>
    root.render(
      createElement(ScreenViewerView, {
        model,
        machine: "studio-host",
        now: NOW,
        canvasRef: createRef<HTMLCanvasElement>(),
        onTypedCode: noop,
        onChooseDisplay: noop,
        onEnd: noop,
        onClose: noop,
        onRetry: noop,
        ...(onTakeOver === undefined ? {} : { onTakeOver }),
        onForgetKey: noop,
      }),
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("moves focus from the button that ended the view to the notice, never to an action", () => {
  const connecting = play([]);
  view(connecting);
  const cancel = host.querySelector<HTMLButtonElement>("header button")!;
  expect(cancel.textContent).toBe("Cancel");
  cancel.focus();
  view(reduceScreenViewer(connecting, { t: "end_here" }).model);
  const notice = host.querySelector<HTMLElement>("[data-screen-message]")!;
  expect(document.activeElement).toBe(notice);
  expect(notice.getAttribute("role")).toBe("status");
  expect(document.getElementById(notice.getAttribute("aria-labelledby")!)?.textContent).toBe(
    "You ended the view",
  );
  // One of each: the header gives its button up, the notice keeps the actions.
  expect(host.querySelector("header button")).toBeNull();
  expect(buttons(host)).toEqual(["View again", "Close"]);
});

it("leaves focus alone when it is outside the viewer as a view ends", () => {
  const elsewhere = document.body.appendChild(document.createElement("input"));
  try {
    view(play([]));
    elsewhere.focus();
    view(play([{ t: "closed", code: 1006, reason: "", opened: true }]));
    expect(document.activeElement).toBe(elsewhere);
    expect(host.querySelector("[data-screen-message]")).not.toBeNull();
  } finally {
    elsewhere.remove();
  }
});

it("keeps a waiting notice out of the tab order and offers only the end's own actions", () => {
  view(play([]));
  expect(host.querySelector("[data-screen-message]")?.hasAttribute("tabindex")).toBe(false);
  view(play([{ t: "no_device_key" }]));
  expect(buttons(host)).toEqual(["Close"]);
  view(play([{ t: "handshake_failed", failure: "machine_key_changed" }]));
  expect(buttons(host)).toEqual(["Forget saved key and view again", "Close"]);
});

it("never tells two tones apart by colour alone", () => {
  const mark = () => host.querySelector("[data-screen-message] svg")!.getAttribute("class");
  const live: ScreenViewerEvent = {
    t: "record",
    type: SCREEN_SHARE_RECORD.state,
    data: new TextEncoder().encode(
      JSON.stringify({
        phase: "live",
        displays: [{ id: "1", label: "Display", primary: true }],
        displayId: "1",
        endsAt: NOW + 60_000,
        features: [],
      }),
    ),
    now: NOW,
  };
  const handshake: ScreenViewerEvent = {
    t: "handshake",
    code: "482913",
    machineKey: "key",
    pinned: true,
  };
  const locked: ScreenViewerEvent = {
    ...live,
    data: new TextEncoder().encode(JSON.stringify({ phase: "locked" })),
  };
  view(play([handshake, live, locked]));
  expect(host.querySelector("[data-screen-message]")?.getAttribute("data-screen-tone")).toBe(
    "caution",
  );
  const lockedMark = mark();
  view(play([handshake, live, { t: "end_here" }]));
  expect(mark()).not.toBe(lockedMark);
});

it("gives each claim state its exit", () => {
  const claim = (state: "asking" | "failed" | "elsewhere") => {
    act(() =>
      root.render(
        createElement(ScreenViewerClaimView, {
          claim: state,
          machine: "studio-host",
          onRetry: noop,
          onClose: noop,
        }),
      ),
    );
    return buttons(host);
  };
  expect(claim("asking")).toEqual([]);
  expect(claim("failed")).toEqual(["View again", "Close"]);
  expect(claim("elsewhere")).toEqual(["Close"]);
  // Nothing else holds the keyboard, so it starts at the notice and Tab reaches Close.
  expect(document.activeElement).toBe(host.querySelector("[data-screen-elsewhere]"));
  expect(host.querySelector("[data-screen-elsewhere]")?.getAttribute("data-screen-elsewhere")).toBe(
    "elsewhere",
  );
});

it("says nothing was opened when Touch ID was not confirmed, and offers View again (2101)", () => {
  const retry = vi.fn();
  act(() =>
    root.render(
      createElement(ScreenViewerClaimView, {
        claim: "not_confirmed",
        machine: "studio-host",
        onRetry: retry,
        onClose: noop,
      }),
    ),
  );
  const notice = host.querySelector("[data-screen-elsewhere]")!;
  expect(notice.textContent).toContain("open the screen of studio-host. Nothing was opened.");
  expect(buttons(host)).toEqual(["View again", "Close"]);
  act(() => host.querySelector<HTMLButtonElement>("[data-screen-elsewhere] button")!.click());
  expect(retry).toHaveBeenCalledTimes(1);
});

it("offers Take over instead of View again when the host grants a take-over token (2090)", () => {
  const token = "takeover_token_0123456789";
  const takeOver = vi.fn();
  const handshake: ScreenViewerEvent = {
    t: "handshake",
    code: "482913",
    machineKey: "key",
    pinned: true,
  };
  const busyViewing = (withToken: boolean): ScreenViewerEvent => ({
    t: "record",
    type: SCREEN_SHARE_RECORD.state,
    data: new TextEncoder().encode(
      JSON.stringify({
        phase: "ended",
        reason: "busy",
        busy: "viewing",
        ...(withToken ? { takeOver: token } : {}),
      }),
    ),
    now: NOW,
  });
  const connecting = play([]);
  view(connecting, takeOver);
  host.querySelector<HTMLButtonElement>("header button")?.focus();
  view(play([handshake, busyViewing(true)]), takeOver);
  expect(buttons(host)).toEqual(["Take over", "Close"]);
  // Focus still lands on the notice, never on Take over.
  expect(document.activeElement).toBe(host.querySelector("[data-screen-message]"));
  const takeOverButton = host.querySelector<HTMLButtonElement>("[data-screen-take-over]")!;
  act(() => takeOverButton.click());
  expect(takeOver).toHaveBeenCalledWith(token);
  // Without a token, the viewer shows the ordinary View again button.
  view(play([handshake, busyViewing(false)]), takeOver);
  expect(buttons(host)).toEqual(["View again", "Close"]);
});
