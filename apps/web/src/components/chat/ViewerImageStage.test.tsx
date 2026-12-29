// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
import { ViewerImageStage } from "./ViewerImageStage";

vi.mock("./ZoomableImage", () => ({ MAX_ZOOM: 4, ZoomableImage: () => null }));

it("closes an image over another viewer without closing that viewer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  const store = useViewerOverlayStore.getState();
  store.open({
    key: "video",
    title: "intro.mp4",
    kind: "Video",
    badge: null,
    detail: null,
    threadRef: null,
    origin: null,
    trail: [],
    onBack: null,
  });
  store.showLinked({ kind: "file", file: { path: "frame.png" } } as never);
  await act(() =>
    root.render(<ViewerImageStage src="/frame.png" name="frame.png" onError={() => {}} />),
  );
  const close = () =>
    act(async () => box.querySelector<HTMLButtonElement>("[data-viewer-image-close]")!.click());
  await close();
  expect(useViewerOverlayStore.getState().linked).toBeNull();
  expect(useViewerOverlayStore.getState().active?.title).toBe("intro.mp4");
  await close();
  expect(useViewerOverlayStore.getState().active).toBeNull();
  await act(() => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});
