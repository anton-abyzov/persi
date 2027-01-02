/**
 * Persi dies while a message is being sent and a capture was attached meanwhile. The modules load
 * again for the second run, over the localStorage, journal, host and captures the first one left.
 */
import { scopeProjectRef, scopeThreadRef } from "@specweave-studio/client-runtime/environment";
import {
  ComposerDraftKey,
  type ComposerDraftPutInput,
  type ComposerDraftRecord,
  EnvironmentId,
  ProjectId,
  type ScopedThreadRef,
  ThreadId,
} from "@specweave-studio/contracts";
import { act, createElement, Fragment } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { DurableDraftJournalEntry } from "../../lib/durableComposerDrafts";

const kept = vi.hoisted(() => {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
  vi.stubGlobal("localStorage", localStorage);
  return {
    localStorage,
    journal: new Map<string, DurableDraftJournalEntry>(),
    host: new Map<string, ComposerDraftRecord>(),
    puts: [] as ComposerDraftPutInput[],
    route: { threadRef: null as unknown, projectKey: null as string | null, href: "/" },
    projects: [] as unknown[],
  };
});

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ href: kept.route.href, pathname: kept.route.href }),
  useParams: () => ({ projectKey: kept.route.projectKey }),
  useSearch: () => ({}),
  useRouter: () => ({
    state: { location: { href: kept.route.href } },
    navigate: async () => undefined,
  }),
  useNavigate: () => async () => undefined,
}));
vi.mock("../../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: async () => null,
    routeDraftId: null,
    routeThreadRef: kept.route.threadRef,
  }),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    startScratchThread: async () => null,
  }),
}));
vi.mock("../../hooks/useSettings", () => ({
  useLegacySidebarEnabled: () => false,
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({ projectCoordinatorMachines: {}, snapShotPlaySound: false, snapShotAnimations: false }),
}));
vi.mock("../settings/useSettingsProjectGroups", () => ({
  useSettingsProjectGroups: () =>
    kept.projects.length > 0 ? [{ projectKey: "repo", memberProjects: kept.projects }] : [],
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "restart-host" }));
vi.mock("../../studio/unreachableHosts", () => ({ useUnreachableHosts: () => new Set() }));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  readThreadShell: () => ({ id: "known" }),
  readProjects: () => kept.projects,
}));
vi.mock("../../connection/catalog", async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const connected = Atom.make(AsyncResult.success({ phase: "connected" }));
  const module = await original<typeof import("../../connection/catalog")>();
  return {
    ...module,
    environmentCatalog: { ...module.environmentCatalog, stateAtom: () => connected },
  };
});
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("../../lib/durableComposerDraftJournal", () => ({
  createIndexedDbDraftJournal: () => ({
    write: async (entry: DurableDraftJournalEntry) => void kept.journal.set(entry.key, entry),
    read: async (key: string) => kept.journal.get(key),
    remove: async (key: string) => void kept.journal.delete(key),
  }),
}));
vi.mock("../../lib/durableComposerDrafts", async (original) => {
  const module = await original<typeof import("../../lib/durableComposerDrafts")>();
  return {
    ...module,
    createDurableDraftSync: (options: Parameters<typeof module.createDurableDraftSync>[0]) =>
      module.createDurableDraftSync({
        ...options,
        transport: {
          get: async (_environmentId, key) => kept.host.get(key) ?? null,
          put: async (_environmentId, input) => {
            kept.puts.push(input);
            kept.host.set(input.key, {
              key: input.key,
              prompt: input.prompt,
              editedAt: input.editedAt,
              revision: kept.puts.length,
              attachments: input.attachments.map((attachment) => ({
                ...attachment,
                dataBase64: attachment.dataBase64 ?? "",
              })),
            });
            return { revision: kept.puts.length, missingAttachmentIds: [] };
          },
        },
      }),
  };
});

