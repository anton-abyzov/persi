// @vitest-environment jsdom
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useViewerOverlay, useViewerOverlayStore } from "~/viewerOverlayStore";
import { ViewerOverlayHost } from "../ViewerOverlayHost";
import { ToastProvider } from "../ui/toast";
import { stepOutOfViewerOverlay } from "../../lib/openInFront";
import { protectActiveVideo } from "../media/protectVideoSession";
import { useMediaPreviews } from "./useMediaPreviews";

vi.mock("@tanstack/react-router", () => ({ useParams: () => ({}) }));
const discard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: discard }));
vi.mock("../ChatView.logic", () => ({ revokeBlobPreviewUrl: vi.fn() }));
vi.mock("~/state/entities", () => ({
  useProject: () => null,
  useThreadShell: () => null,
  useThreadProjection: () => null,
}));
vi.mock("./ViewerLinkedPane", () => ({
  ViewerLinkedPane: () => null,
  viewerLinkHeader: () => null,
}));
vi.mock("./ArtifactViewer", () => ({ ArtifactViewer: () => null }));
vi.mock("./ThreadArtifacts", () => ({
  ThreadArtifactStrip: () => null,
  useThreadViewables: () => [],
}));
vi.mock("./ViewerFileActions", () => ({
  ViewerFileActions: ({ menuItems }: { menuItems: ReactNode }) => <>{menuItems}</>,
}));
vi.mock("../ui/menu", () => ({
  MenuItem: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
}));
vi.mock("../media/MediaVideoPlayer", () => ({ MediaVideoPlayer: () => null }));
vi.mock("../media/MediaActions", () => ({
  MediaActions: ({ children }: { children: ReactNode }) => <>{children}</>,
  useMediaActions: () => ({ canReadMedia: true }),
}));
vi.mock("../../assets/assetUrls", () => ({
  useAssetUrlState: () => ({ _tag: "Loading" }),
  useAssetUrlRefresh: () => vi.fn(),
}));

const threadRef = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
const openFile = vi.fn();
function Conversation({ names }: { names: string[] }) {
  const [report, setReport] = useState(false);
  useViewerOverlay({ open: report, kind: "Report", title: "Review", threadRef, onClose: () => setReport(false) });
  const { dialogs, setExpandedImage } = useMediaPreviews(threadRef);
  return (
    <>
      {names.length > 1 && <button onClick={() => setReport(true)}>Review report</button>}
      {names.map((name) => (
        <button
          key={name}
          onClick={() =>
            setExpandedImage({
              index: 0,
              images: [{
                name,
                src: "/" + name,
                type: "video",
                actionsSource: { name, kind: "video", src: "/" + name, onOpenFile: openFile },
              }],
            })
          }
        >
          {name}
        </button>
      ))}
      {dialogs}
    </>
  );
}

it.each(["reply", "hide thread", "open file", "report", "Close", "Close editor", "Escape"])("protects a side editor during %s", async (action) => {
  discard.mockReset();
  openFile.mockReset();
  useViewerOverlayStore.getState().setThreadCollapsed(false);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label,
    );
    expect(button, label).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () =>
      root.render(
        <ToastProvider>
          <Conversation names={["first.mp4"]} />
          <ViewerOverlayHost
            renderThread={() => <Conversation names={["second.mp4", "third.mp4"]} />}
          />
        </ToastProvider>,
      ),
    );
    await click("first.mp4");
    await click("second.mp4");
    await click("Edit video");
    const note = () => document.querySelector<HTMLInputElement>('[aria-label="Timed comment"]');
    await act(async () => {
      await import("../media/VideoEditor");
    });
    const draft = note()!;
    expect(draft).not.toBeNull();
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        draft,
        "Keep this shot",
      );
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (["report", "Close", "Close editor", "Escape"].includes(action)) {
      const leave = async () => {
        if (action === "report") return click("Review report");
        if (action === "Close editor") return click(action);
        await act(async () => {
          if (action === "Close") document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
          else document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
      };
      discard.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await leave();
      expect(discard).toHaveBeenCalledTimes(1);
      expect(note()).toBe(draft);
      expect(draft.value).toBe("Keep this shot");
      await leave();
      expect(discard).toHaveBeenCalledTimes(2);
      expect(draft.isConnected).toBe(false);
      if (action === "report") expect(useViewerOverlayStore.getState().active?.title).toBe("Review");
      return;
    }
    if (action === "hide thread") {
      const toggle = async (label: string) => {
        const button = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
        expect(button).not.toBeNull();
        await act(async () => button!.click());
      };
      await toggle("Hide thread");
      expect(note()).toBe(draft);
      expect(document.querySelector("aside[hidden]")).not.toBeNull();
      await toggle("Show thread");
      expect(note()).toBe(draft);
      expect(draft.value).toBe("Keep this shot");
      expect(discard).not.toHaveBeenCalled();
      return;
    }
    if (action === "open file") {
      let answer!: (value: boolean) => void;
      discard.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
      await click("Open in file viewer");
      expect(discard).toHaveBeenCalledTimes(1);
      expect(openFile).not.toHaveBeenCalled();
      expect(note()).toBe(draft);
      await act(async () => answer(false));
      expect(openFile).not.toHaveBeenCalled();
      expect(note()).toBe(draft);
      expect(draft.value).toBe("Keep this shot");
      discard.mockResolvedValueOnce(true);
      await click("Open in file viewer");
      expect(openFile).toHaveBeenCalledTimes(1);
      expect(draft.isConnected).toBe(false);
      return;
    }
    await click("third.mp4");
    const close = document.querySelector<HTMLButtonElement>('[aria-label="Close video preview"]');
    expect(close).not.toBeNull();
    expect(note()).toBe(draft);
    await act(async () => close!.click());
    expect(note()).toBe(draft);
    expect(useViewerOverlayStore.getState().active?.title).toBe("second.mp4");
    discard.mockResolvedValue(false);
    expect(await stepOutOfViewerOverlay()).toBe(false);
    const replace = vi.fn();
    await act(async () => {
      protectActiveVideo(replace);
      protectActiveVideo(replace);
    });
    expect(discard).toHaveBeenCalledTimes(2);
    expect(replace).not.toHaveBeenCalled();
    expect(note()).toBe(draft);
    expect(draft.value).toBe("Keep this shot");
    discard.mockResolvedValueOnce(true);
    await act(async () => {
      expect(await stepOutOfViewerOverlay()).toBe(true);
    });
    expect(useViewerOverlayStore.getState().active).toBeNull();
  } finally {
    await act(() => root.unmount());
    box.remove();
    Element.prototype.scrollIntoView = scroll;
    vi.unstubAllGlobals();
  }
});
