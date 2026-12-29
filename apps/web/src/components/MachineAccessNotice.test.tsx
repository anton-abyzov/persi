import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  manage: true,
  snapshot: null as unknown,
  hidden: [] as readonly string[],
  allow: vi.fn(),
  unavailable: null as string | null,
  input: null as { onGranted: (grant: unknown) => void } | null,
  ask: vi.fn(async () => undefined),
  decline: vi.fn(async () => undefined),
  extend: vi.fn(),
  refreshGrants: vi.fn(),
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-here",
  useEnvironments: () => ({ environments: [{ environmentId: "env-here", label: "Studio Mac" }] }),
}));
vi.mock("../state/session", () => ({ useEnvironmentScope: () => state.manage }));
vi.mock("../studio/machineNickname", () => ({
  useMachineNicknames: () => (_id: string, label: string) => label,
}));
vi.mock("../studio/fleet", () => ({
  usePrimaryFleetSnapshot: () => state.snapshot,
  useMachineWorkGrants: () => ({ snapshot: { grants: [] }, failed: false }),
  askMachineToAllow: state.ask,
  declineMachineAsk: state.decline,
  allowStudioFleetWorkers: state.extend,
  refreshMachineWorkGrants: state.refreshGrants,
}));
vi.mock("../hooks/useLocalStorage", () => ({
  useLocalStorage: () => [
    state.hidden,
    (next: (keys: readonly string[]) => readonly string[]) => {
      state.hidden = next(state.hidden);
    },
  ],
}));
vi.mock("./settings/IncomingWorkerSetup", () => ({
  useIncomingWorkerAllow: (input: never) => {
    state.input = input;
    return { pending: false, error: null, unavailable: state.unavailable, allow: state.allow };
  },
}));
vi.mock("./ui/toast", () => ({ toastManager: { add: vi.fn() } }));

import { MachineAccessNotice } from "./MachineAccessNotice";
import { getLocalePreference, loadLocaleCatalogs, setLocalePreference } from "../i18n";
import { machineAccessNews } from "./machineAccessNotice.logic";

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const laptop = (workers: object, pairingConfigured = true) => ({
  id: "laptop",
  label: "Work laptop",
  environmentId: "env-laptop",
  status: "reachable",
  pairingConfigured,
  workers: { access: "auto", renewable: false, problem: null, ...workers },
});
const fleet = (machines: unknown[], asks: object = {}) => ({
  machines,
  workerAsks: { canAsk: ["env-laptop"], sent: [], received: [], ...asks },
});
const received = { environmentId: "env-laptop", id: "ask-1", receivedAt: inDays(0) };
const active = laptop({ status: "allowed", expiresAt: inDays(20) });

let renderer: ReactTestRenderer;
const open = vi.fn();
const render = () =>
  act(async () => {
    renderer = create(<MachineAccessNotice onOpenMachines={open} />);
  });
const text = () => JSON.stringify(renderer.toJSON());
const press = (mark: string) =>
  act(async () => {
    renderer.root
      .findAll((node) => node.type === "button" && mark in node.props)[0]!
      .props.onClick({});
  });
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { manage: true, hidden: [], unavailable: null });
});
afterEach(() => act(async () => renderer?.unmount()));

