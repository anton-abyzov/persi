import { scopeProjectRef, scopeThreadRef } from "@specweave-studio/client-runtime/environment";
import {
  ComposerDraftKey,
  type DesktopPendingSnapShot,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { Toast } from "@base-ui/react/toast";
import { act, createElement, Fragment, StrictMode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import * as coordinatorComposers from "../../studio/projectCoordinatorComposer";
import type { DesktopSnapShotBridge } from "../../lib/desktopSnapShot";
import { toastManager } from "../ui/toast";
import {
  SnapShotCoordinator,
  deliverSnapShot,
  resolveExistingSnapShotTarget,
  resolveNewSnapShotTarget,
} from "./SnapShotCoordinator";
import { dismissAllSnapShotAnimations } from "../../lib/snapShotAnimation";

import { createIndexedDbDraftJournal } from "../../lib/durableComposerDraftJournal";
import { snapshotOfThreadDraft } from "../../lib/durableComposerDraftBindings";
import {
  createDurableDraftSync,
  type DurableDraftEdit,
  type DurableDraftJournal,
  type DurableDraftJournalEntry,
  type DurableDraftSync,
} from "../../lib/durableComposerDrafts";

// Base UI turns its layout effects off when it loads without a document, and then no toast
// ever leaves its "starting" state. Give it one while it loads.
await vi.hoisted(async () => {
  vi.stubGlobal("document", new EventTarget());
  await import("@base-ui/react/toast");
  vi.unstubAllGlobals();
});
const { getProjectCoordinatorComposer } = coordinatorComposers;
const routing = vi.hoisted(() => {
  const runtime = {
    projectKey: null as string | null,
    search: {} as Record<string, unknown>,
    location: { href: "/", pathname: "/" },
    groups: [] as unknown[],
    projects: [] as unknown[],
    knownThread: false,
    routeThreadRef: null as unknown,
    scratch: vi.fn(async () => null),
    openThread: vi.fn(async () => null),
    journal: undefined as unknown,
    journalFails: false,
    journalDropsSource: false,
    /** The app's own draft sync, over the journal below. */
    drafts: undefined as unknown as DurableDraftSync,
    /** Runs before every journal write. */
    beforeWrite: async (): Promise<void> => undefined,
    listeners: new Set<(event: { type: string; id: string }) => void>(),
  };
  const navigate = vi.fn(async ({ href }: { href: string }) => {
    runtime.location = { href, pathname: href.split("?")[0]! };
  });
  return Object.assign(runtime, {
    router: {
      state: {
        get location() {
          return runtime.location;
        },
      },
      navigate,
    },
  });
});
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => routing.location,
  useParams: () => ({ projectKey: routing.projectKey }),
  useSearch: () => routing.search,
  useRouter: () => routing.router,
  useNavigate: () => routing.router.navigate,
}));
vi.mock("../../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: routing.openThread,
    routeDraftId: null,
    routeThreadRef: routing.routeThreadRef,
  }),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => "snap-shot-environment",
    startScratchThread: routing.scratch,
  }),
}));
vi.mock("../../hooks/useSettings", () => ({
  useLegacySidebarEnabled: () => false,
  useClientSettings: (select: (s: unknown) => unknown) =>
    select({
      projectCoordinatorMachines: {},
      snapShotPlaySound: false,
      snapShotAnimations: false,
    }),
}));
vi.mock("../settings/useSettingsProjectGroups", () => ({
  useSettingsProjectGroups: () => routing.groups,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "snap-shot-environment",
}));
vi.mock("../../studio/unreachableHosts", () => ({ useUnreachableHosts: () => new Set() }));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  readThreadShell: () => (routing.knownThread ? { id: "worker" } : null),
  readProjects: () => routing.projects,
}));
vi.mock("../../lib/durableComposerDraftBindings", async (original) => ({
  ...(await original<typeof import("../../lib/durableComposerDraftBindings")>()),
  durableComposerDrafts: {
    schedule: (...args: Parameters<DurableDraftSync["schedule"]>) =>
      routing.drafts.schedule(...args),
    journalSettled: () => routing.drafts.journalSettled(),
    isHeld: (key: ComposerDraftKey) => routing.drafts.isHeld(key),
    isReconciled: (key: ComposerDraftKey) => routing.drafts.isReconciled(key),
    journalAgain: (...args: Parameters<DurableDraftSync["journalAgain"]>) =>
      routing.drafts.journalAgain(...args),
  },
}));
vi.mock("../../lib/durableComposerDraftJournal", () => ({
  createIndexedDbDraftJournal: (): DurableDraftJournal => ({
    write: async (entry) => {
      await routing.beforeWrite();
      routing.journal = entry;
    },
    remove: async () => {
      routing.journal = undefined;
    },
    read: async (key) => {
      const saved = routing.journal as DurableDraftJournalEntry | undefined;
      if (routing.journalFails || saved?.key !== key) return undefined;
      if (!routing.journalDropsSource) return saved;
      return {
        ...saved,
        snapshot: {
          ...saved.snapshot,
          attachments: saved.snapshot.attachments.map(
            ({ source: _source, ...attachment }) => attachment,
          ),
        },
      };
    },
  }),
}));

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: (key: string) => {
      values.delete(key);
    },
    clear: () => values.clear(),
  };
  vi.stubGlobal("localStorage", storage);
  return storage;
});

const environmentId = EnvironmentId.make("snap-shot-environment");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("snap-shot-project"));

beforeEach(() => {
  routing.projectKey = null;
  routing.search = {};
  routing.location = { href: "/", pathname: "/" };
  routing.groups = [];
  routing.projects = [];
  routing.knownThread = false;
  routing.routeThreadRef = null;
  routing.journal = undefined;
  routing.journalFails = false;
  routing.journalDropsSource = false;
  routing.beforeWrite = async () => undefined;
  const edits = new Map<string, DurableDraftEdit>();
  routing.drafts = createDurableDraftSync({
    journal: createIndexedDbDraftJournal(),
    edits: { read: (key) => edits.get(key), write: (key, edit) => void edits.set(key, edit) },
    // The host never answers: only this window's journal can hold the draft.
    transport: { get: async () => null, put: () => new Promise(() => undefined) },
  });
  routing.listeners.clear();
  routing.scratch.mockClear();
  routing.openThread.mockClear();
  routing.router.navigate.mockClear();
  storage.clear();
  vi.stubGlobal("localStorage", storage);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
});

