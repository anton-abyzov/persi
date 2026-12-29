// @vitest-environment jsdom
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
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
vi.mock("./ViewerFileActions", () => ({ ViewerFileActions: () => null }));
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
function Conversation({ names }: { names: string[] }) {
  const { dialogs, setExpandedImage } = useMediaPreviews(threadRef);
  return (
    <>
      {names.map((name) => (
        <button
          key={name}
          onClick={() =>
            setExpandedImage({ index: 0, images: [{ name, src: "/" + name, type: "video" }] })
          }
        >
          {name}
        </button>
      ))}
      {dialogs}
    </>
  );
}

it("keeps the side conversation's editor mounted through another reply and cancelled links", async () => {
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