const environmentId = EnvironmentId.make("restart-host");
const thread = scopeThreadRef(environmentId, ThreadId.make("sending-thread"));
const otherThread = scopeThreadRef(environmentId, ThreadId.make("other-thread"));
const projectRef = scopeProjectRef(environmentId, ProjectId.make("restart-project"));
const capture = {
  id: "12345678-1234-1234-1234-123456789abc",
  name: "window.png",
  mimeType: "image/png" as const,
  sizeBytes: 3,
  dataUrl: "data:image/png;base64,AQID",
  source: {
    kind: "snap-shot" as const,
    capturedAt: "2026-10-27T00:42:15.142Z",
    appName: "Editor",
    windowTitle: "main.ts",
  },
};
const MESSAGE = "The message being sent";

type Page = "sending chat" | "other chat";
let running: { stop: () => Promise<void> } | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  kept.localStorage.clear();
  kept.journal.clear();
  kept.host.clear();
  kept.puts.length = 0;
  kept.projects = [];
});
afterEach(async () => {
  await running?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One run of the app: its own modules, with the composers and the capture coordinator. */
async function run(kind: "thread" | "coordinator", page: Page, waiting: object[]) {
  await running?.stop();
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", kept.localStorage);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0));
  const session = new Map<string, string>();
  const readSnapShot = vi.fn(async () => capture);
  const acknowledgeSnapShot = vi.fn(async () => void waiting.splice(0));
  const win = Object.assign(new EventTarget(), {
    localStorage: kept.localStorage,
    sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => void session.set(key, value),
    },
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false }),
    desktopBridge: {
      requestSnapShotPermissions: vi.fn(),
      getSnapShotState: vi.fn(),
      checkSnapShotShortcut: vi.fn(),
      setSnapShotShortcutSuppressed: vi.fn(),
      listPendingSnapShots: async () => [...waiting],
      readSnapShot,
      acknowledgeSnapShot,
      onSnapShotEvent: () => () => undefined,
    },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { visibilityState: "visible", documentElement: {} }),
  );

  const { SnapShotCoordinator } = await import("./SnapShotCoordinator");
  const bindings = await import("../../lib/durableComposerDraftBindings");
  const { useComposerDraftStore } = await import("../../composerDraftStore");
  const composers = await import("../../studio/projectCoordinatorComposer");
  const { toastManager } = await import("../ui/toast");
  const addToast = vi.spyOn(toastManager, "add");
  const composer = composers.getProjectCoordinatorComposer(environmentId, projectRef.projectId);
  const ThreadComposer = ({ target }: { target: ScopedThreadRef }) => {
    bindings.useDurableThreadDraftRestore(target);
    return null;
  };
  const CoordinatorComposer = () => {
    bindings.useDurableCoordinatorDraft(environmentId, projectRef.projectId, composer);
    return null;
  };
  const tree = (shown: Page) => {
    const sending = shown === "sending chat";
    const project = sending && kind === "coordinator";
    kept.projects =
      kind === "coordinator"
        ? [{ environmentId, id: projectRef.projectId, workspaceSettings: {} }]
        : [];
    kept.route = {
      threadRef: project ? null : sending ? thread : otherThread,
      projectKey: project ? "repo" : null,
      href: `/${kind}/${shown}`,
    };
    return createElement(
      Fragment,
      null,
      createElement(SnapShotCoordinator),
      project
        ? createElement(CoordinatorComposer)
        : createElement(ThreadComposer, {
            key: shown,
            target: sending ? thread : otherThread,
          }),
    );
  };
  // Longer than the pause before a draft goes to the host. Files are read between the steps.
  const settle = async () => {
    for (let step = 0; step < 10; step += 1) {
      await vi.advanceTimersByTimeAsync(50);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(tree(page));
    await settle();
  });
  running = {
    stop: async () => {
      running = null;
      await act(() => renderer?.unmount());
    },
  };
  const step = (action: () => void) =>
    act(async () => {
      action();
      await settle();
    });
  const store = () => useComposerDraftStore.getState();
  return {
    acknowledgeSnapShot,
    offers: () => addToast.mock.calls.map(([toast]) => toast).filter(({ type }) => type === "info"),
    errors: () =>
      addToast.mock.calls.map(([toast]) => toast).filter(({ type }) => type === "error"),
    step,
    open: (shown: Page) =>
      step(() => {
        renderer?.update(tree(shown));
        // What the chat's composer does with its images when it opens (ChatComposer.tsx).
        const draft = store().getComposerDraft(thread);
        if (kind === "thread" && draft && draft.images.length > 0) {
          void store().syncPersistedAttachments(thread, [...draft.persistedAttachments]);
        }
      }),
    type: (text: string) =>
      step(() => {
        if (kind === "coordinator") composer.setPrompt(text);
        else store().setPrompt(thread, text);
      }),
    /** The composer clears at once, and the host never answers. */
    send: () => {
      if (kind === "coordinator") {
        bindings.durableComposerDrafts.hold(
          ComposerDraftKey.make(`coordinator:${projectRef.projectId}`),
        );
        composer.setPrompt("");
        composer.setAttachments([]);
      } else {
        bindings.holdDurableThreadDraft(thread);
        store().clearComposerContent(thread);
      }
    },
    focus: () => step(() => win.dispatchEvent(new Event("focus"))),
    draft: () => {
      const { prompt, attachments } =
        kind === "coordinator"
          ? composer.getSnapshot()
          : bindings.snapshotOfThreadDraft(store().getComposerDraft(thread) ?? undefined);
      return { prompt, images: attachments.map(({ id }) => id) };
    },
  };
}

