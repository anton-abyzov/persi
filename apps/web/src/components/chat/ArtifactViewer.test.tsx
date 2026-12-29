import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Asset =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Success"; readonly url: string }
  | { readonly _tag: "Failure"; readonly errorTag?: string };

const state = vi.hoisted(() => ({
  asset: { _tag: "Loading" } as unknown,
  refresh: vi.fn<() => Promise<string | null>>(),
}));

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlState: () => state.asset,
  useAssetUrlRefresh: () => state.refresh,
  isTransientAssetFailure: (asset: { errorTag?: string }) =>
    asset.errorTag === "AssetWorkspaceAssetInspectionError",
}));
vi.mock("~/viewerOverlayStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/viewerOverlayStore")>()),
  useViewerOverlay: () => ({ content: {} as HTMLElement, actions: null }),
  useViewerContentKeys: () => {},
  useKeepViewerFocus: () => () => {},
}));
vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-dom")>()),
  createPortal: (node: unknown) => node,
}));
vi.mock("~/state/entities", () => ({ useThreadProjection: () => null }));
vi.mock("./useExistingFileLinks", () => ({
  // The folder lists the image, so a failure is never a missing file.
  folderEntriesOnHost: async () => [{ path: "chart.png", kind: "file" }],
}));
vi.mock("../../state/machineReach", () => ({
  useMachineReachStates: () => new Map([["studio-host", "connected"]]),
  isEnvironmentUnreachable: (reach: string) => reach === "offline",
}));
vi.mock("../../studio/machineIdentity", () => ({
  useMachineIdentities: () => (id: string) => ({ environmentId: id, name: id }),
}));
vi.mock("~/components/ChatMarkdown", () => ({ default: () => null }));
vi.mock("./ReportReader", () => ({ MarkdownDocumentView: () => null }));
vi.mock("./ViewerFileActions", () => ({ ViewerFileActions: () => null }));
vi.mock("./ViewerImageStage", () => ({
  ViewerImageStage: (props: { src: string; name: string; onError: () => void }) => (
    <img src={props.src} alt={props.name} onError={props.onError} />
  ),
}));
vi.mock("../files/projectFilesQueryState", () => ({ useProjectFileQuery: () => null }));
vi.mock("../files/AudioPreview", () => ({ AudioPreview: () => null }));
vi.mock("../files/AttachmentFilePreview", () => ({ ReadOnlySourcePreview: () => null }));
vi.mock("../files/BrowserDocumentFrame", () => ({ BrowserDocumentFrame: () => null }));
vi.mock("../files/DeckPreview", () => ({
  FilePreviewCard: () => null,
  HostDeckPreview: () => null,
}));
vi.mock("../files/OfficeDocumentPreview", () => ({
  HostDocumentPreview: () => null,
  HostWorkbookPreview: () => null,
}));
vi.mock("../office/form/FormFileView", () => ({ FormFileView: () => null }));
vi.mock("../office/SheetFileView", () => ({ SheetFileView: () => null }));
vi.mock("../office/whiteboard/WhiteboardFileView", () => ({ WhiteboardFileView: () => null }));

import { SUPPORTED_LOCALES } from "~/i18n/locale";
import { loadPhraseCatalog, translatePhrase } from "~/i18n/phrases";
import { resolveMarkdownFileLinkMeta } from "~/markdown-links";
import { fileArtifact } from "~/threadArtifacts";
import { ArtifactViewer } from "./ArtifactViewer";

const PATH = "/tmp/example/chart.png";
const URL_ONE = "https://studio-host.test/api/assets/one/chart.png";
const URL_TWO = "https://studio-host.test/api/assets/two/chart.png";
const BUSY = "chart.png could not be loaded yet. The machine is busy checking files.";
const FAILED = "chart.png could not be loaded from the host.";
const threadRef = {
  environmentId: EnvironmentId.make("studio-host"),
  threadId: ThreadId.make("viewer-thread"),
};
const artifacts = [fileArtifact(resolveMarkdownFileLinkMeta(PATH)!, "message-1")];
const busy: Asset = { _tag: "Failure", errorTag: "AssetWorkspaceAssetInspectionError" };

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.refresh.mockReset();
  state.refresh.mockResolvedValue(null);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

/** Shows the viewer with what the host last answered for the image. */
async function show(asset: Asset) {
  state.asset = asset;
  const viewer = (
    <ArtifactViewer
      threadRef={threadRef}
      cwd={undefined}
      artifacts={artifacts}
      index={0}
      onIndex={() => {}}
      onClose={() => {}}
    />
  );
  await act(async () => {
    if (renderer) renderer.update(viewer);
    else renderer = create(viewer);
  });
}

function text() {
  return JSON.stringify(renderer!.toJSON());
}

function tryAgain() {
  return renderer!.root.find(
    (node) => node.type === "button" && node.props["data-artifact-retry"] !== undefined,
  );
}

function images() {
  return renderer!.root.findAllByType("img");
}

it("says the machine is busy, asks once more by itself, and recovers on Try again", async () => {
  await show(busy);
  expect(text()).toContain(BUSY);
  expect(text()).toContain("Try again");
  expect(state.refresh).toHaveBeenCalledTimes(1);
  // Still busy after that: only the reader asks again.
  await show({ _tag: "Loading" });
  await show(busy);
  expect(state.refresh).toHaveBeenCalledTimes(1);
  await act(async () => tryAgain().props.onClick({}));
  expect(state.refresh).toHaveBeenCalledTimes(2);
  await show({ _tag: "Success", url: URL_ONE });
  expect(images().map((image) => image.props.src)).toEqual([URL_ONE]);
  expect(text()).not.toContain("could not be loaded");
});

it("words a refusal that is not a busy machine plainly, and asks only when told to", async () => {
  await show({ _tag: "Failure", errorTag: "AssetWorkspaceAssetNotFoundError" });
  expect(text()).toContain(FAILED);
  expect(text()).not.toContain("busy");
  expect(state.refresh).not.toHaveBeenCalled();
  state.refresh.mockRejectedValue(new Error("Refused"));
  await act(async () => tryAgain().props.onClick({}));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(text()).toContain(FAILED);
  expect(tryAgain().props.disabled).toBeFalsy();
});

it("loads an image again after its bytes failed, from the same URL or a new one", async () => {
  await show({ _tag: "Success", url: URL_ONE });
  await act(async () => images()[0]!.props.onError());
  expect(images()).toHaveLength(0);
  expect(text()).toContain(FAILED);
  await act(async () => tryAgain().props.onClick({}));
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(images().map((image) => image.props.src)).toEqual([URL_ONE]);
  await act(async () => images()[0]!.props.onError());
  await show({ _tag: "Success", url: URL_TWO });
  expect(images().map((image) => image.props.src)).toEqual([URL_TWO]);
});

it.each(SUPPORTED_LOCALES.filter((locale) => locale !== "en"))(
  "translates the viewer's failure text and retry in %s",
  async (locale) => {
    await loadPhraseCatalog(locale);
    for (const phrase of [
      "{name} could not be loaded yet. The machine is busy checking files.",
      "{name} could not be loaded from the host.",
      "Try again",
      "Loading…",
    ])
      expect(translatePhrase(locale, phrase), phrase).not.toBe(phrase);
  },
);
