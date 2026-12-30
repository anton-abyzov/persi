// @vitest-environment jsdom
import type { DesktopPendingSnapShot } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ToastProvider, toastManager } from "../ui/toast";
import { SnapShotCoordinator } from "./SnapShotCoordinator";

// The app's own toast card in a real document. jsdom has no layout, so the test supplies it:
// where each element is drawn, what covers it, and that a card past the limit is transparent.

const location = { href: "/", pathname: "/" };
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => location,
  useParams: () => ({}),
  useSearch: () => ({}),
  useRouter: () => ({ state: { location }, navigate: vi.fn() }),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: null,
  }),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchEnvironmentId: () => "host", startScratchThread: vi.fn() }),
}));
vi.mock("../../hooks/useSettings", () => ({
  useLegacySidebarEnabled: () => false,
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      projectCoordinatorMachines: {},
      snapShotPlaySound: false,
      snapShotAnimations: false,
    }),
}));
vi.mock("../settings/useSettingsProjectGroups", () => ({ useSettingsProjectGroups: () => [] }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "host" }));
vi.mock("../../studio/unreachableHosts", () => ({ useUnreachableHosts: () => new Set() }));

const capture: DesktopPendingSnapShot & { recovered: boolean } = {
  id: "12345678-1234-1234-1234-123456789abc" as DesktopPendingSnapShot["id"],
  name: "window.png",
  mimeType: "image/png",
  sizeBytes: 3,
  source: {
    kind: "snap-shot",
    capturedAt: "2026-10-27T00:42:15.142Z",
    appName: "Editor",
    windowTitle: "Release notes",
  },
  recovered: true,
};

/** Whether something else is drawn over this element. */
let covered: (element: Element) => boolean = () => false;
let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  covered = () => false;
  const all = () => [...document.querySelectorAll("*")];
  // Every element has a row of its own.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, all().indexOf(this) * 20, 100, 10);
  });
  Object.assign(document, {
    hasFocus: () => true,
    elementFromPoint: (_x: number, y: number) => {
      const element = all()[Math.floor(y / 20)];
      return !element || covered(element) ? document.body : element;
    },
  });
  Object.assign(Element.prototype, {
    checkVisibility(this: Element) {
      return this.closest("[data-limited]") === null;
    },
  });
  Object.assign(window, { matchMedia: () => new MediaQueryStub() });
});

class MediaQueryStub extends EventTarget {
  matches = false;
}

afterEach(async () => {
  // Before the document is emptied: the toasts are drawn in it, outside the root.
  await act(async () => root?.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "desktopBridge");
});

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Mounts the coordinator beside the app's toasts, with one capture waiting for an offer. */
async function mount() {
  const markSnapShotOffered = vi.fn(async (_id: string) => undefined);
  Object.assign(window, {
    desktopBridge: {
      requestSnapShotPermissions: vi.fn(),
      getSnapShotState: vi.fn(),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(),
      listPendingSnapShots: async () => [capture],
      markSnapShotOffered,
      readSnapShot: vi.fn(),
      acknowledgeSnapShot: vi.fn(),
      onSnapShotEvent: () => () => undefined,
    },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root?.render(
      <ToastProvider>
        <SnapShotCoordinator />
      </ToastProvider>,
    ),
  );
  // Less than the two checks take.
  await wait(100);
  return { markSnapShotOffered };
}

const slot = (name: string) => document.querySelector(`[data-slot="toast-${name}"]`);

it("marks an offer on the app's own toast card once", async () => {
  const { markSnapShotOffered } = await mount();
  expect(slot("title")?.textContent).toBe("A snapshot was never attached");
  expect(slot("description")?.textContent).toContain("Release notes");
  expect(slot("action")?.textContent).toBe("Attach");
  expect(markSnapShotOffered).not.toHaveBeenCalled();
  await wait(3_000);
  expect(markSnapShotOffered).toHaveBeenCalledExactlyOnceWith(capture.id);
});

it.each(["title", "description", "action"])(
  "does not mark an offer while the %s of the app's toast card is covered",
  async (part) => {
    covered = (element) => element === slot(part);
    const { markSnapShotOffered } = await mount();
    await wait(3_000);
    expect(slot(part)).not.toBeNull();
    expect(markSnapShotOffered).not.toHaveBeenCalled();
    covered = () => false;
    await wait(3_000);
    expect(markSnapShotOffered).toHaveBeenCalledExactlyOnceWith(capture.id);
  },
);

it("does not mark an offer while newer cards push it past the toast limit", async () => {
  const { markSnapShotOffered } = await mount();
  const newer: string[] = [];
  await act(async () => {
    for (const title of ["One", "Two", "Three"])
      newer.push(toastManager.add({ title, timeout: 0 }));
  });
  expect(document.querySelectorAll("[data-limited]")).toHaveLength(1);
  await wait(3_000);
  expect(markSnapShotOffered).not.toHaveBeenCalled();
  await act(async () => newer.forEach((id) => toastManager.close(id)));
  await wait(3_000);
  expect(markSnapShotOffered).toHaveBeenCalledExactlyOnceWith(capture.id);
});
