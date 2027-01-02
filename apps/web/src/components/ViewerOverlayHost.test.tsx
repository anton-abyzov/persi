// @vitest-environment jsdom

import { createPortal } from "react-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@specweave-studio/contracts";

import { useViewerOverlay, useViewerOverlayStore } from "~/viewerOverlayStore";

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({}),
}));
vi.mock("~/state/entities", () => ({
  useProject: () => null,
  useThreadShell: () => null,
}));
vi.mock("./chat/ViewerLinkedPane", () => ({
  ViewerLinkedPane: () => <div data-mock-linked="true" />,
  viewerLinkHeader: (target: { kind: string; file?: { path: string } }) => ({
    title: target.file?.path.split("/").at(-1) ?? "PR",
    kind: target.kind === "file" ? "Document" : "Pull request",
    badge: "MD",
    detail: null,
  }),
}));
const confirmDiscard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../confirmDialog", () => ({ requestConfirmDialog: confirmDiscard }));
vi.mock("./chat/ArtifactViewer", () => ({
  // Like the real viewer, it names its thread; without one the host drops it.
  ArtifactViewer: (props: { threadRef: ScopedThreadRef; onClose: () => void }) => {
    const slots = useViewerOverlay({ ...props, open: true, title: "Storyboard", kind: "Report" });
    return slots ? <div data-picked="true" /> : null;
  },
}));
vi.mock("./chat/ThreadArtifacts", () => ({
  ThreadArtifactStrip: ({ onOpen }: { onOpen: (key: string) => void }) => (
    <button data-render onClick={() => onOpen("html")}>
      Storyboard
    </button>
  ),
  useThreadViewables: () => [{ key: "html", name: "storyboard.html", kind: "html" }],
}));
vi.mock("./chat/OverlayThread", () => ({
  OverlayThread: () => null,
  useThreadCwd: () => null,
}));

import VideoEditor from "./media/VideoEditor";
import { RightPanelSheet } from "./RightPanelSheet";
import { ToastProvider } from "./ui/toast";
import { ViewerOverlayHost } from "./ViewerOverlayHost";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useViewerOverlayStore.setState({
    active: null,
    linked: null,
    linkedHistory: [],
    linkedFocusHistory: [],
    linkedFrom: null,
    threadCollapsed: false,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows stack depth badge, clickable breadcrumb trail, and offsets top-right toasts below the overlay header", async () => {
  await act(() =>
    root.render(
      <ToastProvider position="top-right">
        <ViewerOverlayHost />
      </ToastProvider>,
    ),
  );

  const viewportClosed = document.querySelector('[data-slot="toast-viewport"]');
  expect(viewportClosed).not.toBeNull();
  expect(viewportClosed?.getAttribute("data-viewer-overlay-open")).toBeNull();

  await act(() => {
    useViewerOverlayStore.getState().open({
      key: "trial-lab",
      title: "trial-lab.html",
      kind: "HTML",
      badge: "HTML",
      detail: null,
      threadRef: null,
      origin: "Interview prep",
      trail: [],
      onBack: null,
    });
  });

  const viewportOpen = document.querySelector('[data-slot="toast-viewport"]');
  expect(viewportOpen?.getAttribute("data-viewer-overlay-open")).toBe("true");
  expect(viewportOpen?.className).toContain("top-[6.5rem]");
  expect(document.querySelector("[data-viewer-depth]")).toBeNull();

  await act(() => {
    useViewerOverlayStore.getState().showLinked({
      kind: "file",
      file: {
        environmentId: "env-1" as EnvironmentId,
        threadRef: null,
        cwd: "/repo",
        path: "docs/field-guide.md",
        line: undefined,
      },
    });
    useViewerOverlayStore.getState().showLinked({
      kind: "file",
      file: {
        environmentId: "env-1" as EnvironmentId,
        threadRef: null,
        cwd: "/repo",
        path: "docs/checklist.md",
        line: undefined,
      },
    });
  });

  const depthBadge = document.querySelector("[data-viewer-depth]");
  expect(depthBadge?.getAttribute("data-viewer-depth")).toBe("3");
  expect(depthBadge?.textContent).toBe("3 levels");

  // Click the base trail button to jump straight back to depth 0.
  const baseButton = Array.from(document.querySelectorAll(".viewer-overlay-crumb-btn")).find(
    (button) => button.textContent === "trial-lab.html",
  ) as HTMLButtonElement | undefined;
  expect(baseButton).toBeDefined();
  await act(() => baseButton!.click());
  expect(useViewerOverlayStore.getState().linked).toBeNull();
  expect(document.querySelector("[data-viewer-depth]")).toBeNull();
});

