import { __resetNotificationEpisodesForTests } from "../notificationEpisodes";
import type { ClientSettings } from "@specweave-studio/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  mode: "off" as ClientSettings["notificationMode"],
  inApp: true,
  inputAlerts: false,
  title: "Fix the login form",
  runId: "run-1",
  requestId: "request-1",
  requestTime: "2026-09-13T09:00:00.000Z",
  revision: "2026-09-13T09:00:00.000Z",
  signin: false,
  plan: false,
  held: 0,
  idle: false,
  settled: false,
  deleted: false,
  present: true,
  extraThreads: [] as unknown[],
  blocker: null as string | null,
  latestUserAuthoredMessageAt: null as string | null,

  active: { environmentId: "env-1", threadId: "other-thread" },
  focused: true,
  visible: "visible",
  live: true,
  completedAt: null as string | null,
  archivedAt: null as string | null,
  input: false,
  approval: false,
  sessionError: false,
  turnError: false,
  limited: false,
  subagent: false,
  coordinatorThreadId: undefined as string | undefined,
  level: undefined as string | undefined,
  creationSource: "web" as "web" | "provider" | "mcp",
  createdBy: "user" as "user" | "agent",
  background: [] as Array<{ taskId: string; kind: "command" | "monitor" }>,
  add: vi.fn(
    (_toast: { title: string; description: string; actionProps: { onClick: () => void } }) =>
      "toast-1",
  ),
  close: vi.fn(),
  navigate: vi.fn(),
  groups: [] as unknown[],
  paneThread: null as string | null,
  paneEnvironment: null as string | null,
  checkout: null as string | null,
  sound: vi.fn(),
  notification: vi.fn(function (_title: string, options: NotificationOptions) {
    return Object.assign(new EventTarget(), { tag: options.tag, close: vi.fn() });
  }),
  environmentIds: ["env-1"],
  primary: null as string | null,
  clientId: "client-self",
  recentInput: false,
  targetReads: [] as string[],
  targetRead: (): Promise<unknown> =>
    Promise.resolve({ status: "unknown", ownerAppConnected: false }),
  executionState: undefined as "running" | "fenced" | undefined,
  executionMachineId: undefined as string | undefined,
  executionMachineLabel: undefined as string | undefined,
  environmentLabel: undefined as string | undefined,
  ownerMachineId: undefined as string | undefined,
}));

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T09:00:00.000Z");