afterEach(() => {
  dismissAllSnapShotAnimations();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("durable snapshot delivery", () => {
  it.each([false, true])(
    "retains a capture on quota failure and retries without duplicates (staged: %s)",
    async (staged) => {
      const target = scopeThreadRef(environmentId, ThreadId.make("quota-thread"));
      const capture = {
        id: "12345678-1234-1234-1234-123456789abc",
        name: "window.png",
        mimeType: "image/png" as const,
        sizeBytes: 3,
        dataUrl: "data:image/png;base64,AQID",
        source: {
          kind: "snap-shot" as const,
          capturedAt: "2026-09-01T00:00:00.000Z",
          appName: "Editor",
          windowTitle: "main.ts",
        },
      };
      const acknowledgeSnapShot = vi.fn(async () => undefined);
      const bridge = {
        readSnapShot: async () => capture,
        acknowledgeSnapShot,
      } as unknown as DesktopSnapShotBridge;
      vi.stubGlobal("window", { localStorage: storage, dispatchEvent: vi.fn() });
      const write = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      try {
        if (staged) {
          const store = useComposerDraftStore.getState();
          store.addImage(target, {
            type: "image",
            ...capture,
            previewUrl: capture.dataUrl,
            file: new File([new Uint8Array([1, 2, 3])], capture.name, { type: capture.mimeType }),
          });
          void store.syncPersistedAttachments(target, [capture]);
        }
        await expect(deliverSnapShot(bridge, capture, target)).rejects.toThrow(
          "could not be saved",
        );
        expect(acknowledgeSnapShot).not.toHaveBeenCalled();
        expect(
          useComposerDraftStore.getState().getComposerDraft(target)?.nonPersistedImageIds,
        ).toContain(capture.id);
        storage.setItem.mockImplementation(write);
        await deliverSnapShot(bridge, capture, target);
        expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
        expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(1);
        expect(
          useComposerDraftStore.getState().getComposerDraft(target)?.persistedAttachments,
        ).toHaveLength(1);
      } finally {
        storage.setItem.mockImplementation(write);
      }
    },
  );
});

describe("a draft that must reach the disk before its capture is deleted", () => {
  const target = scopeThreadRef(environmentId, ThreadId.make("disk-thread"));
  const key = ComposerDraftKey.make("thread:disk-thread");
  const store = () => useComposerDraftStore.getState();
  const images = () => store().getComposerDraft(target)?.images ?? [];
  let stopJournaling = () => {};

  beforeEach(() => {
    vi.stubGlobal("window", { localStorage: storage, dispatchEvent: vi.fn() });
    // As in the app: every change of the draft is journaled.
    stopJournaling = useComposerDraftStore.subscribe((state, before) => {
      if (state.draftsByThreadKey === before.draftsByThreadKey) return;
      const draft = state.getComposerDraft(target) ?? undefined;
      routing.drafts.schedule({ environmentId, key }, snapshotOfThreadDraft(draft));
    });
  });
  afterEach(() => stopJournaling());

  const start = () => {
    const acknowledgeSnapShot = vi.fn(async (_id: string) => undefined);
    const bridge = {
      readSnapShot: async () => routedCapture,
      acknowledgeSnapShot,
    } as unknown as DesktopSnapShotBridge;
    const deliver = (again = false) => deliverSnapShot(bridge, routedCapture, target, false, again);
    return { acknowledgeSnapShot, deliver };
  };
  /** Holds journal writes back until `finish` says how they end. */
  const holdWrites = () => {
    let finish!: (error?: Error) => void;
    const held = new Promise<void>((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve());
    });
    held.catch(() => undefined);
    routing.beforeWrite = () => held;
    return finish;
  };
  const soon = () => new Promise((resolve) => setTimeout(resolve, 25));

  it("deletes the capture once, after the write has finished", async () => {
    const { acknowledgeSnapShot, deliver } = start();
    const finishWrites = holdWrites();
    const delivery = deliver();
    await soon();
    expect(images()).toHaveLength(1);
    expect(store().getComposerDraft(target)?.persistedAttachments).toHaveLength(1);
    expect(acknowledgeSnapShot).not.toHaveBeenCalled();
    finishWrites();
    expect(await delivery).toBe("delivered");
    expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
  });

  it.each(["fails", "never ends"])(
    "keeps the capture when the write %s, and a retry attaches no second image",
    async (problem) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { acknowledgeSnapShot, deliver } = start();
      const finishWrites = holdWrites();
      if (problem === "fails") finishWrites(new Error("The disk is full."));
      const delivery = expect(deliver()).rejects.toThrow("could not be saved to the draft");
      await vi.advanceTimersByTimeAsync(5_000);
      await delivery;
      expect(images()).toHaveLength(1);
      expect(acknowledgeSnapShot).not.toHaveBeenCalled();

      routing.beforeWrite = async () => undefined;
      if (problem === "never ends") finishWrites();
      expect(await deliver()).toBe("delivered");
      expect(images()).toHaveLength(1);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
    },
  );

  it("keeps the capture when the copy read back lacks its app text", async () => {
    const { acknowledgeSnapShot, deliver } = start();
    routing.journalDropsSource = true;
    await expect(deliver()).rejects.toThrow("could not be saved to the draft");
    expect(acknowledgeSnapShot).not.toHaveBeenCalled();
  });

  it("reports no error while an earlier message is still being sent", async () => {
    const { acknowledgeSnapShot, deliver } = start();
    const sent = routing.drafts.hold(key);
    expect(await deliver()).toBe("waiting");
    expect(images()).toHaveLength(1);
    expect(acknowledgeSnapShot).not.toHaveBeenCalled();
    sent();
    expect(await deliver()).toBe("delivered");
    expect(images()).toHaveLength(1);
    expect(acknowledgeSnapShot).toHaveBeenCalledTimes(1);
  });

  it.each([
    // The journal no longer has it either, so the capture stays until the 10 minutes are over.
    { left: "removed", write: "works", result: "kept" },
    { left: "sent", write: "works", result: "delivered" },
    // Only the capture itself is on disk while that message is on its way.
    { left: "sent", write: "fails", result: "kept" },
    { left: "sent", write: "loses the app text", result: "kept" },
  ])(
    "reports no error for an image $left while the write is pending and then $write",
    async ({ left, write, result }) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { acknowledgeSnapShot, deliver } = start();
      const finishWrites = holdWrites();
      const delivery = deliver();
      await soon();
      expect(acknowledgeSnapShot).not.toHaveBeenCalled();
      if (left === "sent") {
        routing.drafts.hold(key);
        store().clearComposerContent(target);
      } else store().removeImage(target, routedCapture.id);
      routing.journalDropsSource = write === "loses the app text";
      finishWrites(write === "fails" ? new Error("The disk is full.") : undefined);
      expect(await delivery).toBe(result);
      expect(images()).toEqual([]);
      expect(acknowledgeSnapShot).toHaveBeenCalledTimes(result === "delivered" ? 1 : 0);
    },
  );

  it("writes nothing more once its time limit is over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { deliver } = start();
    const finishWrites = holdWrites();
    const delivery = expect(deliver()).rejects.toThrow("could not be saved to the draft");
    await vi.advanceTimersByTimeAsync(5_000);
    await delivery;
    const beforeWrite = vi.spyOn(routing, "beforeWrite");
    finishWrites(new Error("The disk is full."));
    await vi.advanceTimersByTimeAsync(100);
    expect(beforeWrite).not.toHaveBeenCalled();
  });

  it("follows a new chat that becomes a thread while its image is saved", async () => {
    const draftId = DraftId.make("snap-shot-draft");
    store().setProjectDraftThreadId(projectRef, draftId, { threadId: target.threadId });
    const { acknowledgeSnapShot } = start();
    const bridge = { readSnapShot: async () => routedCapture, acknowledgeSnapShot };
    const delivery = deliverSnapShot(
      bridge as unknown as DesktopSnapShotBridge,
      routedCapture,
      draftId,
      false,
      false,
      // Promoted after the image was attached and before localStorage is checked.
      () =>
        queueMicrotask(() => {
          store().markDraftThreadPromoting(draftId, target);
          store().finalizePromotedDraftThread(draftId);
        }),
    );
    expect(await delivery).toBe("delivered");
    expect(images()).toHaveLength(1);
  });

  it("does not put an image back that was sent while its file was read again", async () => {
    const { acknowledgeSnapShot, deliver } = start();
    expect(await deliver(true)).toBe("kept");
    expect(images()).toEqual([]);
    expect(acknowledgeSnapShot).not.toHaveBeenCalled();
  });

  it("journals an edit made while the write is pending together with the image", async () => {
    const { deliver } = start();
    const finishWrites = holdWrites();
    const delivery = deliver();
    await soon();
    store().setPrompt(target, "Look at this");
    finishWrites();
    expect(await delivery).toBe("delivered");
    await routing.drafts.journalSettled();
    const { snapshot } = routing.journal as DurableDraftJournalEntry;
    expect(snapshot.prompt).toBe("Look at this");
    expect(snapshot.attachments.map(({ id }) => id)).toEqual([routedCapture.id]);
  });
});