it.each(["thread", "coordinator"] as const)(
  "keeps the message and the capture when Persi died during a send in a %s",
  async (kind) => {
    const key = kind === "thread" ? "thread:sending-thread" : `coordinator:${projectRef.projectId}`;
    const waiting: object[] = [];
    const before = await run(kind, "sending chat", waiting);
    await before.type(MESSAGE);
    expect(kept.journal.get(key)?.snapshot.prompt).toBe(MESSAGE);
    expect(kept.host.get(key)?.prompt).toBe(MESSAGE);
    await before.step(before.send);
    waiting.push({ ...capture });
    await before.focus();
    expect(before.draft()).toEqual({ prompt: "", images: [capture.id] });
    expect(before.acknowledgeSnapShot).not.toHaveBeenCalled();
    expect(kept.journal.get(key)?.snapshot.prompt).toBe(MESSAGE);

    // The next run opens on another chat.
    kept.puts.length = 0;
    waiting[0] = { ...capture, recovered: true };
    const after = await run(kind, "other chat", waiting);
    await after.focus();
    expect(kept.journal.get(key)?.snapshot).toMatchObject({ prompt: MESSAGE, attachments: [] });
    expect(kept.puts).toEqual([]);
    expect(after.acknowledgeSnapShot).not.toHaveBeenCalled();
    expect(after.errors()).toEqual([]);

    // Opening the chat brings the message back. The capture is still on disk, and offered.
    await after.open("sending chat");
    expect(after.draft()).toEqual({ prompt: MESSAGE, images: [] });
    expect(kept.host.get(key)?.prompt).toBe(MESSAGE);
    expect(after.acknowledgeSnapShot).not.toHaveBeenCalled();
    expect(after.offers()).toHaveLength(1);

    const attach = after.offers()[0]?.actionProps as unknown as { onClick: () => void };
    await after.step(() => attach.onClick());
    expect(after.draft()).toEqual({ prompt: MESSAGE, images: [capture.id] });
    expect(kept.journal.get(key)?.snapshot).toMatchObject({
      prompt: MESSAGE,
      attachments: [{ id: capture.id }],
    });
    expect(after.acknowledgeSnapShot).toHaveBeenCalledTimes(1);
    expect(after.errors()).toEqual([]);
  },
);

it("saves the capture once its chat was opened and the host has no newer draft", async () => {
  const waiting: object[] = [];
  const before = await run("thread", "sending chat", waiting);
  await before.step(before.send);
  waiting.push({ ...capture });
  await before.focus();
  expect(before.draft().images).toEqual([capture.id]);

  const after = await run("thread", "other chat", waiting);
  expect(after.acknowledgeSnapShot).not.toHaveBeenCalled();
  expect(kept.journal.size).toBe(0);
  await after.open("sending chat");
  // Any edit is enough, before the message is sent.
  await after.type("Look at this");
  expect(after.draft().images).toEqual([capture.id]);
  expect(after.acknowledgeSnapShot).toHaveBeenCalledTimes(1);
  expect(after.offers()).toEqual([]);
});