it("keeps a video draft when a rendered artifact is cancelled and opens it only on discard", async () => {
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  try {
    function Session() {
      const [open, setOpen] = useState(true);
      const slots = useViewerOverlay({
        open,
        title: "base.webm",
        kind: "Video",
        threadRef: { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId },
        onClose: () => setOpen(false),
      });
      return (
        <ToastProvider>
          <ViewerOverlayHost renderThread={() => null} />
          {slots && createPortal(<VideoEditor src="/base.webm" name="base.webm" />, slots.content)}
        </ToastProvider>
      );
    }
    await act(() => root.render(<Session />));
    const draft = document.querySelector<HTMLInputElement>('[aria-label="Timed comment"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        draft,
        "Keep this shot",
      );
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const open = () => document.querySelector<HTMLButtonElement>("[data-render]")!.click();
    confirmDiscard.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => open());
    expect(confirmDiscard).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-picked]")).toBeNull();
    expect(document.querySelector('[aria-label="Timed comment"]')).toBe(draft);
    expect(draft.value).toBe("Keep this shot");
    await act(async () => open());
    expect(document.querySelector("[data-picked]")).not.toBeNull();
    expect(draft.isConnected).toBe(false);
  } finally {
    Element.prototype.scrollIntoView = scroll;
  }
});

it("folds the thread away unless it owns what is open, and a tile replaces a linked file", async () => {
  const threadRef = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
  const { open, setThreadCollapsed, showLinked } = useViewerOverlayStore.getState();
  const entry = { title: "Report", kind: "Report", badge: null, detail: null, threadRef };
  const rest = { origin: null, trail: [], onBack: null };
  await act(() => root.render(<ViewerOverlayHost renderThread={() => <p data-side />} />));
  await act(() => open({ key: "report", ...entry, ...rest }));
  const side = () => document.querySelector("[data-side]");
  expect(side()).not.toBeNull();
  await act(() => setThreadCollapsed(true));
  expect(side()).toBeNull();
  await act(() => setThreadCollapsed(false));
  await act(() => open({ key: "video", ...entry, ...rest, beside: true }));
  const owner = side();
  await act(() => setThreadCollapsed(true));
  expect(side()).toBe(owner);
  expect(owner!.closest("aside")!.hasAttribute("inert")).toBe(true);
  await act(() => setThreadCollapsed(false));

  const tile = () =>
    act(async () => document.querySelector<HTMLButtonElement>("[data-render]")!.click());
  await tile();
  expect(document.querySelector("[data-picked]")).not.toBeNull();
  const file = { environmentId: threadRef.environmentId, threadRef, cwd: "/", path: "notes.md" };
  await act(() => showLinked({ kind: "file", file } as never));
  expect(document.querySelector("[data-mock-linked]")).not.toBeNull();
  await tile();
  expect(document.querySelector("[data-mock-linked]")).toBeNull();
});

it("keeps the keyboard in the viewer when the thread beside it has its side panel open", async () => {
  const closePanel = vi.fn();
  const panel = (
    <RightPanelSheet open animationDurationMs={0} onClose={closePanel}>
      <button type="button">Panel tab</button>
    </RightPanelSheet>
  );
  const threadRef = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
  const entry = { title: "clip.webm", kind: "Video", badge: null, detail: null, threadRef };
  await act(() => root.render(<ViewerOverlayHost renderThread={() => panel} />));
  await act(() =>
    useViewerOverlayStore
      .getState()
      .open({ key: "video", ...entry, origin: null, trail: [], onBack: null }),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  const header = document.querySelector(".viewer-overlay-head")!;
  expect(header.closest('[aria-hidden="true"]')).toBeNull();
  expect(document.activeElement?.closest("[data-viewer-overlay]")).not.toBeNull();
  await act(() =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  expect(useViewerOverlayStore.getState().active).toBeNull();
  expect(closePanel).not.toHaveBeenCalled();
});
