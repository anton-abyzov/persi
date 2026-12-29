// @vitest-environment jsdom
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useViewerOverlayStore } from "~/viewerOverlayStore";
import { ViewerOverlayHost } from "../ViewerOverlayHost";
import { ToastProvider } from "../ui/toast";
import { useMediaPreviews } from "./useMediaPreviews";
import { SavedVideoEdits } from "../media/SavedVideoEdits";
import { setVideoEditStorage } from "../media/videoEdits";
import { memoryVideoEditStorage } from "../media/videoEditStorage.testing";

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
const names = ["intro.mp4", "other.mp4"];
function Conversation() {
  const { dialogs, setExpandedImage } = useMediaPreviews(threadRef);
  return (
    <>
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
                  actionsSource: { name, kind: "video", src: "/" + name },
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
/** The shell, and the page of a thread that another machine can archive or delete. */
const App = ({ thread }: { thread: boolean }) => (
  <ToastProvider>
    {thread ? <Conversation /> : <p>This thread was deleted</p>}
    <ViewerOverlayHost renderThread={() => null} />
    <SavedVideoEdits />
  </ToastProvider>
);

let disk: ReturnType<typeof memoryVideoEditStorage>;
let close: () => Promise<void>;
let show: (thread: boolean) => Promise<void>;
const scroll = Element.prototype.scrollIntoView;
beforeEach(async () => {
  discard.mockReset();
  disk = memoryVideoEditStorage();
  setVideoEditStorage(disk.storage);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("source video")),
  );
  let url = 0;
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => "blob:" + ++url;
      static override revokeObjectURL = () => {};
    },
  );
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  show = (thread) => act(async () => root.render(<App thread={thread} />));
  close = async () => {
    await act(async () => root.unmount());
    box.remove();
  };
  await show(true);
});
afterEach(async () => {
  await close();
  Element.prototype.scrollIntoView = scroll;
  setVideoEditStorage(undefined);
  vi.unstubAllGlobals();
});

const note = () => document.querySelector<HTMLInputElement>('[aria-label="Timed comment"]');
const cutNames = () => [...document.querySelectorAll(".ve-cut b")].map((b) => b.textContent);
async function click(label: string) {
  const find = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
    );
  await vi.waitFor(() => expect(find(), label).toBeDefined());
  await act(async () => find()!.click());
}
async function edit(name: string) {
  await click(name);
  await click("Edit video");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
}
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note(), text);
    note()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function addCut(name: string) {
  const input = document.querySelector<HTMLInputElement>('[aria-label="Add cuts"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["cut"], name)] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const saved = () =>
  vi.waitFor(async () => {
    await act(async () => {});
    expect(document.querySelector("[data-video-save]")?.textContent).toBe("Saved on this device");
  });

it("keeps an edit when its thread is deleted elsewhere and opens it again without it", async () => {
  await edit("intro.mp4");
  await type("Bring the camera closer");
  await addCut("alternate.mp4");
  await saved();
  // The projection drops the thread: no navigation and no click asks first.
  await show(false);
  expect(note()).toBeNull();
  expect(document.body.textContent).toContain("Video edit saved");
  await click("Resume");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()).not.toBeNull();
  });
  expect(note()!.value).toBe("Bring the camera closer");
  expect(cutNames()).toEqual(["1 · intro.mp4", "2 · alternate.mp4"]);
  expect(useViewerOverlayStore.getState().active?.threadRef).toBeNull();
  expect(discard).not.toHaveBeenCalled();
});

it("closes without a discard question and continues where it was left", async () => {
  await edit("intro.mp4");
  await type("Keep this shot");
  await saved();
  await click("Close editor");
  expect(note()).toBeNull();
  await click("Edit video");
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(note()?.value).toBe("Keep this shot");
  });
  await click("Close");
  expect(useViewerOverlayStore.getState().active).toBeNull();
  // Another video starts clean; the first one's edit stays its own.
  await edit("other.mp4");
  expect(note()!.value).toBe("");
  expect(discard).not.toHaveBeenCalled();
  expect(disk.edits()).toHaveLength(1);
});

it("still asks before leaving something that could not be saved", async () => {
  await edit("intro.mp4");
  setVideoEditStorage(undefined);
  disk.storage.change = () => Promise.reject(new Error("Disk full"));
  await type("Not on disk");
  discard.mockResolvedValueOnce(false);
  await click("Close editor");
  expect(discard).toHaveBeenCalledTimes(1);
  expect(note()?.value).toBe("Not on disk");
});
