/** 1864: a remote worker's ask alerts once, whether or not its thread is loaded here later. */
import type { AttentionMember } from "@specweave-studio/client-runtime/state/projectAttention";
import type { ClientSettings } from "@specweave-studio/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  mode: "notifications" as ClientSettings["notificationMode"],
  focused: false,
  /** The app is connected to the worker's machine, and its thread is loaded. */
  loaded: false,
  level: undefined as string | undefined,
  own: "studio-host" as string | null,
  ownerInUse: false,
  granted: true,
  open: vi.fn(),
  add: vi.fn((_toast: { title: unknown; actionProps: { onClick: () => void } }) => "toast-1"),
  close: vi.fn(),
  sound: vi.fn(),
  show: vi.fn((_input: { tag: string; title: string; body: string; target: object }) =>
    Promise.resolve(true),
  ),
  closeNative: vi.fn((_tag: string) => Promise.resolve()),
}));

const NOW = DateTime.makeUnsafe("2026-12-29T09:00:00.000Z");
const workerShell = () => ({
  id: "worker-1",
  projectId: "remote-project",
  title: "Release notes",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "worker-1", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "agent",
  creationSource: "mcp",
  latestRunId: "run-1",
  activeRunId: null,
  status: "running",
  lastErrorClass: null,
  pendingRuntimeRequest: { id: "request-1", kind: "command", createdAt: NOW },
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  heldQueuedCount: 0,
  pendingBackgroundTasks: [],
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
  latestRunRequestedAt: NOW,
  latestRunStartedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (environmentId: string, read: (shell: unknown) => unknown) =>
    read({
      status: "live",
      snapshot: Option.some({
        threads: environmentId === "worker-host" && state.loaded ? [workerShell()] : [],
      }),
    }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../hooks/useOpenChat", () => ({ useOpenChat: () => state.open }));
vi.mock("../hooks/useActiveNotificationThread", () => ({
  useActiveNotificationThread: () => null,
  useOnScreenProjects: () => null,
}));
vi.mock("../hooks/useNotificationProjectScope", () => ({
  usePublishLocalProjectMembership: () => undefined,
}));
vi.mock("../state/entities", () => ({
  useProjects: () => [
    {
      environmentId: "studio-host",
      id: "launching",
      title: "Website",
      workspaceSettings: state.level === undefined ? undefined : { notifications: state.level },
    },
  ],
}));
vi.mock("../hooks/useSettings", () => {
  const settings = () => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: true,
    inputNeededAlertsEnabled: false,
  });
  return {
    useClientSettings: (select: (value: ReturnType<typeof settings>) => unknown) =>
      select(settings()),
    getClientSettings: settings,
  };
});
vi.mock("../studio/machineIdentity", () => ({
  useMachineIdentities: () => (environmentId: string, label?: string | null) => ({
    environmentId,
    name: label ?? environmentId,
    color: "teal",
  }),
  machineColorProps: () => ({}),
}));
vi.mock("../state/environments", () => ({
  useEnvironmentIds: () => (state.loaded ? ["studio-host", "worker-host"] : ["studio-host"]),
  usePrimaryEnvironmentId: () => state.own,
  useUnreachableEnvironmentIds: () => new Set<string>(),
  useEnvironment: () => null,
}));
vi.mock("../notificationTarget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../notificationTarget")>()),
  readNotificationTarget: () =>
    Promise.resolve({
      status: "unknown",
      ownerAppConnected: false,
      ownerInUse: state.ownerInUse,
    }),
}));
vi.mock("./CoordinatorStepNotifications", () => ({ CoordinatorStepNotifications: () => null }));
vi.mock("./handoff/HandoffNotices", () => ({ HandoffNotices: () => null }));
vi.mock("../lib/backgroundActivityReporter", () => ({
  backgroundActivityClientId: () => "client-self",
  interactedRecentlyHere: () => true,
  appClientId: (clientId: string) => clientId,
}));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: (environmentId: string) => environmentId },
}));
vi.mock("../threadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../threadNotifications")>()),
  playNotificationSound: state.sound,
  setNotificationBadge: vi.fn(),
}));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.add, close: state.close } }));

import { setNotificationsConnected } from "../notificationConnection";
import { __resetNotificationHistoryForTests } from "../notificationHistory";
import { OWNER_HOLD_RECHECK_MS } from "../notificationOwnerHold";
import { __resetRemoteAskAlertsForTests, publishRemoteAskAlerts } from "../studio/remoteAskAlerts";
import { __resetNotificationOwnerForTests } from "../threadNotifications";
import { ThreadNotificationCoordinator } from "./ThreadNotificationCoordinator";

let renderer: ReactTestRenderer | undefined;
const storage = new Map<string, string>();
const render = () =>
  act(async () => {
    if (renderer) renderer.update(<ThreadNotificationCoordinator />);
    else renderer = create(<ThreadNotificationCoordinator />);
    await vi.advanceTimersByTimeAsync(0);
  });
