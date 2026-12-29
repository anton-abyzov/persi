// @vitest-environment jsdom
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ReportArtifactCard } from "./ReportArtifact";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
import { ViewerOverlayHost } from "../ViewerOverlayHost";
import { ToastProvider } from "../ui/toast";
import { stepOutOfViewerOverlay } from "../../lib/openInFront";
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
vi.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ capabilities: { editorIds: [] }, activate: vi.fn() }),
}));
vi.mock("~/editorPreferences", () => ({ usePreferredEditor: () => [null] }));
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
  const { dialogs, setExpandedImage } = useMediaPreviews(threadRef);
  return (
    <>
      {names.length > 1 && (
        <ReportArtifactCard
          text={"# Cut review\n\nLong reply"}
          fallbackTitle="Report"
          save={null}
          threadRef={threadRef}
        >
          <p>body</p>
        </ReportArtifactCard>
      )}
      {names.map((name) => (
        <button
          key={name}
          onClick={() =>
            setExpandedImage({
              index: 0,
              images: [
                {
                  name,
                  src: "/" + name,
                  type: "video",
                  actionsSource: { name, kind: "video", src: "/" + name, onOpenFile: openFile },
                },
              ],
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

it.each(["reply", "hide thread", "open file", "report", "card", "Close", "Close editor", "Escape"])(
  "protects the video editor during %s",
  async (action) => {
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
      if (!["report", "card", "open file"].includes(action)) await click("second.mp4");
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
      if (["report", "card", "Close", "Close editor", "Escape"].includes(action)) {
        const leave = async () => {
          if (action === "report") return click("Open report");
          if (action === "card")
            return act(async () => {
              document.querySelector<HTMLButtonElement>("[data-report-artifact] button")!.click();
            });
          if (action === "Close editor") return click(action);
          await act(async () => {
            if (action === "Close")
              document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
            else
              document.body.dispatchEvent(
                new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
              );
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
        if (action === "report" || action === "card")
          expect(useViewerOverlayStore.getState().active?.kind).toBe("Report");
        return;
      }
      if (action === "hide thread") {
        const toggle = async (label: string) => {
          const button = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
          expect(button).not.toBeNull();
          await act(async () => button!.click());
        };
        const revoke = vi.fn();
        vi.stubGlobal(
          "URL",
          class extends URL {
            static createObjectURL() {
              return "blob:comparison";
            }
            static revokeObjectURL = revoke;
          },
        );
        const input = document.querySelector<HTMLInputElement>('[aria-label="Add cuts"]')!;
        Object.defineProperty(input, "files", {
          value: [new File(["cut"], "alternate.mp4", { type: "video/mp4" })],
        });
        await act(() => {
          input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        const players = [...document.querySelectorAll<HTMLVideoElement>(".ve video")];
        expect(players).toHaveLength(2);
        players[0]!.currentTime = 7;
        await toggle("Hide thread");
        expect(note()).toBe(draft);
        expect(document.querySelector("aside[hidden]")).not.toBeNull();
        await toggle("Show thread");
        expect(note()).toBe(draft);
        expect(draft.value).toBe("Keep this shot");
        expect(document.querySelectorAll(".ve video")[0]).toBe(players[0]);
        expect(document.querySelectorAll(".ve video")[1]).toBe(players[1]);
        expect(players[0]!.currentTime).toBe(7);
        expect(revoke).not.toHaveBeenCalled();
        expect(discard).not.toHaveBeenCalled();
        return;
      }
      if (action === "open file") {
        const chooseFile = async () => {
          const more = document.querySelector<HTMLElement>('[aria-label="More actions"]')!;
          await act(async () => {
            more.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            more.click();
          });
          await vi.waitFor(() =>
            expect(document.querySelector('[role="menuitem"]')).not.toBeNull(),
          );
          const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((x) =>
            x.textContent?.includes("Open in file viewer"),
          );
          expect(item).toBeDefined();
          await act(async () => item!.click());
        };
        let answer!: (value: boolean) => void;
        discard.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              answer = resolve;
            }),
        );
        await chooseFile();
        expect(discard).toHaveBeenCalledTimes(1);
        expect(openFile).not.toHaveBeenCalled();
        expect(note()).toBe(draft);
        await act(async () => answer(false));
        expect(openFile).not.toHaveBeenCalled();
        expect(note()).toBe(draft);
        expect(draft.value).toBe("Keep this shot");
        discard.mockResolvedValueOnce(true);
        await chooseFile();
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
      await act(async () => {
        expect(await Promise.all([stepOutOfViewerOverlay(), stepOutOfViewerOverlay()])).toEqual([
          false,
          false,
        ]);
      });
      expect(discard).toHaveBeenCalledTimes(2);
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
  },
);