function mockThreadShell() {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: state.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: "thread-1",
      parentThreadId: state.subagent ? (state.coordinatorThreadId ?? "parent") : null,
      relationshipToParent: state.subagent ? "subagent" : null,
    },
    forkedFrom: null,
    createdBy: state.createdBy,
    creationSource: state.creationSource,
    latestRunId: state.runId,
    activeRunId: null,
    status: state.idle
      ? "idle"
      : state.completedAt
        ? "completed"
        : state.sessionError || state.turnError || state.limited
          ? "failed"
          : "running",
    lastErrorClass: state.limited ? "usage_limit" : null,
    pendingRuntimeRequest: state.input
      ? {
          id: state.requestId,
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(state.requestTime),
        }
      : state.approval
        ? {
            id: state.requestId,
            kind: "command",
            createdAt: DateTime.makeUnsafe(state.requestTime),
          }
        : state.signin
          ? {
              id: state.requestId,
              kind: "auth_refresh",
              createdAt: DateTime.makeUnsafe(state.requestTime),
            }
          : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: state.latestUserAuthoredMessageAt
      ? DateTime.makeUnsafe(state.latestUserAuthoredMessageAt)
      : null,
    reportedBlocker: state.blocker,
    hasActionableProposedPlan: state.plan,
    heldQueuedCount: state.held,
    pendingBackgroundTasks: state.background,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: DateTime.makeUnsafe(state.revision),
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: state.completedAt ? DateTime.makeUnsafe(state.completedAt) : undefined,
    archivedAt: state.archivedAt ? DateTime.makeUnsafe(state.archivedAt) : null,
    settledOverride: state.settled ? "settled" : null,
    settledAt: state.settled ? SHELL_NOW : null,
    lastVisitedAt: null,
    deletedAt: state.deleted ? SHELL_NOW : null,
    ...(state.executionState === undefined ? {} : { executionState: state.executionState }),
    ...(state.executionMachineId === undefined
      ? {}
      : { executionMachineId: state.executionMachineId }),
    ...(state.ownerMachineId === undefined ? {} : { ownerMachineId: state.ownerMachineId }),
    ...(state.executionMachineLabel === undefined
      ? {}
      : { executionMachineLabel: state.executionMachineLabel }),
  };
}

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, read: (shell: unknown) => unknown) =>
    read({
      status: state.live ? "live" : "disconnected",
      snapshot: Option.some({
        threads: state.present ? [...state.extraThreads, mockThreadShell()] : [],
      }),
    }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
  useParams: () => state.active,
  useSearch: (options: { select: (search: Record<string, unknown>) => unknown }) =>
    options.select({
      thread: state.paneThread,
      threadEnvironment: state.paneEnvironment,
      checkout: state.checkout,
    }),
}));
vi.mock("./settings/useSettingsProjectGroups", () => ({
  readSettingsProjectGroups: () => state.groups,
  useSettingsProjectGroups: () => state.groups,
}));
vi.mock("../state/entities", () => ({
  useProjects: () => [
    {
      environmentId: "env-1",
      id: "project-1",
      title: "Persi",
      workspaceSettings:
        state.level === undefined && state.coordinatorThreadId === undefined
          ? undefined
          : {
              ...(state.level === undefined ? {} : { notifications: state.level }),
              ...(state.coordinatorThreadId === undefined
                ? {}
                : { coordinatorThreadId: state.coordinatorThreadId }),
            },
    },
  ],
  readThreadShell: ({ environmentId, threadId }: { environmentId: string; threadId: string }) =>
    environmentId === "env-1" && threadId === "thread-1"
      ? { ...mockThreadShell(), environmentId }
      : null,
}));
vi.mock("../hooks/useSettings", () => ({
  useClientSettings: (
    select: (
      settings: Pick<
        ClientSettings,
        "notificationMode" | "inAppNotificationsEnabled" | "inputNeededAlertsEnabled"
      >,
    ) => unknown,
  ) =>
    select({
      notificationMode: state.mode,
      inAppNotificationsEnabled: state.inApp,
      inputNeededAlertsEnabled: state.inputAlerts,
    }),
  getClientSettings: () => ({ notificationMode: state.mode }),
}));
// Its machine names resolve through the connection runtime, which these tests do not start.
vi.mock("../studio/machineIdentity", () => ({
  useMachineIdentities: () => (environmentId: string, fallbackLabel?: string | null) => ({
    environmentId,
    name: fallbackLabel ?? environmentId,
    color: "teal",
  }),
  machineColorProps: (identity: { color: string } | null | undefined) =>
    identity ? { "data-machine-color": identity.color } : {},
}));
vi.mock("../state/environments", () => ({
  useEnvironmentIds: () => state.environmentIds,
  usePrimaryEnvironmentId: () => state.primary,
  useUnreachableEnvironmentIds: () => new Set<string>(),
  useEnvironments: () => ({ environments: [] }),
  useMachinePlaces: () => [],
  useEnvironment: () =>
    state.environmentLabel === undefined ? null : { label: state.environmentLabel },
}));
vi.mock("../notificationTarget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../notificationTarget")>()),
  readNotificationTarget: (environmentId: string) => {
    state.targetReads.push(environmentId);
    return state.targetRead();
  },
}));
vi.mock("./CoordinatorStepNotifications", () => ({ CoordinatorStepNotifications: () => null }));
vi.mock("../lib/backgroundActivityReporter", () => ({
  backgroundActivityClientId: () => state.clientId,
  interactedRecentlyHere: () => state.recentInput,
  appClientId: (clientId: string) => clientId.split(":")[0],
}));
vi.mock("../state/shell", () => ({
  environmentShell: { stateValueAtom: vi.fn() },
}));
vi.mock("../threadNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../threadNotifications")>()),
  playNotificationSound: state.sound,
  setNotificationBadge: vi.fn(),
}));
vi.mock("./ui/toast", () => ({
  toastManager: { add: state.add, close: state.close },
}));

