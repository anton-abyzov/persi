// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
import VideoEditor from "./media/VideoEditor";
import { ViewerOverlayRouteGuard } from "./ViewerOverlayRouteGuard";

const discard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../confirmDialog", () => ({ requestConfirmDialog: discard }));

it("asks before the route owning a video draft can unmount", async () => {
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  const store = useViewerOverlayStore.getState();
  function Thread() {
    useEffect(() => {
      store.open({
        key: "draft",
        title: "cut.webm",
        kind: "Video",
        badge: null,
        detail: null,
        threadRef: null,
        origin: null,
        trail: [],
        onBack: null,
      });
      return () => store.close("draft");
    }, []);
    return (
      <div ref={store.setSlot}>
        <VideoEditor src="/cut.webm" name="cut.webm" />
      </div>
    );
  }
  const top = createRootRoute({
    component: () => (
      <>
        <Outlet />
        <ViewerOverlayRouteGuard />
      </>
    ),
  });
  const thread = createRoute({ getParentRoute: () => top, path: "/work", component: Thread });
  const other = createRoute({
    getParentRoute: () => top,
    path: "/other",
    component: () => <p>Other</p>,
  });
  const history = createMemoryHistory({ initialEntries: ["/work"] });
  const router = createRouter({ routeTree: top.addChildren([thread, other]), history });
  try {
    await act(async () => {
      await router.load();
      root.render(<RouterProvider router={router as never} />);
    });
    const editor = box.querySelector('[aria-label="Video editor"]');
    const video = box.querySelector("video")!;
    Object.defineProperties(video, {
      duration: { value: 12 },
      videoWidth: { value: 640 },
      videoHeight: { value: 360 },
    });
    await act(() => {
      video.dispatchEvent(new Event("loadedmetadata"));
    });
    const draft = box.querySelector<HTMLInputElement>('[aria-label="Timed comment"]')!;
    const typeNote = (text: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          draft,
          text,
        );
        draft.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await typeNote("Keep shot two");
    await act(() => draft.form!.requestSubmit());
    expect(draft.value).toBe("");
    expect(box.textContent).toContain("Keep shot two");
    await typeNote("And the intro");
    let answer!: (confirmed: boolean) => void;
    discard.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    await act(async () => {
      history.push("/other");
    });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(history.location.pathname).toBe("/work");
    expect(box.querySelector('[aria-label="Video editor"]')).toBe(editor);
    await act(async () => answer(false));
    expect(history.location.pathname).toBe("/work");
    expect(box.querySelector('[aria-label="Timed comment"]')).toBe(draft);
    expect(draft.value).toBe("And the intro");
    expect(box.textContent).toContain("Keep shot two");
    discard.mockResolvedValueOnce(true);
    await act(async () => {
      history.push("/other");
    });
    expect(discard).toHaveBeenCalledTimes(2);
    expect(history.location.pathname).toBe("/other");
    expect(box.textContent).toBe("Other");
    expect(draft.isConnected).toBe(false);
    expect(editor?.isConnected).toBe(false);
  } finally {
    await act(() => root.unmount());
    Element.prototype.scrollIntoView = scroll;
    history.destroy();
    box.remove();
    vi.unstubAllGlobals();
  }
});
