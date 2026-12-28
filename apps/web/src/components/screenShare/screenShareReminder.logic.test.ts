// @vitest-environment jsdom
import type { ScreenSharePendingAsk } from "@specweave-studio/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ScreenShareReminder } from "./ScreenShareReminder";
import { screenShareReminderModel } from "./screenShareReminder.logic";

const ask = (over: Partial<ScreenSharePendingAsk> = {}): ScreenSharePendingAsk => ({
  id: "ask-00000001",
  label: "Work laptop",
  shortId: "AB12",
  at: "2026-01-02T03:04:05.000Z",
  missing: "off",
  ...over,
});

describe("screenShareReminderModel (2081)", () => {
  it("names the device and offers the switch only when sharing is off", () => {
    const model = screenShareReminderModel(ask());
    expect(model.title).toEqual({
      text: "{device} wants to view this Mac's screen",
      params: { device: "Work laptop" },
    });
    expect(model.body.text).toBe(
      "Screen sharing is off here. Turning it on asks for Touch ID or your password.",
    );
    expect(model.action).toEqual({ kind: "turn-on", label: "Turn on…" });
  });

  it("opens settings for a permission, which only macOS can grant", () => {
    const settings = { kind: "open-settings", label: "Open Screen sharing" };
    const recording = screenShareReminderModel(ask({ missing: "screen_recording" }));
    expect(recording.body.text).toContain("Screen Recording");
    expect(recording.title.text).toBe("{device} wants to view this Mac's screen");
    expect(recording.action).toEqual(settings);
    const control = screenShareReminderModel(
      ask({ missing: "control", controlList: "accessibility" }),
    );
    // Viewing already works there.
    expect(control.title).toEqual({
      text: "{device} wants to control this Mac",
      params: { device: "Work laptop" },
    });
    expect(control.body.params).toEqual({ permission: "Accessibility" });
    expect(control.action).toEqual(settings);
    // An app that does not name the list still gets a sentence.
    expect(screenShareReminderModel(ask({ missing: "control" })).body.params?.permission).toContain(
      "Accessibility",
    );
  });
});

describe("ScreenShareReminder (2081)", () => {
  let root: Root | undefined;
  const box = document.createElement("div");
  const visible = (state: "visible" | "hidden") =>
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  const show = async (screenShare: object, covered = false) => {
    Object.assign(window, { desktopBridge: { screenShare } });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    root ??= createRoot(box);
    const onOpenSettings = vi.fn();
    await act(async () =>
      root?.render(createElement(ScreenShareReminder, { covered, onOpenSettings })),
    );
    return onOpenSettings;
  };
  const press = (hook: string) =>
    act(async () =>
      box.querySelector<HTMLButtonElement>(`[data-screen-share-reminder-${hook}]`)?.click(),
    );

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    delete (window as { desktopBridge?: unknown }).desktopBridge;
    vi.restoreAllMocks();
  });

  it("shows nothing on a build that keeps no asks", async () => {
    await show({});
    expect(box.innerHTML).toBe("");
  });

  it("tells the app once, and only when a person could see it", async () => {
    const askShown = vi.fn(async () => {});
    const bridge = { pendingAsk: async () => ask(), answerAsk: vi.fn(), askShown };
    visible("visible");
    await show(bridge, true);
    expect(box.textContent).toContain("Work laptop wants to view");
    expect(askShown).not.toHaveBeenCalled();
    visible("hidden");
    await show(bridge);
    expect(askShown).not.toHaveBeenCalled();
    visible("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(askShown.mock.calls).toEqual([["ask-00000001"]]);
  });

  it("stays after a cancelled prompt and goes once the app says so", async () => {
    visible("visible");
    let settle: (next: ScreenSharePendingAsk | null) => void = () => {};
    const answerAsk = vi.fn(
      (_choice: string) =>
        new Promise<ScreenSharePendingAsk | null>((resolve) => (settle = resolve)),
    );
    await show({ pendingAsk: async () => ask(), answerAsk });
    await press("action");
    expect(answerAsk).toHaveBeenLastCalledWith("turn-on");
    expect([...box.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);
    await act(async () => settle(ask()));
    expect([...box.querySelectorAll("button")].some((button) => button.disabled)).toBe(false);
    await press("dismiss");
    expect(answerAsk).toHaveBeenLastCalledWith("not-now");
    await act(async () => settle(null));
    expect(box.innerHTML).toBe("");
  });

  it("follows the app's push, and a permission only opens settings", async () => {
    visible("visible");
    let push: (next: ScreenSharePendingAsk | null) => void = () => {};
    const answerAsk = vi.fn();
    const onOpenSettings = await show({
      // A read that never ends must not hide what the app says meanwhile.
      pendingAsk: () => new Promise(() => {}),
      onPendingAsk: (listener: typeof push) => {
        push = listener;
        return () => {};
      },
      answerAsk,
    });
    await act(async () => push(ask({ missing: "screen_recording" })));
    await press("action");
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(answerAsk).not.toHaveBeenCalled();
  });
});