import { __resetNotificationOwnerForTests } from "../threadNotifications";
import { setNotificationsConnected } from "../notificationConnection";
import { __resetNotificationHistoryForTests } from "../notificationHistory";
import { setOpenSubagentPeek } from "../studio/subagentPeekStore";
import { ThreadNotificationCoordinator } from "./ThreadNotificationCoordinator";

let renderer: ReactTestRenderer | undefined;

async function render() {
  await act(() => {
    if (renderer) renderer.update(<ThreadNotificationCoordinator />);
    else renderer = create(<ThreadNotificationCoordinator />);
  });
}

async function complete() {
  state.completedAt = "2026-09-13T10:00:00.000Z";
  await render();
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetNotificationOwnerForTests();
  __resetNotificationHistoryForTests();
  __resetNotificationEpisodesForTests();
  Object.assign(state, {
    paneThread: null,
    paneEnvironment: null,
    checkout: null,
    groups: [],
    mode: "off",
    inApp: true,
    inputAlerts: false,
    title: "Fix the login form",
    runId: "run-1",
    requestId: "request-1",
    requestTime: "2026-09-13T09:00:00.000Z",
    revision: "2026-09-13T09:00:00.000Z",
    signin: false,
    plan: false,
    held: 0,
    idle: false,
    settled: false,
    deleted: false,
    present: true,
    extraThreads: [],
    blocker: null,
    latestUserAuthoredMessageAt: null,
    active: { environmentId: "env-1", threadId: "other-thread" },
    focused: true,
    visible: "visible",
    live: true,
    completedAt: null,
    archivedAt: null,
    input: false,
    approval: false,
    sessionError: false,
    turnError: false,
    coordinatorThreadId: undefined,
    limited: false,
    subagent: false,
    level: undefined,
    creationSource: "web",
    createdBy: "user",
    background: [],
    environmentIds: ["env-1"],
    primary: null,
    clientId: "client-self",
    recentInput: false,
    targetReads: [],
    targetRead: () => Promise.resolve({ status: "unknown", ownerAppConnected: false }),
    executionState: undefined,
    executionMachineId: undefined,
    executionMachineLabel: undefined,
    environmentLabel: undefined,
    ownerMachineId: undefined,
  });
  setOpenSubagentPeek(null);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", new EventTarget());
  setNotificationsConnected(true);
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visible;
    },
    hasFocus: () => state.focused,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("Notification", Object.assign(state.notification, { permission: "granted" }));
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

