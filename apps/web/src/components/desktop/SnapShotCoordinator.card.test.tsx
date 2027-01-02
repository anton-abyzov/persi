// @vitest-environment jsdom
import type { DesktopPendingSnapShot } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ToastProvider, toastManager } from "../ui/toast";
import { SnapShotCoordinator } from "./SnapShotCoordinator";

// The app's own toast card in a real document. jsdom has no layout, so the test supplies it:
// every element is drawn, in front and uncovered. So any check that the card can be seen passes.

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

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const all = () => [...document.querySelectorAll("*")];
  // Every element has a row of its own.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, all().indexOf(this) * 20, 100, 10);
  });
  Object.assign(document, {
    hasFocus: () => true,
    elementFromPoint: (_x: number, y: number) => {
      return all()[Math.floor(y / 20)] ?? document.body;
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
  const add = vi.spyOn(toastManager, "add");
  const waiting = [capture];
  let onEvent: (event: { type: string; id: string }) => void = () => undefined;
  Object.assign(window, {
    desktopBridge: {
      requestSnapShotPermissions: vi.fn(),
      getSnapShotState: vi.fn(),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(),
      listPendingSnapShots: async () => [...waiting],
      markSnapShotOffered,
      readSnapShot: vi.fn(async () => {
        throw new Error("Could not read the snapshot.");
      }),
      acknowledgeSnapShot: vi.fn(async () => {
        waiting.length = 0;
      }),
      onSnapShotEvent: (listener: typeof onEvent) => {
        onEvent = listener;
        return () => undefined;
      },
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
  // On screen for a while, in front and uncovered.
  await wait(3_000);
  /** The coordinator reads the list of waiting captures again. */
  const listAgain = () => act(async () => onEvent({ type: "ready", id: "another" }));
  return { markSnapShotOffered, waiting, listAgain, offerId: add.mock.calls[0]?.[0].id };
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="toast-${name}"]`);
const click = (element: HTMLElement | null | undefined) => act(async () => element?.click());

it("never marks an offer that is on screen but was not touched", async () => {
  const { markSnapShotOffered } = await mount();
  expect(slot("title")?.textContent).toBe("A snapshot was never attached");
  expect(slot("description")?.textContent).toContain("Release notes");
  expect(slot("action")?.textContent).toBe("Attach");
  await wait(60 * 60 * 1_000);
  expect(slot("title")).not.toBeNull();
  expect(markSnapShotOffered).not.toHaveBeenCalled();
});

it("marks an offer once when the person closes its card", async () => {
  const { markSnapShotOffered } = await mount();
  const close = slot("close");
  await click(close);
  // A second click while the card is still leaving.
  await click(close);
  await wait(3_000);
  expect(slot("title")).toBeNull();
  expect(markSnapShotOffered).toHaveBeenCalledExactlyOnceWith(capture.id);
});

it.each([
  "code closes the card",
  "code closes every card",
  "its capture is gone",
  "the window goes away",
  "the person presses Escape on it",
  "the person chooses Attach",
  "the person chooses Delete",
])("does not mark an offer when %s", async (reason) => {
  const { markSnapShotOffered, waiting, listAgain, offerId } = await mount();
  const card = slot("title")?.closest<HTMLElement>('[role="dialog"]');
  expect(card).toBeTruthy();
  expect(offerId).toContain(capture.id);
  if (reason === "code closes the card") {
    await act(async () => toastManager.close(offerId ?? ""));
  } else if (reason === "code closes every card") {
    await act(async () => (toastManager.close as () => void)());
  } else if (reason === "its capture is gone") {
    waiting.length = 0;
    await listAgain();
  } else if (reason === "the window goes away") {
    await act(async () => root?.unmount());
  } else if (reason === "the person presses Escape on it") {
    await act(async () => {
      card?.focus();
      card?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  } else if (reason === "the person chooses Attach") {
    await click(slot("action"));
  } else {
    await click([...document.querySelectorAll("button")].find((b) => b.textContent === "Delete"));
  }
  await wait(3_000);
  expect(slot("title")?.closest('[role="dialog"]') ?? null).not.toBe(card);
  expect(markSnapShotOffered).not.toHaveBeenCalled();
});