type Worker = NonNullable<AttentionMember["remoteWorkers"]>[number];
const approval: Worker = {
  environmentId: "worker-host",
  remoteThreadId: "worker-1",
  state: "following",
  lastStatus: "waiting_on_you",
  title: "Release notes",
  machineLabel: "Worker host",
  updatedAt: "2026-12-29T09:00:00.000Z",
  asks: {
    projectId: "remote-project",
    pending: [{ id: "request-1", kind: "command" }],
    openDecision: null,
  },
};
const decision: Worker = {
  ...approval,
  state: "idle",
  lastStatus: "completed",
  asks: {
    projectId: "remote-project",
    pending: [],
    openDecision: { text: "Which region should this run in?", runId: "run-1" },
  },
};
const publish = (workers: readonly Worker[], over: Partial<AttentionMember> = {}) =>
  act(async () => {
    publishRemoteAskAlerts([
      {
        environmentId: "studio-host",
        projectId: "launching",
        coordinatorThreadId: null,
        freshness: "live",
        remoteWorkers: workers,
        ...over,
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);
  });
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-29T09:00:00.000Z") });
  vi.clearAllMocks();
  Object.assign(state, {
    mode: "notifications",
    focused: false,
    loaded: false,
    level: undefined,
    own: "studio-host",
    ownerInUse: false,
  });
  state.show.mockImplementation(() => Promise.resolve(true));
  __resetNotificationOwnerForTests();
  __resetNotificationHistoryForTests();
  __resetRemoteAskAlertsForTests();
  storage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
      },
      desktopBridge: {
        showThreadNotification: state.show,
        closeThreadNotification: state.closeNative,
      },
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      visibilityState: "visible",
      hasFocus: () => state.focused,
    }),
  );
  setNotificationsConnected(true);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RemoteAskNotifications", () => {
  it("raises one desktop alert that names the ask and opens the thread on its machine", async () => {
    await render();
    await publish([approval]);
    expect(state.show.mock.calls.map(([input]) => input)).toEqual([
      {
        tag: "worker-host:worker-1",
        title: "Website · Release notes",
        body: "Waiting for your approval on Worker host",
        target: {
          environmentId: "worker-host",
          threadId: "worker-1",
          projectId: "remote-project",
        },
      },
    ]);
    // Read again, unchanged or renamed, it stays one alert.
    await publish([{ ...approval, title: "Release notes 2" }]);
    await pass(120_000);
    expect(state.show).toHaveBeenCalledTimes(1);
    // Answered over there: its notification goes.
    await publish([{ ...approval, lastStatus: "running", asks: undefined }]);
    expect(state.closeNative).toHaveBeenCalledWith("worker-host:worker-1");
  });

  it("quotes a finished worker's open decision", async () => {
    await render();
    await publish([decision]);
    expect(state.show.mock.calls[0]?.[0].body).toBe(
      "Which region should this run in? on Worker host",
    );
  });

  it("alerts once when the thread loads after the alert, and when it loads before", async () => {
    await render();
    await publish([approval]);
    expect(state.show).toHaveBeenCalledTimes(1);
    state.loaded = true;
    await render();
    await pass(120_000);
    expect(state.show).toHaveBeenCalledTimes(1);

    // The other order, in a window that remembers nothing.
    await act(() => renderer?.unmount());
    renderer = undefined;
    vi.clearAllMocks();
    __resetNotificationHistoryForTests();
    __resetRemoteAskAlertsForTests();
    storage.clear();
    setNotificationsConnected(true);
    await render();
    await pass(1_000);
    expect(state.show).toHaveBeenCalledTimes(1);
    await publish([approval]);
    state.loaded = false;
    await render();
    await pass(120_000);
    expect(state.show).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["none", 0],
    ["requests", 1],
    ["all", 1],
  ])("follows the launching project's notification level %s", async (level, count) => {
    state.level = level;
    await render();
    await publish([approval]);
    expect(state.show).toHaveBeenCalledTimes(count);
  });

  it("raises nothing new while the worker's machine or the project's is away", async () => {
    await render();
    await publish([{ ...approval, reachable: false }]);
    await publish([approval], { freshness: "cached" });
    expect(state.show).not.toHaveBeenCalled();
    await publish([approval]);
    expect(state.show).toHaveBeenCalledTimes(1);
    // A reading that failed does not take the alert back.
    await publish([], { remoteWorkersComplete: false });
    expect(state.closeNative).not.toHaveBeenCalled();
  });

  it("waits while a person is at the launching machine, and asks once more (1436)", async () => {
    state.own = "another-host";
    state.ownerInUse = true;
    await render();
    await publish([approval]);
    expect(state.show).not.toHaveBeenCalled();
    state.ownerInUse = false;
    await pass(OWNER_HOLD_RECHECK_MS);
    expect(state.show).toHaveBeenCalledTimes(1);
  });

  it("tries again after the system refused it, with one sound", async () => {
    state.mode = "notifications-and-sound";
    state.show.mockImplementationOnce(() => Promise.resolve(false));
    await render();
    await publish([approval]);
    expect(state.show).toHaveBeenCalledTimes(1);
    await pass(30_000);
    expect(state.show).toHaveBeenCalledTimes(2);
    await pass(120_000);
    expect(state.show).toHaveBeenCalledTimes(2);
  });

  it("shows a toast in a window in use, and opens the thread from it", async () => {
    state.focused = true;
    await render();
    await publish([approval]);
    expect(state.show).not.toHaveBeenCalled();
    expect(state.add).toHaveBeenCalledTimes(1);
    state.add.mock.calls[0]![0].actionProps.onClick();
    expect(state.open).toHaveBeenCalledWith({
      environmentId: "worker-host",
      threadId: "worker-1",
      projectId: "remote-project",
    });
    await publish([]);
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("alerts for an older machine that says only that its worker waits, once per wait", async () => {
    const unnamed: Worker = { ...approval, asks: undefined };
    await render();
    await publish([unnamed]);
    expect(state.show.mock.calls[0]?.[0].body).toBe("Waiting for you on Worker host");
    // Its row is written again while it still waits: the same ask.
    await publish([{ ...unnamed, updatedAt: "2026-12-29T09:30:00.000Z" }]);
    expect(state.show).toHaveBeenCalledTimes(1);
    await publish([{ ...unnamed, lastStatus: "running" }]);
    await publish([{ ...unnamed, updatedAt: "2026-12-29T10:00:00.000Z" }]);
    expect(state.show).toHaveBeenCalledTimes(2);
  });
});