// 1552: a question's card stays in the window the person is using.
describe("needs-you toasts stay until answered or opened (1552)", () => {
  const showThreadNotification = vi.fn(async (_input: unknown) => true);

  beforeEach(() => {
    // M5's settings on November 28: sounds and in-app news off, input-needed alerts on.
    state.mode = "off";
    state.inApp = false;
    state.inputAlerts = true;
    // M5's window, focused, viewing m1's coordinator; the thread belongs to m1.
    state.focused = true;
    state.primary = "env-m5";
    state.active = { environmentId: "env-1", threadId: "project-coordinator" };
    Object.assign(window, { desktopBridge: { showThreadNotification } });
  });

  it("keeps an m1 worker's question on M5's focused window with no timeout", async () => {
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add).toHaveBeenLastCalledWith(expect.objectContaining({ timeout: 0 }));
    expect(showThreadNotification).not.toHaveBeenCalled();
    expect(state.sound).not.toHaveBeenCalled();
    // Ten seconds of focus pass, and the window takes focus again: the card stays.
    window.dispatchEvent(new Event("focus"));
    await render();
    expect(state.close).not.toHaveBeenCalled();
  });

  it.each([
    ["the question is answered", { input: false }],
    ["another machine runs the thread", { executionState: "fenced" }],
  ])("closes the card once %s", async (_name, change) => {
    await render();
    state.input = true;
    await render();
    Object.assign(state, change);
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("closes the card when the person opens that thread", async () => {
    await render();
    state.input = true;
    await render();
    expect(state.close).not.toHaveBeenCalled();
    state.active = { environmentId: "env-1", threadId: "thread-1" };
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("closes a nested subagent approval toast when its host thread opens", async () => {
    state.subagent = true;
    state.creationSource = "mcp";
    const host = {
      ...mockThreadShell(),
      id: "parent",
      lineage: { rootThreadId: "parent", parentThreadId: null, relationshipToParent: null },
      pendingRuntimeRequest: null,
      status: "running",
    };
    state.extraThreads = [host];
    await render();
    // A new thread takes the place where the host stood.
    state.extraThreads = [{ ...host, id: "newer" }, host];
    state.approval = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.close).not.toHaveBeenCalled();
    state.active = { environmentId: "env-1", threadId: "parent" };
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("keeps the usual 10 s for a finished thread", async () => {
    state.inApp = true;
    await render();
    await complete();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.add.mock.calls[0]?.[0]).not.toHaveProperty("timeout");
  });
});

describe("an input-needed card says which thread asks what (1772)", () => {
  const relay = "Should [CPU check](studio://thread/t2) stop the **helper** process?";

  beforeEach(() => {
    state.inputAlerts = true;
    state.idle = true;
  });

  const description = () => {
    const shown = state.add.mock.calls.at(-1)?.[0] as { description: unknown } | undefined;
    return JSON.stringify(shown?.description);
  };

  it("names the project and quotes the report's open Blockers", async () => {
    await render();
    state.blocker = relay;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(description()).toContain("Persi · Fix the login form");
    expect(description()).toContain("Should CPU check stop the helper process?");
  });

  it("leaves the project out while its page is on screen", async () => {
    state.active = { projectKey: "persi" } as never;
    state.groups = [
      { projectKey: "persi", memberProjects: [{ environmentId: "env-1", id: "project-1" }] },
    ];
    await render();
    state.blocker = relay;
    await render();
    expect(description()).toContain('"Fix the login form"');
    expect(description()).not.toContain("Persi ·");
  });

  it("closes the card once the next report says Blockers: none", async () => {
    await render();
    state.blocker = relay;
    await render();
    expect(state.close).not.toHaveBeenCalled();
    state.blocker = null;
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("keeps the Input needed toast alive across side turns without re-popping, alerts on A -> B -> A, and withdraws once resolved (2143)", async () => {
    const inputNeededCalls = () =>
      state.add.mock.calls.filter(([toast]) => toast.title === "Input needed");

    await render();
    state.blocker = 'Say "publish X" to post the draft.';
    state.runId = "run-17";
    state.revision = "2026-09-13T09:01:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(1);
    expect(state.close).not.toHaveBeenCalled();

    // Side turn runs while carrying the same blocker, then completes as run-18:
    // the existing toast must stay open (never withdrawn) and must not re-pop.
    state.idle = false;
    state.completedAt = null;
    state.runId = "run-18";
    state.revision = "2026-09-13T09:02:00.000Z";
    await render();
    expect(state.close).not.toHaveBeenCalled();

    state.idle = true;
    state.completedAt = "2026-09-13T09:03:00.000Z";
    state.revision = "2026-09-13T09:03:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(1);
    expect(state.close).not.toHaveBeenCalled();

    // A person's own reply (moving latestUserAuthoredMessageAt, e.g. from phone or web)
    // withdraws the desktop toast while the agent works, and re-alerts if the agent asks again.
    state.latestUserAuthoredMessageAt = "2026-09-13T09:03:30.000Z";
    state.idle = false;
    state.completedAt = null;
    state.runId = "run-18b";
    state.revision = "2026-09-13T09:03:30.000Z";
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
    state.close.mockClear();
    state.idle = true;
    state.completedAt = "2026-09-13T09:03:45.000Z";
    state.revision = "2026-09-13T09:03:45.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(2);

    // Changing blocker A -> B -> A withdraws A, alerts on B, then alerts again on the second A.
    state.runId = "run-19";
    state.blocker = 'Say "publish YouTube" to post the video.';
    state.revision = "2026-09-13T09:04:00.000Z";
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
    expect(inputNeededCalls()).toHaveLength(3);

    state.runId = "run-20";
    state.blocker = 'Say "publish X" to post the draft.';
    state.revision = "2026-09-13T09:05:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(4);

    // Resolving the blocker while a side turn is running still withdraws the carried toast.
    state.close.mockClear();
    state.idle = false;
    state.completedAt = null;
    state.runId = "run-21";
    state.revision = "2026-09-13T09:06:00.000Z";
    await render();
    expect(state.close).not.toHaveBeenCalled();

    state.blocker = null;
    state.idle = true;
    state.completedAt = "2026-09-13T09:07:00.000Z";
    state.revision = "2026-09-13T09:07:00.000Z";
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");

    // Re-raising the identical blocker after resolution starts a fresh episode and alerts again.
    state.blocker = 'Say "publish X" to post the draft.';
    state.runId = "run-22";
    state.revision = "2026-09-13T09:08:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(5);
  });

  it("alerts once on cold start for a blocker raised while closed, and keeps it quiet across side turns (2143)", async () => {
    const inputNeededCalls = () =>
      state.add.mock.calls.filter(([toast]) => toast.title === "Input needed");

    state.blocker = 'Say "publish X" to post the draft.';
    state.runId = "run-17";
    state.revision = "2026-09-13T09:01:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(1);

    // Side turn runs and completes carrying the same pre-existing blocker: toast stays open, no second toast.
    state.idle = false;
    state.runId = "run-18";
    state.revision = "2026-09-13T09:02:00.000Z";
    await render();
    expect(state.close).not.toHaveBeenCalled();

    state.idle = true;
    state.completedAt = "2026-09-13T09:03:00.000Z";
    state.revision = "2026-09-13T09:03:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(1);
    expect(state.close).not.toHaveBeenCalled();

    // A genuinely new blocker wording after cold start alerts once.
    state.blocker = 'Say "publish LinkedIn" to post the draft.';
    state.runId = "run-19";
    state.revision = "2026-09-13T09:04:00.000Z";
    await render();
    expect(inputNeededCalls()).toHaveLength(2);
  });

  it("does not overwrite an open Input needed system notification with Finished when a side turn completes (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.focused = false;
      state.visible = "hidden";
      state.level = "all";

      await render();
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-17";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );

      // A side turn starts and completes while the same blocker stays open:
      // no "Finished" system notification may replace the open "Input needed" notification.
      state.idle = false;
      state.completedAt = null;
      state.runId = "run-18";
      state.revision = "2026-09-13T09:02:00.000Z";
      await render();

      state.completedAt = "2026-09-13T09:03:00.000Z";
      state.revision = "2026-09-13T09:03:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);

      // Once the blocker clears and a later turn completes, "Finished" alerts normally.
      state.blocker = null;
      state.runId = "run-19";
      state.completedAt = "2026-09-13T09:04:00.000Z";
      state.revision = "2026-09-13T09:04:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(2);
      expect(state.notification.mock.calls[1]?.[1]?.body).toBe("Finished");
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts on an open question after a usage-limit stop auto-resumes and finishes cleanly (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.focused = false;
      state.visible = "hidden";
      state.level = "all";

      await render();
      // Initial blocker alerts once.
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-17";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);

      // Person replies -> run starts, hits usage limit while carrying the blocker.
      state.latestUserAuthoredMessageAt = "2026-09-13T09:02:00.000Z";
      state.idle = false;
      state.limited = true;
      state.runId = "run-18";
      state.revision = "2026-09-13T09:02:05.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(2);
      expect(state.notification.mock.calls[1]?.[1]?.body).toBe("Usage limit reached");

      // Persi auto-resumes after the usage limit and finishes with the same question still open:
      // the episode was not consumed during the limit stop, so the question alerts cleanly.
      state.limited = false;
      state.runId = "run-19";
      state.completedAt = "2026-09-13T09:03:00.000Z";
      state.revision = "2026-09-13T09:03:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(3);
      expect(state.notification.mock.calls[2]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("still alerts on an open question for a failed delegated worker or cold-opened failed thread (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.focused = false;
      state.visible = "hidden";
      state.level = "coordinator";
      state.subagent = true;
      state.coordinatorThreadId = "coord-1";

      // Cold start on an already failed delegated worker with an open question must alert immediately.
      state.idle = false;
      state.blocker = 'Say "publish X" to post the draft.';
      state.turnError = true;
      state.runId = "run-20";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );

      // Person replies, next run also fails on the delegated worker (where failure news is muted
      // at default coordinator level): the open question must still alert.
      state.latestUserAuthoredMessageAt = "2026-09-13T09:02:00.000Z";
      state.runId = "run-21";
      state.revision = "2026-09-13T09:02:05.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(2);
      expect(state.notification.mock.calls[1]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts on an open question on a failed main thread under default settings (off + in-app off + inputAlerts on) (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "off";
      state.inApp = false;
      state.inputAlerts = true;
      state.focused = true;
      state.visible = "visible";
      state.level = "coordinator";

      await render();
      // Main thread transitions to failed while carrying an open question.
      // Because default settings disable operational failure news, the question must still alert via toast.
      state.idle = false;
      state.blocker = 'Say "publish X" to post the draft.';
      state.turnError = true;
      state.runId = "run-22";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.add).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(state.add.mock.calls[0]?.[0])).toContain("Input needed");
      expect(JSON.stringify(state.add.mock.calls[0]?.[0])).toContain(
        'Say \\"publish X\\" to post the draft.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("announces the open question text (not Usage limit reached) under default settings when limited in background (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "off";
      state.inApp = false;
      state.inputAlerts = true;
      state.focused = false;
      state.visible = "hidden";
      state.level = "coordinator";

      await render();
      state.idle = false;
      state.limited = true;
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-23";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );
      expect(state.notification.mock.calls[0]?.[1]?.body).not.toBe("Usage limit reached");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the question toast when desktop news is on, in-app news is off, and a limited thread runs while focused elsewhere (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.inApp = false;
      state.inputAlerts = true;
      state.focused = true;
      state.visible = "visible";
      state.level = "coordinator";

      await render();
      state.idle = false;
      state.limited = true;
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-24";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.add).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(state.add.mock.calls[0]?.[0])).toContain("Input needed");
      expect(JSON.stringify(state.add.mock.calls[0]?.[0])).toContain(
        'Say \\"publish X\\" to post the draft.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts once with the open question (not twice) when a failed main thread updates again with notices on (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.inApp = true;
      state.inputAlerts = true;
      state.focused = false;
      state.visible = "hidden";
      state.level = "coordinator";

      await render();
      state.idle = false;
      state.turnError = true;
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-25";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );

      // A later metadata update while still failed must not fire a second alert.
      state.revision = "2026-09-13T09:01:30.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts immediately when a new blocker arrives after the limit notice on the same limited run (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.inApp = true;
      state.inputAlerts = true;
      state.focused = false;
      state.visible = "hidden";
      state.level = "coordinator";

      await render();
      // First transition to limited without a blocker -> Usage limit reached notice fires.
      state.idle = false;
      state.limited = true;
      state.blocker = null;
      state.runId = "run-26";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toBe("Usage limit reached");

      // A new blocker arrives on the same limited run -> must alert with the question text.
      state.blocker = 'Say "publish X" to post the draft.';
      state.revision = "2026-09-13T09:01:30.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(2);
      expect(state.notification.mock.calls[1]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts on a new run failure even while an earlier blocker is carried (2143)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-13T09:05:00.000Z"));
    try {
      state.mode = "notifications-and-sound";
      state.inApp = true;
      state.inputAlerts = true;
      state.focused = false;
      state.visible = "hidden";
      state.level = "coordinator";

      await render();
      // Initial blocker is raised and announced once.
      state.idle = true;
      state.turnError = false;
      state.blocker = 'Say "publish X" to post the draft.';
      state.runId = "run-27";
      state.revision = "2026-09-13T09:01:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(1);
      expect(state.notification.mock.calls[0]?.[1]?.body).toContain(
        'Say "publish X" to post the draft.',
      );

      // A later FYI side turn fails while the same blocker stays carried -> must still alert on the failure.
      state.idle = false;
      state.runId = "run-28";
      state.turnError = true;
      state.revision = "2026-09-13T09:02:00.000Z";
      await render();
      expect(state.notification).toHaveBeenCalledTimes(2);
      expect(state.notification.mock.calls[1]?.[1]?.body).toBe("Stopped with an error");
    } finally {
      vi.useRealTimers();
    }
  });
});

// 1936: a toast says where it comes from and stays off the subagent on screen.
describe("toasts for a subagent and other threads (1936)", () => {
  const description = () => {
    const shown = state.add.mock.calls.at(-1)?.[0] as { description: unknown } | undefined;
    return JSON.stringify(shown?.description);
  };

  const host = (overrides: Record<string, unknown> = {}) => ({
    ...mockThreadShell(),
    id: "parent",
    title: "Ship the release",
    lineage: { rootThreadId: "parent", parentThreadId: null, relationshipToParent: null },
    pendingRuntimeRequest: null,
    status: "running",
    ...overrides,
  });

  beforeEach(() => {
    state.inApp = false;
    state.inputAlerts = true;
    state.subagent = true;
    state.creationSource = "mcp";
  });

  it("raises no toast for a subagent whose peek is open", async () => {
    state.extraThreads = [host()];
    state.active = { environmentId: "env-1", threadId: "parent" };
    await act(() =>
      setOpenSubagentPeek({
        environmentId: "env-1",
        hostThreadId: "parent",
        subagentThreadId: "thread-1",
      }),
    );
    await render();
    state.approval = true;
    await render();
    expect(state.add).not.toHaveBeenCalled();
  });

  it("names a subagent's host while the host is on screen", async () => {
    state.extraThreads = [host()];
    state.active = { environmentId: "env-1", threadId: "parent" };
    await render();
    state.approval = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(description()).toContain("Subagent of Ship the release: Fix the login form");
  });

  it("withdraws the subagent's toast when its peek opens", async () => {
    state.extraThreads = [host()];
    state.active = { environmentId: "env-1", threadId: "parent" };
    await render();
    state.approval = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.close).not.toHaveBeenCalled();
    await act(() =>
      setOpenSubagentPeek({
        environmentId: "env-1",
        hostThreadId: "parent",
        subagentThreadId: "thread-1",
      }),
    );
    await render();
    expect(state.close).toHaveBeenCalledWith("toast-1");
  });

  it("marks a toast from a thread that is not on screen", async () => {
    state.subagent = false;
    state.creationSource = "web";
    await render();
    state.input = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(description()).toContain("Another thread: Persi · Fix the login form");
  });

  it("keeps the parent's toast when its subagent asks for access", async () => {
    let next = 0;
    state.add.mockImplementation(() => `toast-${++next}`);
    state.extraThreads = [
      host({
        pendingRuntimeRequest: {
          id: "request-parent",
          kind: "user_input",
          createdAt: DateTime.makeUnsafe(state.requestTime),
        },
      }),
    ];
    await render();
    state.approval = true;
    await render();
    expect(state.add).toHaveBeenCalledTimes(2);
    expect(state.close).not.toHaveBeenCalled();
  });
});
