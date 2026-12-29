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
import { ViewerOverlayRouteGuard } from "./ViewerOverlayRouteGuard";

const discard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../confirmDialog", () => ({ requestConfirmDialog: discard }));

it("asks before the route owning a video draft can unmount", async () => {
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
        <input data-unsaved-video defaultValue="Keep shot two" />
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
    const draft = box.querySelector("input");
    expect(draft).not.toBeNull();
    discard.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => {
      history.push("/other");
    });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(history.location.pathname).toBe("/work");
    expect(box.querySelector("input")).toBe(draft);
    expect(draft?.value).toBe("Keep shot two");
    await act(async () => {
      history.push("/other");
    });
    expect(history.location.pathname).toBe("/other");
    expect(box.querySelector("input")).toBeNull();
  } finally {
    await act(() => root.unmount());
    history.destroy();
    box.remove();
    vi.unstubAllGlobals();
  }
});