const routedCapture = {
  id: "12345678-1234-1234-1234-123456789abc",
  name: "window.png",
  mimeType: "image/png" as const,
  sizeBytes: 3,
  dataUrl: "data:image/png;base64,AQID",
  source: {
    kind: "snap-shot" as const,
    capturedAt: "2026-10-27T00:42:15.142Z",
    appName: "Persi",
    windowTitle: "Settings",
    accessibleText: "Snapshot settings",
    accessibility: {
      format: "element-tree" as const,
      coordinateSpace: "captured-image" as const,
      imageSize: { width: 4096, height: 2420 },
      truncated: false,
      root: {
        role: "button",
        name: "Done",
        bounds: { x: 2456, y: 1500, width: 118, height: 64 },
        children: [],
      },
    },
  },
};

it.each([
  { navigateElsewhere: false, pane: null },
  { navigateElsewhere: true, pane: null },
  { navigateElsewhere: false, pane: "coordinator" },
  { navigateElsewhere: false, pane: "threads" },
  { navigateElsewhere: false, pane: "coordinator", keyboard: "Tab" },
  { navigateElsewhere: false, pane: "coordinator", keyboard: "F6" },
  { navigateElsewhere: false, pane: "coordinator", command: true },
  { navigateElsewhere: true, pane: "coordinator" },
])(
  "delivers focused $pane capture through Settings without creating Scratch (new navigation: $navigateElsewhere)",
  async ({ navigateElsewhere, pane, keyboard, command = false }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const win = Object.assign(new EventTarget(), {
      localStorage: storage,
      setTimeout,
      clearTimeout,
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) =>
      setTimeout(() => fn(0), 0),
    );
    const target = scopeThreadRef(environmentId, ThreadId.make("worker"));
    useComposerDraftStore.getState().setPrompt(target, "Keep every user word");
    const coordinator = getProjectCoordinatorComposer(environmentId, projectRef.projectId);
    coordinator.setPrompt("Keep coordinator words");
    coordinator.setAttachments([]);
    routing.knownThread = true;
    routing.projectKey = "repo";
    routing.search = {
      thread: target.threadId,
      checkout: `${environmentId}:${projectRef.projectId}`,
    };
    const member = { environmentId, id: projectRef.projectId, workspaceSettings: {} };
    routing.groups = [{ projectKey: "repo", memberProjects: [member] }];
    routing.projects = [member];
    const priorHref = `/projects/repo?thread=worker&checkout=${environmentId}:${projectRef.projectId}`;
    routing.location = { href: priorHref, pathname: "/projects/repo" };
    let pending: DesktopPendingSnapShot[] = [];
    const acknowledgeSnapShot = vi.fn(async () => undefined);
    Object.assign(win, {
      desktopBridge: {
        requestSnapShotPermissions: vi.fn(),
        getSnapShotState: vi.fn(),
        checkSnapShotShortcut: vi.fn(),
        setSnapShotShortcutSuppressed: vi.fn(),
        listPendingSnapShots: async () => pending,
        readSnapShot: async () => routedCapture,
        acknowledgeSnapShot,
        onSnapShotEvent: (fn: (e: { type: string; id: string }) => void) => {
          routing.listeners.add(fn);
          return () => routing.listeners.delete(fn);
        },
      },
    });
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(() => {
        renderer = create(createElement(SnapShotCoordinator));
      });
      if (pane) {
        const event = new Event(command ? "snap-shot-conversation-focus" : "pointerdown");
        Object.defineProperty(event, "target", {
          value: {
            closest: () => ({ getAttribute: () => pane }),
          },
        });
        if (keyboard) {
          const tab = new Event("keydown");
          Object.defineProperty(tab, "key", { value: keyboard });
          document.dispatchEvent(tab);
          const focus = new Event("focusin");
          Object.defineProperty(focus, "target", { value: event.target });
          document.dispatchEvent(focus);
        } else document.dispatchEvent(event);
        // A background render must not restore the URL's open side thread.
        await act(() => renderer!.update(createElement(SnapShotCoordinator)));
      }
      // Open Settings before the keypress, as in the user's report.
      routing.projectKey = null;
      routing.search = {};
      routing.location = { href: "/settings/snap-shot", pathname: "/settings/snap-shot" };
      await act(() => {
        renderer!.update(createElement(SnapShotCoordinator));
      });
      for (const fn of routing.listeners) fn({ type: "requested", id: routedCapture.id });
      if (navigateElsewhere) {
        routing.projectKey = "another";
        routing.location = { href: "/projects/another", pathname: "/projects/another" };
        await act(() => {
          renderer!.update(createElement(SnapShotCoordinator));
        });
      }
      pending = [routedCapture];
      await act(async () => {
        for (const fn of routing.listeners) fn({ type: "ready", id: routedCapture.id });
        await vi.waitFor(() => expect(acknowledgeSnapShot).toHaveBeenCalledWith(routedCapture.id));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
        "Keep every user word",
      );
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(target)
          ?.images.map((i) => i.id),
      ).toEqual(pane === "coordinator" ? [] : [routedCapture.id]);
      expect(coordinator.getSnapshot().prompt).toBe("Keep coordinator words");
      expect(coordinator.getSnapshot().attachments.map((a) => a.id)).toEqual(
        pane === "coordinator" ? [routedCapture.id] : [],
      );
      expect(routing.scratch).not.toHaveBeenCalled();
      expect(routing.openThread).not.toHaveBeenCalled();
      if (navigateElsewhere) expect(routing.router.navigate).not.toHaveBeenCalled();
      else expect(routing.router.navigate).toHaveBeenCalledWith({ href: priorHref });
    } finally {
      await act(() => renderer?.unmount());
    }
  },
);