describe("a request from another machine", () => {
  beforeEach(() => {
    state.snapshot = fleet([active], { received: [received] });
  });
  it("names the machine, runs the usual Allow, and goes once it is allowed", async () => {
    await render();
    expect(text()).toContain("Work laptop asks to start work on Studio Mac");
    await press("data-access-allow");
    expect(state.allow).toHaveBeenCalledOnce();
    expect(state.decline).not.toHaveBeenCalled();
    await act(async () =>
      state.input!.onGranted({ access: "auto", expiresAt: null, renewable: true }),
    );
    // An open Settings > Machines reads the new access too.
    expect(state.refreshGrants).toHaveBeenCalledExactlyOnceWith("env-here");
    expect(renderer.toJSON()).toBeNull();
  });
  it("sends Not now for the ask on screen", async () => {
    await render();
    await press("data-access-later");
    expect(state.decline).toHaveBeenCalledExactlyOnceWith("env-here", "env-laptop", "ask-1");
    expect(renderer.toJSON()).toBeNull();
  });
  it("stays when Not now could not be saved", async () => {
    state.decline.mockRejectedValueOnce(new Error("Try again."));
    await render();
    await press("data-access-later");
    expect(text()).toContain("Try again.");
  });
  it("says a refused answer or ask in the chosen language", async () => {
    const before = getLocalePreference();
    await loadLocaleCatalogs("de");
    setLocalePreference("de");
    try {
      state.decline.mockRejectedValueOnce(new Error("Could not save this answer. Try again."));
      await render();
      await press("data-access-later");
      expect(text()).toContain("Diese Antwort konnte nicht gespeichert werden.");
      await act(async () => renderer.unmount());
      state.snapshot = fleet([laptop({ status: "expired", expiresAt: inDays(-1) })]);
      state.ask.mockRejectedValueOnce(
        new Error("Could not ask that machine. Refresh, then retry."),
      );
      await render();
      await press("data-access-ask");
      expect(text()).toContain("Jener Rechner konnte nicht gefragt werden.");
    } finally {
      setLocalePreference(before);
    }
  });
  it("says why Allow cannot run here instead of offering it", async () => {
    state.unavailable = "Open the installed desktop app to set this up.";
    await render();
    expect(text()).toContain("Open the installed desktop app");
    expect(text()).not.toContain("data-access-allow");
  });
  it("shows nothing to a window that may not change access", async () => {
    state.manage = false;
    await render();
    expect(renderer.toJSON()).toBeNull();
  });
});

describe("this machine's own access", () => {
  const news = (machine: object, asks: object = {}) =>
    machineAccessNews(fleet([machine], asks) as never, new Set(), Date.now());
  it("is news in its last week, or just ended, when it does not renew", () => {
    expect(news(active)).toBeNull();
    expect(news(laptop({ status: "expiring", expiresAt: inDays(3) }))).toMatchObject({
      kind: "ending",
      canExtend: true,
    });
    expect(news(laptop({ status: "expiring", expiresAt: inDays(3) }, false))).toMatchObject({
      canExtend: false,
      canAsk: true,
    });
    expect(news(laptop({ status: "expiring", expiresAt: inDays(3), renewable: true }))).toBeNull();
    expect(news(laptop({ status: "expired", expiresAt: inDays(-1) }))).toMatchObject({
      kind: "ended",
      canExtend: false,
    });
    expect(news(laptop({ status: "expired", expiresAt: inDays(-8) }))).toBeNull();
    // Already asked: the card follows it.
    expect(
      news(laptop({ status: "expired", expiresAt: inDays(-1) }), {
        sent: [{ environmentId: "env-laptop" }],
      }),
    ).toBeNull();
  });
  it("offers a request instead of extending at a guessed access level", async () => {
    state.snapshot = fleet([laptop({ status: "expiring", expiresAt: inDays(3), access: null })]);
    await render();
    expect(text()).not.toContain("data-access-extend");
    expect(text()).toContain("data-access-ask");
    expect(state.extend).not.toHaveBeenCalled();
  });

  it("asks in one press, and remembers Not now for this end only", async () => {
    state.snapshot = fleet([laptop({ status: "expired", expiresAt: inDays(-1) })]);
    await render();
    await press("data-access-ask");
    expect(state.ask).toHaveBeenCalledExactlyOnceWith("env-here", "env-laptop");
    await act(async () => renderer.unmount());
    await render();
    await press("data-access-later");
    expect(state.hidden).toHaveLength(1);
    expect(
      machineAccessNews(state.snapshot as never, new Set(state.hidden), Date.now()),
    ).toBeNull();
    const next = fleet([laptop({ status: "expired", expiresAt: inDays(0) })]);
    expect(machineAccessNews(next as never, new Set(state.hidden), Date.now())).not.toBeNull();
  });
});
