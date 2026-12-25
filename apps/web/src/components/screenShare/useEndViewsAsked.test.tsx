// @vitest-environment jsdom
import type { ScreenShareEndViews } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useEndViewsAsked } from "./useEndViewsAsked";

function Viewer({ onClose }: { onClose: () => void }) {
  useEndViewsAsked("view-one-1", onClose);
  return null;
}

afterEach(() => {
  delete (window as { desktopBridge?: unknown }).desktopBridge;
});

it("closes the view when the app asks, and stops listening once it is gone (2034)", () => {
  const listeners = new Set<(asked: ScreenShareEndViews) => void>();
  const onEndViews = vi.fn((listener: (asked: ScreenShareEndViews) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  Object.assign(window, { desktopBridge: { screenShare: { onEndViews } } });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const first = vi.fn();
  const second = vi.fn();
  act(() => root.render(<Viewer onClose={first} />));
  // A new close callback on a later render is the one that runs, on the same subscription.
  act(() => root.render(<Viewer onClose={second} />));
  expect(onEndViews).toHaveBeenCalledOnce();
  const before = Date.now() + 1_500;
  // Another view of this page, and an ask that ran out before it came.
  for (const listener of listeners) listener({ tokens: ["view-two-2"], before });
  for (const listener of listeners) listener({ tokens: ["view-one-1"], before: Date.now() - 1 });
  expect(second).not.toHaveBeenCalled();
  for (const listener of listeners) listener({ tokens: ["view-two-2", "view-one-1"], before });
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledOnce();
  act(() => root.unmount());
  expect(listeners.size).toBe(0);
});

it("does nothing on a build or browser without the ask", () => {
  const root = createRoot(document.createElement("div"));
  const onClose = vi.fn();
  act(() => root.render(<Viewer onClose={onClose} />));
  act(() => root.unmount());
  expect(onClose).not.toHaveBeenCalled();
});