it.each([false, true])(
  "keeps coordinator text and acknowledges only a durably saved project attachment (journal fails: %s)",
  async (fails) => {
    const target = { kind: "coordinator" as const, projectRef };
    const composer = getProjectCoordinatorComposer(environmentId, projectRef.projectId);
    composer.setPrompt("Preserve coordinator words");
    composer.setAttachments([]);
    routing.journalFails = fails;
    const acknowledgeSnapShot = vi.fn(async () => undefined);
    const bridge = {
      readSnapShot: async () => routedCapture,
      acknowledgeSnapShot,
    } as unknown as DesktopSnapShotBridge;
    if (fails) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const delivery = expect(deliverSnapShot(bridge, routedCapture, target)).rejects.toThrow(
        "could not be saved to the project draft",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await delivery;
      vi.useRealTimers();
    } else await deliverSnapShot(bridge, routedCapture, target);
    expect(composer.getSnapshot().prompt).toBe("Preserve coordinator words");
    expect(composer.getSnapshot().attachments.map((a) => a.id)).toEqual([routedCapture.id]);
    expect(
      (routing.journal as { snapshot: { attachments: Array<{ source?: unknown }> } }).snapshot
        .attachments[0]?.source,
    ).toEqual(routedCapture.source);
    expect(acknowledgeSnapShot).toHaveBeenCalledTimes(fails ? 0 : 1);
    routing.journalFails = false;
    await deliverSnapShot(bridge, routedCapture, target);
    expect(composer.getSnapshot().attachments).toHaveLength(1);
  },
);

it("does not acknowledge a journal that retained pixels but lost the captured context", async () => {
  const target = { kind: "coordinator" as const, projectRef };
  const composer = getProjectCoordinatorComposer(environmentId, projectRef.projectId);
  composer.setPrompt("Preserve user words");
  composer.setAttachments([]);
  routing.journalDropsSource = true;
  const acknowledgeSnapShot = vi.fn(async () => undefined);
  const bridge = {
    readSnapShot: async () => routedCapture,
    acknowledgeSnapShot,
  } as unknown as DesktopSnapShotBridge;
  await expect(deliverSnapShot(bridge, routedCapture, target)).rejects.toThrow(
    "could not be saved to the project draft",
  );
  expect(acknowledgeSnapShot).not.toHaveBeenCalled();
  expect(composer.getSnapshot().prompt).toBe("Preserve user words");
});

/** Mounts the coordinator over a desktop bridge whose waiting captures the test controls. */
async function mountCoordinator(
  waiting: Array<DesktopPendingSnapShot & { recovered?: boolean }>,
  toasts: ReturnType<typeof createElement> | null = null,
  strict = false,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Every capture has its own file name: a draft drops an image with the same name and size.
  const readSnapShot = vi.fn(async (id: string) => ({ ...routedCapture, id, name: `${id}.png` }));
  const acknowledgeSnapShot = vi.fn(async (id: string) => {
    const index = waiting.findIndex((capture) => capture.id === id);
    if (index >= 0) waiting.splice(index, 1);
  });
  const markSnapShotOffered = vi.fn(async (_id: string) => undefined);
  let renderer: ReactTestRenderer | undefined;
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = Object.assign(new EventTarget(), {
    localStorage: storage,
    sessionStorage: storage,
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false }),
    desktopBridge: {
      requestSnapShotPermissions: vi.fn(),
      getSnapShotState: vi.fn(),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(),
      listPendingSnapShots: async () => [...waiting],
      markSnapShotOffered: markSnapShotOffered as typeof markSnapShotOffered | undefined,
      readSnapShot,
      acknowledgeSnapShot,
      onSnapShotEvent: (fn: (e: { type: string; id: string }) => void) => {
        routing.listeners.add(fn);
        return () => routing.listeners.delete(fn);
      },
    },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", page);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0));
  const addToast = vi.spyOn(toastManager, "add");
  const closeToast = vi.spyOn(toastManager, "close");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  const tree = () =>
    createElement(strict ? StrictMode : Fragment, null, toasts, createElement(SnapShotCoordinator));
  // A toast element whose exit animation never ends while the test looks.
  const toastNode = Object.assign(new EventTarget(), {
    style: {},
    offsetHeight: 40,
    hasAttribute: () => false,
    getAnimations: () => [{ finished: new Promise(() => undefined) }],
  });
  await act(async () => {
    renderer = create(tree(), { createNodeMock: () => toastNode });
    await settle();
  });
  return {
    bridge: win.desktopBridge,
    markSnapShotOffered,
    readSnapShot,
    acknowledgeSnapShot,
    closeToast,
    offers: () =>
      addToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === "info"),
    errors: () =>
      addToast.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === "error"),
    run: (step: () => void) =>
      act(async () => {
        step();
        await settle();
      }),
    render: () => act(() => renderer?.update(tree())),
    unmount: () => act(() => renderer?.unmount()),
  };
}

const press = (props: unknown) => (props as { onClick: () => void }).onClick();

describe("captures recovered from a closed window", () => {
  const openThread = scopeThreadRef(environmentId, ThreadId.make("open-thread"));
  const second = { ...routedCapture, id: "22345678-1234-1234-1234-123456789abc" };
  const attached = () =>
    useComposerDraftStore
      .getState()
      .getComposerDraft(openThread)
      ?.images.map((image) => image.id) ?? [];

  beforeEach(() => {
    routing.knownThread = true;
    routing.routeThreadRef = openThread;
    routing.location = { href: "/env/open-thread", pathname: "/env/open-thread" };
  });

  it("offers the capture and attaches it once, only after the person chooses Attach", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
    try {
      expect(app.readSnapShot).not.toHaveBeenCalled();
      expect(attached()).toEqual([]);
      expect(app.offers()).toHaveLength(1);
      expect(app.offers()[0]?.description).toContain("Persi: Settings");
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(app.offers()).toHaveLength(1);
      expect(attached()).toEqual([]);

      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(attached()).toEqual([routedCapture.id]);
      expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(attached()).toEqual([routedCapture.id]);
      expect(app.offers()).toHaveLength(1);
    } finally {
      await app.unmount();
    }
  });

  it("deletes the capture without reading it", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
    try {
      await app.run(() => press(app.offers()[0]?.data?.secondaryActionProps));
      expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
      expect(app.readSnapShot).not.toHaveBeenCalled();
      expect(attached()).toEqual([]);
    } finally {
      await app.unmount();
    }
  });

  it("offers the capture again when deleting it fails", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
    try {
      app.acknowledgeSnapShot.mockRejectedValueOnce(new Error("Could not remove the snapshot."));
      await app.run(() => press(app.offers()[0]?.data?.secondaryActionProps));
      expect(app.errors()).toHaveLength(1);
      expect(app.offers()).toHaveLength(2);
      expect(attached()).toEqual([]);
    } finally {
      await app.unmount();
    }
  });

  it("offers one at a time and leaves a closed offer on disk for the next launch", async () => {
    const app = await mountCoordinator([
      { ...routedCapture, recovered: true },
      { ...second, recovered: true },
    ]);
    try {
      expect(app.offers()).toHaveLength(1);
      await app.run(() => app.offers()[0]?.onClose?.());
      expect(app.offers()).toHaveLength(2);
      expect(app.offers()[1]?.id).toContain(second.id);
      await app.run(() => app.offers()[1]?.onClose?.());
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(app.offers()).toHaveLength(2);
      expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
      expect(attached()).toEqual([]);
    } finally {
      await app.unmount();
    }
  });

  it("still offers the next one when marking fails or the desktop app cannot mark", async () => {
    const third = { ...routedCapture, id: "32345678-1234-1234-1234-123456789abc" };
    const app = await mountCoordinator([
      { ...routedCapture, recovered: true },
      { ...second, recovered: true },
      { ...third, recovered: true },
    ]);
    // What the card's close button does.
    const dismiss = (offer: ReturnType<typeof app.offers>[number] | undefined) => {
      offer?.data?.onClose?.();
      offer?.onClose?.();
    };
    try {
      app.markSnapShotOffered.mockRejectedValueOnce(new Error("The disk is full."));
      await app.run(() => dismiss(app.offers()[0]));
      expect(app.markSnapShotOffered.mock.calls).toEqual([[routedCapture.id]]);
      expect(app.offers()[1]?.id).toContain(second.id);

      app.bridge.markSnapShotOffered = undefined;
      await app.run(() => dismiss(app.offers()[1]));
      expect(app.offers()[2]?.id).toContain(third.id);
      expect(app.errors()).toEqual([]);
    } finally {
      await app.unmount();
    }
  });

  it("reads an accepted capture at once, also while another one is being attached", async () => {
    const waiting: Parameters<typeof mountCoordinator>[0] = [{ ...second, recovered: true }];
    const app = await mountCoordinator(waiting);
    let finishSlowRead!: () => void;
    const slowRead = new Promise<typeof routedCapture>((resolve) => {
      finishSlowRead = () => resolve(routedCapture);
    });
    try {
      waiting.push(routedCapture);
      app.readSnapShot.mockReturnValueOnce(slowRead);
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(app.readSnapShot.mock.calls).toEqual([[routedCapture.id]]);

      // The read restarts the 7 days on disk, so it must not wait: Persi may quit before then.
      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(app.readSnapShot.mock.calls).toEqual([[routedCapture.id], [second.id]]);
      expect(attached()).toEqual([]);

      await app.run(finishSlowRead);
      await vi.waitFor(async () => {
        await app.run(() => undefined);
        expect(attached()).toEqual([routedCapture.id, second.id]);
      });
      expect(app.errors()).toEqual([]);
      expect(app.readSnapShot).toHaveBeenCalledTimes(2);
    } finally {
      await app.unmount();
    }
  });

  describe("whose draft is not safe on disk", () => {
    // Most worker threads have such an id. The journal has no key for it.
    const worker = scopeThreadRef(environmentId, ThreadId.make("thread:task:command%3Amcp"));
    const store = () => useComposerDraftStore.getState();
    const imagesIn = (thread: typeof worker) =>
      store()
        .getComposerDraft(thread)
        ?.images.map((image) => image.id) ?? [];
    const image = () => ({
      type: "image" as const,
      id: routedCapture.id,
      name: `${routedCapture.id}.png`,
      mimeType: routedCapture.mimeType,
      sizeBytes: 3,
      previewUrl: routedCapture.dataUrl,
      file: new File([new Uint8Array([1, 2, 3])], "window.png", { type: "image/png" }),
      source: routedCapture.source,
    });
    const openWorker = () => {
      routing.routeThreadRef = worker;
      routing.location = { href: "/env/worker", pathname: "/env/worker" };
    };
    const openCoordinator = () => {
      const composer = getProjectCoordinatorComposer(environmentId, projectRef.projectId);
      composer.setAttachments([]);
      routing.routeThreadRef = null;
      routing.projectKey = "repo";
      const project = { environmentId, id: projectRef.projectId, workspaceSettings: {} };
      routing.groups = [{ projectKey: "repo", memberProjects: [project] }];
      routing.projects = [project];
      routing.location = { href: "/projects/repo", pathname: "/projects/repo" };
      return composer;
    };
    const focus = () => window.dispatchEvent(new Event("focus"));
    const pass = async (app: Awaited<ReturnType<typeof mountCoordinator>>, minutes: number) => {
      for (let minute = 0; minute < minutes; minute += 1) {
        vi.setSystemTime(Date.now() + 60_000);
        await app.run(focus);
      }
    };

    it("keeps the capture until 10 minutes after its image was sent, and attaches it once", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      openWorker();
      const app = await mountCoordinator([routedCapture]);
      try {
        expect(imagesIn(worker)).toEqual([routedCapture.id]);
        for (let times = 0; times < 3; times += 1) await app.run(focus);
        await pass(app, 12);
        expect(app.readSnapShot).toHaveBeenCalledTimes(1);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();

        // This send fails after 5 minutes and gives the image back. The next one goes through.
        await app.run(() => store().clearComposerContent(worker));
        await pass(app, 5);
        await app.run(() => void store().addImage(worker, image()));
        await pass(app, 6);
        await app.run(() => store().clearComposerContent(worker));
        await pass(app, 7);
        // Its file cannot be read for a moment.
        vi.spyOn(app.bridge, "listPendingSnapShots").mockResolvedValueOnce([]);
        await pass(app, 2);
        // The computer sleeps for an hour. That counts as one minute.
        vi.setSystemTime(Date.now() + 60 * 60_000);
        await app.run(focus);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
        await pass(app, 1);
        expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);

        expect(app.readSnapShot).toHaveBeenCalledTimes(1);
        expect(imagesIn(worker)).toEqual([]);
        expect(app.errors()).toEqual([]);
        expect(app.offers()).toEqual([]);
      } finally {
        await app.unmount();
      }
    });

    it("looks again by itself every minute after the image was sent", async () => {
      openWorker();
      const app = await mountCoordinator([routedCapture]);
      const timers = vi.spyOn(globalThis, "setTimeout");
      try {
        await app.run(() => store().clearComposerContent(worker));
        expect(timers.mock.calls.filter(([, ms]) => ms === 60_000)).toHaveLength(1);
      } finally {
        await app.unmount();
      }
    });

    it("offers a capture whose image is missing after a reload, and never deletes it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      openWorker();
      const waiting = [routedCapture];
      const app = await mountCoordinator(waiting);
      await app.run(() => store().clearComposerContent(worker));
      await app.unmount();
      const reloaded = await mountCoordinator(waiting);
      try {
        await pass(reloaded, 12);
        expect(imagesIn(worker)).toEqual([]);
        expect(reloaded.offers()).toHaveLength(1);
        expect(reloaded.readSnapShot).not.toHaveBeenCalled();
        expect(reloaded.acknowledgeSnapShot).not.toHaveBeenCalled();
      } finally {
        await reloaded.unmount();
      }
    });

    it("does not offer a capture that is in the coordinator draft after a restart", async () => {
      const composer = openCoordinator();
      composer.setAttachments([image()]);
      routing.journal = {
        key: `coordinator:${projectRef.projectId}`,
        environmentId,
        snapshot: { prompt: "", attachments: [image()] },
        editedAt: 1,
        synced: true,
      };
      // Would count as a new edit, and replace a newer copy on the host.
      const schedule = vi.spyOn(routing.drafts, "schedule");
      routing.projectKey = null;
      routing.routeThreadRef = openThread;
      const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
      try {
        expect(app.offers()).toEqual([]);
        expect(attached()).toEqual([]);
        expect(schedule).not.toHaveBeenCalled();
        expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
      } finally {
        await app.unmount();
        composer.setAttachments([]);
      }
    });

    it("offers a capture whose stored record is damaged", async () => {
      storage.setItem("studio:kept-snap-shots", JSON.stringify([[routedCapture.id, {}]]));
      const composers = vi.spyOn(coordinatorComposers, "getProjectCoordinatorComposer");
      const app = await mountCoordinator([routedCapture]);
      try {
        expect(app.offers()).toHaveLength(1);
        expect(composers).not.toHaveBeenCalled();
      } finally {
        await app.unmount();
      }
    });

    it("starts no timer when it unmounts while the journal is read", async () => {
      openWorker();
      const app = await mountCoordinator([routedCapture]);
      const timers = vi.spyOn(globalThis, "setTimeout");
      let list = (_waiting: DesktopPendingSnapShot[]) => {};
      vi.spyOn(app.bridge, "listPendingSnapShots").mockImplementationOnce(
        () => new Promise((resolve) => (list = resolve)),
      );
      await app.run(() => store().clearComposerContent(worker));
      await app.unmount();
      list([routedCapture]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(timers.mock.calls.filter(([, ms]) => ms === 60_000)).toEqual([]);
    });

    it.each(["comes back", "is attached again but not saved"])(
      "corrects the offer after a reload when the image %s",
      async (event) => {
        storage.setItem("studio:kept-snap-shots", JSON.stringify([[routedCapture.id, null]]));
        const app = await mountCoordinator([routedCapture]);
        try {
          const offer = app.offers()[0];
          if (event === "comes back") {
            await app.run(() => void store().addImage(openThread, image()));
            expect(app.closeToast).toHaveBeenCalledWith(offer?.id);
            expect(app.offers()).toHaveLength(1);
          } else {
            routing.journalDropsSource = true;
            await app.run(() => press(offer?.actionProps));
            expect(app.errors()).toHaveLength(1);
            expect(app.offers()).toHaveLength(2);
          }
          expect(attached()).toEqual([routedCapture.id]);
        } finally {
          await app.unmount();
        }
      },
    );

    it("offers a capture that was sent and lost to a reload while it was being saved", async () => {
      let finishWrites = () => {};
      const held = new Promise<void>((resolve) => (finishWrites = resolve));
      routing.beforeWrite = () => held;
      const waiting = [routedCapture];
      const app = await mountCoordinator(waiting);
      expect(attached()).toEqual([routedCapture.id]);
      await app.unmount();
      store().clearComposerContent(openThread);
      const reloaded = await mountCoordinator(waiting);
      try {
        expect(attached()).toEqual([]);
        expect(reloaded.offers()).toHaveLength(1);
      } finally {
        await reloaded.run(finishWrites);
        await reloaded.unmount();
      }
    });

    it("saves an accepted capture without a new offer when the window reloads", async () => {
      const sent = routing.drafts.hold(ComposerDraftKey.make("thread:open-thread"));
      const waiting = [{ ...routedCapture, recovered: true }];
      const app = await mountCoordinator(waiting);
      await app.run(() => press(app.offers()[0]?.actionProps));
      await app.unmount();
      const reloaded = await mountCoordinator(waiting);
      try {
        expect(reloaded.offers()).toHaveLength(1);
        sent();
        await reloaded.run(focus);
        expect(reloaded.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
        expect(attached()).toEqual([routedCapture.id]);
      } finally {
        await reloaded.unmount();
      }
    });

    it("does not attach an image again that was sent before deleting its capture failed", async () => {
      const waiting: Array<typeof routedCapture> = [];
      const app = await mountCoordinator(waiting);
      try {
        app.acknowledgeSnapShot.mockImplementationOnce(async () => {
          store().clearComposerContent(openThread);
          throw new Error("Could not remove the snapshot.");
        });
        waiting.push(routedCapture);
        await app.run(focus);
        await app.run(focus);
        expect(attached()).toEqual([]);
        expect(app.errors()).toEqual([]);
        expect(app.readSnapShot).toHaveBeenCalledTimes(1);
      } finally {
        await app.unmount();
      }
    });

    it("does not repeat the error of another capture by itself", async () => {
      openWorker();
      const waiting: Array<typeof routedCapture> = [];
      const app = await mountCoordinator(waiting);
      try {
        app.readSnapShot.mockRejectedValueOnce(new Error("Could not read the snapshot."));
        waiting.push(second, routedCapture);
        await app.run(focus);
        await app.run(() => store().clearComposerContent(worker));
        expect(app.errors()).toHaveLength(1);
        expect(imagesIn(worker)).toEqual([]);
        await app.run(focus);
        expect(imagesIn(worker)).toEqual([second.id]);
      } finally {
        await app.unmount();
      }
    });

    it("deletes a capture taken during a slow send once that send is over", async () => {
      const sent = routing.drafts.hold(ComposerDraftKey.make("thread:open-thread"));
      const app = await mountCoordinator([routedCapture]);
      try {
        for (let times = 0; times < 3; times += 1) await app.run(focus);
        expect(attached()).toEqual([routedCapture.id]);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
        sent();
        await app.run(focus);
        expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
        expect(app.readSnapShot).toHaveBeenCalledTimes(1);
        expect(app.errors()).toEqual([]);
      } finally {
        await app.unmount();
      }
    });

    it("does not attach a coordinator's image again that was sent after saving failed", async () => {
      const composer = openCoordinator();
      routing.journalDropsSource = true;
      const app = await mountCoordinator([routedCapture]);
      try {
        expect(composer.getSnapshot().attachments.map(({ id }) => id)).toEqual([routedCapture.id]);
        expect(app.errors()).toHaveLength(1);
        composer.setAttachments([]);
        await app.run(focus);
        expect(composer.getSnapshot().attachments).toEqual([]);
        expect(app.errors()).toHaveLength(1);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
      } finally {
        await app.unmount();
      }
    });

    it("takes the offer down when its image is sent from the project coordinator", async () => {
      const composer = openCoordinator();
      routing.journalDropsSource = true;
      const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
      try {
        await app.run(() => press(app.offers()[0]?.actionProps));
        expect(app.offers()).toHaveLength(2);
        await app.run(() => composer.setAttachments([]));
        expect(app.closeToast).toHaveBeenLastCalledWith(app.offers()[1]?.id);
        expect(app.offers()).toHaveLength(2);
      } finally {
        await app.unmount();
      }
    });

    it("still delivers the next capture", async () => {
      openWorker();
      const app = await mountCoordinator([routedCapture, second]);
      try {
        await vi.waitFor(async () => {
          await app.run(() => undefined);
          expect(imagesIn(worker)).toEqual([routedCapture.id, second.id]);
        });
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
        expect(app.errors()).toEqual([]);
      } finally {
        await app.unmount();
      }
    });

    it.each([
      { thread: worker, deleted: 0 },
      { thread: openThread, deleted: 1 },
    ])(
      "does not offer a capture that is in the draft of $thread.threadId after a restart",
      async ({ thread, deleted }) => {
        store().addImage(thread, image());
        // The chat is open, so its draft was compared with the host.
        const local = () => snapshotOfThreadDraft(store().getComposerDraft(thread) ?? undefined);
        const key = ComposerDraftKey.make("thread:open-thread");
        await routing.drafts.restore({ target: { environmentId, key }, local, apply: () => {} });
        const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
        try {
          expect(app.offers()).toEqual([]);
          expect(app.errors()).toEqual([]);
          expect(imagesIn(thread)).toEqual([routedCapture.id]);
          expect(app.acknowledgeSnapShot).toHaveBeenCalledTimes(deleted);
        } finally {
          await app.unmount();
        }
      },
    );

    it("does not attach an image again that was sent after saving it had failed", async () => {
      routing.journalDropsSource = true;
      const app = await mountCoordinator([routedCapture]);
      try {
        expect(app.errors()).toHaveLength(1);
        expect(attached()).toEqual([routedCapture.id]);
        await app.run(() => store().clearComposerContent(openThread));
        await app.run(focus);
        expect(attached()).toEqual([]);
        expect(app.errors()).toHaveLength(1);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
      } finally {
        await app.unmount();
      }
    });

    it("saves to the same draft when Attach is chosen again in another chat", async () => {
      routing.journalDropsSource = true;
      const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
      try {
        await app.run(() => press(app.offers()[0]?.actionProps));
        expect(app.errors()).toHaveLength(1);
        expect(app.offers()).toHaveLength(2);
        expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();

        routing.journalDropsSource = false;
        openWorker();
        await app.render();
        await app.run(() => press(app.offers()[1]?.actionProps));
        expect(attached()).toEqual([routedCapture.id]);
        expect(imagesIn(worker)).toEqual([]);
        expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
      } finally {
        await app.unmount();
      }
    });
  });

  it("offers nothing when it unmounts while the captures are listed", async () => {
    const waiting: Array<typeof routedCapture & { recovered: boolean }> = [];
    const app = await mountCoordinator(waiting);
    let list = (_waiting: DesktopPendingSnapShot[]) => {};
    vi.spyOn(app.bridge, "listPendingSnapShots").mockImplementationOnce(
      () => new Promise((resolve) => (list = resolve)),
    );
    await app.run(() => window.dispatchEvent(new Event("focus")));
    await app.unmount();
    list([{ ...routedCapture, recovered: true } as DesktopPendingSnapShot]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(app.offers()).toEqual([]);
  });

  it("keeps an accepted capture when it unmounts before the image is attached", async () => {
    const waiting = [{ ...routedCapture, recovered: true }];
    const app = await mountCoordinator(waiting);
    vi.spyOn(app.bridge, "listPendingSnapShots").mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve([...waiting]), 60)),
    );
    await app.run(() => press(app.offers()[0]?.actionProps));
    await app.unmount();
    const again = await mountCoordinator(waiting);
    try {
      await again.run(() => undefined);
      await again.run(() => undefined);
      expect(attached()).toEqual([]);
      expect(again.offers()).toHaveLength(2);
      expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
    } finally {
      await again.unmount();
    }
  });

  it("offers and attaches once when React mounts it twice", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }], null, true);
    try {
      expect(app.offers()).toHaveLength(1);
      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(attached()).toEqual([routedCapture.id]);
      expect(app.acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(routedCapture.id);
    } finally {
      await app.unmount();
    }
  });

  it("offers the capture again when attaching it fails", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
    try {
      app.readSnapShot.mockRejectedValueOnce(new Error("Could not read the snapshot."));
      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(app.errors()).toHaveLength(1);
      expect(app.acknowledgeSnapShot).not.toHaveBeenCalled();
      expect(app.offers()).toHaveLength(2);
      await app.run(() => press(app.offers()[1]?.actionProps));
      expect(attached()).toEqual([routedCapture.id]);
    } finally {
      await app.unmount();
    }
  });

  it("reports an accepted capture that is gone and forgets the choice", async () => {
    const waiting = [{ ...routedCapture, recovered: true }];
    const app = await mountCoordinator(waiting);
    try {
      waiting.length = 0;
      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(app.errors()).toHaveLength(1);
      expect(app.errors()[0]?.title).toBe("Snapshot could not be attached");
      expect(attached()).toEqual([]);
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(app.errors()).toHaveLength(1);

      // Nothing remembers the old choice: the same id is offered again and goes to the chat
      // that is open now, not to the one that was open then.
      const later = scopeThreadRef(environmentId, ThreadId.make("later-thread"));
      routing.routeThreadRef = later;
      routing.location = { href: "/env/later-thread", pathname: "/env/later-thread" };
      await app.render();
      waiting.push({ ...routedCapture, recovered: true });
      await app.run(() => window.dispatchEvent(new Event("focus")));
      expect(app.readSnapShot).toHaveBeenCalledTimes(1);
      expect(app.offers()).toHaveLength(2);
      await app.run(() => press(app.offers()[1]?.actionProps));
      expect(attached()).toEqual([]);
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(later)
          ?.images.map((image) => image.id),
      ).toEqual([routedCapture.id]);
    } finally {
      await app.unmount();
    }
  });

  it.each(["Attach", "Delete"])(
    "shows the new offer when %s fails while the old one is still leaving",
    async (action) => {
      // The real toast list: a card stays in its off-screen "starting" state until it mounts.
      let shown: ReadonlyArray<{
        type?: string | undefined;
        transitionStatus?: string | undefined;
      }> = [];
      function Cards() {
        const { toasts } = Toast.useToastManager();
        shown = toasts;
        return createElement(
          Fragment,
          null,
          toasts.map((toast) => createElement(Toast.Root, { key: toast.id, toast })),
        );
      }
      const app = await mountCoordinator(
        [{ ...routedCapture, recovered: true }],
        createElement(Toast.Provider, { toastManager }, createElement(Cards)),
      );
      const visibleOffers = () =>
        shown.filter((toast) => toast.type === "info" && toast.transitionStatus === undefined);
      try {
        expect(visibleOffers()).toHaveLength(1);
        app.readSnapShot.mockRejectedValueOnce(new Error("Could not read the snapshot."));
        app.acknowledgeSnapShot.mockRejectedValueOnce(new Error("Could not remove it."));
        const offer = app.offers()[0];
        await app.run(() =>
          press(action === "Attach" ? offer?.actionProps : offer?.data?.secondaryActionProps),
        );
        expect(app.errors()).toHaveLength(1);
        expect(app.offers()).toHaveLength(2);
        expect(visibleOffers()).toHaveLength(1);
      } finally {
        await app.unmount();
      }
    },
  );

  it("opens the conversation it attached to when another page is showing", async () => {
    const app = await mountCoordinator([{ ...routedCapture, recovered: true }]);
    try {
      routing.routeThreadRef = null;
      routing.location = { href: "/", pathname: "/" };
      await app.render();
      await app.run(() => press(app.offers()[0]?.actionProps));
      expect(attached()).toEqual([routedCapture.id]);
      expect(routing.router.navigate).toHaveBeenCalledExactlyOnceWith({ href: "/env/open-thread" });
    } finally {
      await app.unmount();
    }
  });

  it("takes the offer down when its capture is gone or the window goes away", async () => {
    const waiting = [
      { ...routedCapture, recovered: true },
      { ...second, recovered: true },
    ];
    const app = await mountCoordinator(waiting);
    waiting.shift();
    await app.run(() => window.dispatchEvent(new Event("focus")));
    expect(app.closeToast).toHaveBeenLastCalledWith(app.offers()[0]?.id);
    expect(app.offers()[1]?.id).toContain(second.id);
    await app.unmount();
    expect(app.closeToast).toHaveBeenLastCalledWith(app.offers()[1]?.id);
  });
});

it("forgets the chosen pane after a visit to a chat outside any project", async () => {
  const worker = scopeThreadRef(environmentId, ThreadId.make("worker"));
  const checkout = `${environmentId}:${projectRef.projectId}`;
  const member = { environmentId, id: projectRef.projectId, workspaceSettings: {} };
  const showProject = () => {
    routing.projectKey = "repo";
    routing.search = { thread: worker.threadId, checkout };
    routing.location = { href: "/projects/repo?thread=worker", pathname: "/projects/repo" };
    routing.routeThreadRef = null;
  };
  routing.knownThread = true;
  routing.groups = [{ projectKey: "repo", memberProjects: [member] }];
  routing.projects = [member];
  const coordinator = getProjectCoordinatorComposer(environmentId, projectRef.projectId);
  coordinator.setAttachments([]);
  showProject();
  const waiting: DesktopPendingSnapShot[] = [];
  const app = await mountCoordinator(waiting);
  try {
    const event = new Event("pointerdown");
    Object.defineProperty(event, "target", {
      value: { closest: () => ({ getAttribute: () => "coordinator" }) },
    });
    document.dispatchEvent(event);
    await app.render();

    routing.projectKey = null;
    routing.search = {};
    routing.routeThreadRef = scopeThreadRef(environmentId, ThreadId.make("outside"));
    routing.location = { href: "/env/outside", pathname: "/env/outside" };
    await app.render();
    showProject();
    await app.render();

    await app.run(() => {
      for (const fn of routing.listeners) fn({ type: "requested", id: routedCapture.id });
      waiting.push(routedCapture);
      for (const fn of routing.listeners) fn({ type: "ready", id: routedCapture.id });
    });
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(worker)
        ?.images.map((image) => image.id),
    ).toEqual([routedCapture.id]);
    expect(coordinator.getSnapshot().attachments).toEqual([]);
  } finally {
    await app.unmount();
  }
});
