import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@specweave-studio/contracts";
import type {
  StudioFleetMachine,
  StudioFleetSnapshot,
} from "@specweave-studio/contracts/studioFleet";
import { visitElements } from "../../test/reactElementTree";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";
const runtime = vi.hoisted(() => ({
  snapshot: null as StudioFleetSnapshot | null,
  pair: vi.fn(),
  connect: vi.fn(),
  autoConnect: true,
  updateSettings: vi.fn(),
  allowWorkers: vi.fn(),
  stopWorkers: vi.fn(),
  addMachine: vi.fn(),
  removeMachine: vi.fn(),
  confirm: vi.fn(),
  environments: [] as Array<{ readonly entry: unknown }>,
  removeSupported: true,
  closeTerminal: vi.fn(),
  nicknames: {} as Record<string, string>,
  cloud: true,
  canAddDeviceWithCode: true,
  deviceCodeAskedFor: [] as Array<string | null>,
}));
vi.mock("../../cloud/publicConfig", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cloud/publicConfig")>()),
  hasCloudPublicConfig: () => runtime.cloud,
}));
vi.mock("../../studio/machineIdentity", () => {
  const identity = (environmentId: string, name?: string | null) => ({
    environmentId,
    name: name ?? environmentId,
    color: "teal",
    icon: "laptop",
    short: "AB",
    derivedShort: "AB",
  });
  return {
    machineColorProps: (value: { color: string } | null | undefined) =>
      value ? { "data-machine-color": value.color } : {},
    useMachineIdentity: (id: string | null, name?: string | null) =>
      id ? identity(id, name) : null,
    useMachineIdentities: () => identity,
    useKnownMachineIdentities: () => [],
  };
});
vi.mock("./MachineColor", () => ({ MachineColorButton: () => null }));
vi.mock("../../studio/machineNickname", () => ({
  useMachineNicknames: () => (id: string, label?: string | null) =>
    runtime.nicknames[id] ?? label ?? "",
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useState: reactHookHarness.useState,
    useRef: reactHookHarness.useRef,
    // The page counts as mounted: its own line says why a change did not take.
    useEffect: () => undefined,
    useMemo: <T,>(factory: () => T) => factory(),
  };
});
vi.mock("react/compiler-runtime", async () => ({
  c: (await import("../../test/reactHookHarness")).reactHookHarness.useMemoCache,
}));
vi.mock("../../studio/fleet", () => ({
  addStudioFleetMachine: runtime.addMachine,
  removeStudioFleetMachine: runtime.removeMachine,
  pairStudioFleet: runtime.pair,
  allowStudioFleetWorkers: runtime.allowWorkers,
  stopStudioFleetWorkers: runtime.stopWorkers,
  useFleetRemoveSupported: () => runtime.removeSupported,
  useStudioFleet: () => ({
    snapshot: runtime.snapshot,
    loading: false,
    failed: false,
    refresh: vi.fn(),
  }),
  readStudioFleetSnapshot: () => runtime.snapshot,
}));
vi.mock("../../cloud/accountSwitcherSiblings", () => ({
  useSameComputerAccounts: () => new Map(),
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: runtime.confirm }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("./AddDeviceWithCodeRow", () => ({
  ADD_DEVICE_WITH_CODE_ROW_ID: "private-machines-device-code",
  AddDeviceWithCodeRow: function AddDeviceWithCodeRow() {
    return null;
  },
  useCanAddDeviceWithCode: (environmentId: string | null) => {
    runtime.deviceCodeAskedFor.push(environmentId);
    return runtime.canAddDeviceWithCode;
  },
}));
vi.mock("./MachineReadinessChecklist", () => ({ MachineReadinessChecklist: () => null }));
vi.mock("./ProvisionMachineSheet", () => ({ ProvisionMachineButton: () => null }));
vi.mock("./MachineTerminal", () => ({
  MachineTerminalButton: function MachineTerminalButton() {
    return null;
  },
  MachineTerminal: function MachineTerminal() {
    return null;
  },
  useCloseMachineTerminal: () => runtime.closeTerminal,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: runtime.environments }),
  useRelayEnvironmentDiscovery: () => ({
    environments: new Map(),
    refreshing: false,
    offline: false,
    error: { _tag: "None" },
  }),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: (select: (settings: { autoConnectPrivateMachines: boolean }) => unknown) =>
    select({ autoConnectPrivateMachines: runtime.autoConnect }),
  useUpdateClientSettings: () => runtime.updateSettings,
}));
vi.mock("../../lib/machineLastSeen", () => ({
  machineLastSeenAt: () => null,
  useMachineLastSeenVersion: () => 0,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => runtime.connect }));
vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../studio/machineHandoff", () => ({ machineHandoff: { sentSecrets: {} } }));
vi.mock("./settingsLayout", () => ({
  SettingsRow: () => null,
  SettingsSection: () => null,
  TeamRulesLabel: () => null,
}));
import { TerminalCodeField } from "./MachineCardDirections";
import { MachineTerminal, MachineTerminalButton } from "./MachineTerminal";
import { ConnectDeregisterHint } from "./ConnectDeregisterHint";
import { OtherAccountJoinFold } from "./OtherAccountJoinFold";
import {
  FleetWorkersRow,
  fleetConnectionReason,
  fleetMachineAddress,
  fleetMachineRouteView,
} from "./fleetMachineParts";
import {
  CONNECT_ONLY_NOT_LISTED,
  type FleetMachineCardExtras,
  StudioFleetConnections,
  StudioFleetRoster,
  StudioListenerRow,
} from "./StudioFleetConnections";
import { appKey, beginMachineAction, workKey } from "./machineAction";
const m4 = EnvironmentId.make("env-m4"),
  m1 = EnvironmentId.make("env-m1");
const snapshot: StudioFleetSnapshot = {
  configured: true,
  connectPermission: "access:write",
  observedAt: "2026-10-08T12:00:00Z",
  listener: "loopback",
  machines: [
    {
      id: "m4",
      environmentId: m4,
      label: "Mac M4",
      url: "https://fixture.tailnet.ts.net",
      status: "reachable",
      pairingConfigured: false,
    },
    {
      id: "m1",
      environmentId: m1,
      label: "Mac M1",
      url: "https://fixture.tailnet.ts.net:8443",
      status: "reachable",
      pairingConfigured: true,
    },
  ],
};
function render(overrides: Partial<Parameters<typeof StudioFleetRoster>[0]> = {}) {
  return StudioFleetRoster({
    snapshot,
    loading: false,
    failed: false,
    canPair: true,
    environmentId: m4,
    savedEnvironmentIds: [],
    pending: null,
    error: null,
    onRefresh: vi.fn(),
    onPair: vi.fn(),
    ...overrides,
  });
}
const connectButton = (tree: unknown) =>
  visitElements(tree, (element) => element.props.children === "Connect app");
const autoConnectSwitch = (tree: unknown) =>
  visitElements(
    tree,
    (element) => element.props["aria-label"] === "Connect private machines automatically",
  );
describe("why a saved machine can't be reached", () => {
  const raw = (url: string) =>
    `Failed to fetch environment endpoint ${url}/.well-known/studio/environment (HttpClientError: Transport error (GET ${url}/.well-known/studio/environment)).`;
  const m3 = {
    id: "m3",
    environmentId: EnvironmentId.make("env-m3"),
    label: "Mac M3",
    url: "https://m3.tailnet.ts.net",
    connectUrl: "https://prod-m3.example.com",
  };
  const machines = [...snapshot.machines, m3];
  it("names a relay port even when it is the address the fleet lists for the machine", () => {
    expect(
      fleetConnectionReason(raw("https://fixture.tailnet.ts.net:8443"), m1, snapshot.machines),
    ).toBe("No answer from port 8443 on Mac M4 (fixture.tailnet.ts.net:8443).");
  });
  it("names the machine's own Tailscale and Connect addresses", () => {
    expect(fleetConnectionReason(raw(m3.url), m3.environmentId, machines)).toBe(
      "No answer from its Tailscale address (m3.tailnet.ts.net).",
    );
    expect(fleetConnectionReason(raw(m3.connectUrl), m3.environmentId, machines)).toBe(
      "No answer from its Persi address (prod-m3.example.com).",
    );
  });
});
describe("private machine address", () => {
  it("names the relay for a machine reached through another machine's private name", () => {
    expect(fleetMachineAddress(snapshot.machines[1]!, snapshot.machines)).toBe(
      "Through Mac M4, port 8443",
    );
    expect(fleetMachineAddress(snapshot.machines[0]!, snapshot.machines)).toBe(
      "fixture.tailnet.ts.net",
    );
  });
  it("shows the Persi host when that is the address that answered", () => {
    const viaConnect = {
      id: "m2",
      label: "Mac M2",
      url: "https://m2.tailnet.ts.net",
      connectUrl: "https://prod-0123456789abcdef.spec-weave.com",
      transport: "connect" as const,
    };
    expect(fleetMachineAddress(viaConnect, [viaConnect])).toBe(
      "prod-0123456789abcdef.spec-weave.com",
    );
    expect(fleetMachineAddress({ ...viaConnect, transport: "tailnet" }, [viaConnect])).toBe(
      "m2.tailnet.ts.net",
    );
  });
});
describe("the route on a machine's card", () => {
  const host = snapshot.machines[0]!;
  const relayed = snapshot.machines[1]!;
  it("names a relay port, and copies the address behind it", () => {
    expect(fleetMachineRouteView({ ...relayed, transport: "tailnet" }, snapshot.machines)).toEqual({
      via: "tailnet",
      host: "fixture.tailnet.ts.net:8443",
      relay: { machine: "Mac M4", port: "8443" },
    });
  });
  it("gives the Persi host when that one answered", () => {
    const connectUrl = "https://work.example.com";
    expect(
      fleetMachineRouteView({ ...relayed, connectUrl, transport: "connect" }, snapshot.machines),
    ).toEqual({ via: "connect", host: "work.example.com", relay: null });
  });
  it("never says a machine was reached when it did not answer, or how when that is not known", () => {
    const via = (extra: Partial<StudioFleetMachine>) =>
      fleetMachineRouteView({ ...host, ...extra }, snapshot.machines).via;
    expect(via({ status: "unreachable" })).toBe("none");
    expect(via({ status: "identity-mismatch", transport: "tailnet" })).toBe("none");
    // A server from before the answer named its transport.
    expect(via({ status: "reachable" })).toBe("unknown");
  });
});
describe("private machine roster", () => {
  beforeEach(() => {
    hooks.reset();
    runtime.snapshot = snapshot;
    runtime.pair.mockReset();
    runtime.connect.mockReset();
    runtime.updateSettings.mockReset();
    runtime.addMachine.mockReset();
    runtime.removeMachine.mockReset();
    runtime.confirm.mockReset();
    runtime.environments = [];
    runtime.autoConnect = true;
    runtime.removeSupported = true;
  });
  it("shows Connect again after pairing and removal from the authoritative browser catalog without remounting", async () => {
    runtime.pair.mockResolvedValue({
      host: snapshot.machines[1]!.url,
      environmentId: m1,
      pairingCode: "synthetic-one-time",
    });
    runtime.connect.mockResolvedValue({ _tag: "Success", value: m1 });
    const connected = (savedEnvironmentIds: ReadonlyArray<typeof m1>) => {
      hooks.beginRender();
      return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds });
    };
    const initial = connected([]);
    initial.props.onPair(snapshot.machines[1]!);
    await vi.waitFor(() => expect(runtime.connect).toHaveBeenCalledOnce());
    expect(runtime.connect).toHaveBeenCalledWith({
      host: snapshot.machines[1]!.url,
      pairingCode: "synthetic-one-time",
      expectedEnvironmentId: m1,
    });
    expect(connectButton(StudioFleetRoster(connected([m1]).props))).toBeNull();
    const removed = connected([]);
    expect(connectButton(StudioFleetRoster(removed.props))?.props.disabled).toBe(false);
  });
  it("offers Remove machine on other machines only, with Manage access", () => {
    const onRemove = vi.fn();
    const removeButton = (tree: unknown) =>
      visitElements(tree, (element) => element.props.children === "Remove machine");
    const tree = render({ onRemove, canManageWorkers: true });
    (removeButton(tree)?.props.onClick as () => void)();
    // M4 is this machine: only M1 can be removed.
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(snapshot.machines[1]);
    expect(removeButton(render({ onRemove, canManageWorkers: false }))).toBeNull();
    expect(removeButton(render({ canManageWorkers: true }))).toBeNull();
  });
  it("hands a composed card Stop and Remove machine for its one menu", () => {
    const onRemove = vi.fn();
    const removeButton = (tree: unknown) =>
      visitElements(tree, (element) => element.props.children === "Remove machine");
    const cards: Array<{ id: string; controls: unknown; card?: FleetMachineCardExtras }> = [];
    render({
      onRemove,
      canManageWorkers: true,
      renderMachine: (id, controls, _workers, card) => {
        cards.push({ id, controls, ...(card ? { card } : {}) });
        return controls;
      },
    });
    const other = cards.find((entry) => entry.id === m1)!;
    // The standalone card, drawn when the page has no row, never repeats them.
    expect(removeButton(other.controls)).toBeNull();
    (removeButton(other.card?.menuItems?.("Studio Mac"))?.props.onClick as () => void)();
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(snapshot.machines[1]);
    // A machine that answers gets no warning line, and this machine no Remove at all.
    expect(other.card?.gone).toBeNull();
    const own = cards.find((entry) => entry.id === m4)!;
    expect(own.card?.menuItems).toBeNull();
    expect(own.card?.gone).toBeNull();
  });
  it("says a machine no longer answers and removes it from that line while it is unreachable", () => {
    const onRemove = vi.fn();
    const gone = {
      ...snapshot,
      machines: [
        snapshot.machines[0]!,
        { ...snapshot.machines[1]!, status: "unreachable" as const },
      ],
    };
    const line = (tree: unknown) =>
      visitElements(
        tree,
        (element) =>
          typeof element.props.children === "string" &&
          element.props.children.startsWith("No longer answers."),
      );
    const removeHere = (tree: unknown) =>
      visitElements(tree, (element) => element.props.children === "Remove");
    let card: FleetMachineCardExtras | undefined;
    render({
      snapshot: gone,
      onRemove,
      canManageWorkers: true,
      renderMachine: (id, controls, _workers, extras) => {
        if (id === m1) card = extras;
        return controls;
      },
    });
    expect(line(card?.gone)?.props.children).toBe(
      "No longer answers. If it was wiped or reinstalled, remove it here; a fresh install joins as a new machine.",
    );
    const button = removeHere(card?.gone);
    expect(button?.props.disabled).toBe(false);
    (button?.props.onClick as () => void)();
    expect(onRemove).toHaveBeenCalledExactlyOnceWith(gone.machines[1]);
    // The plain list on Connections says it too, under the machine.
    expect(line(render({ snapshot: gone, onRemove, canManageWorkers: true }))).not.toBeNull();
    // Without Manage access, or on a server that cannot remove, the line is not offered.
    expect(line(render({ snapshot: gone, onRemove, canManageWorkers: false }))).toBeNull();
    expect(line(render({ snapshot: gone, canManageWorkers: true }))).toBeNull();
    // A machine that answers is never called gone.
    expect(line(render({ onRemove, canManageWorkers: true }))).toBeNull();
  });
  it("does not report an unconfirmed removal while someone reads the dialog and cancels", async () => {
    vi.useFakeTimers();
    try {
      runtime.connect.mockResolvedValue({ _tag: "Success", value: { entries: [] } });
      let cancel!: (value: boolean) => void;
      runtime.confirm.mockImplementation(() => new Promise((resolve) => (cancel = resolve)));
      const panel = () => {
        hooks.beginRender();
        return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] }).props;
      };
      panel().onRemove(snapshot.machines[1]!);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(runtime.confirm).toHaveBeenCalledOnce();
      cancel(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel().pending).toBeNull();
      expect(panel().error).toBeNull();
      expect(runtime.removeMachine).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says before and after a removal that the machine stays on the Connect account", async () => {
    runtime.connect.mockResolvedValue({ _tag: "Success", value: { entries: [] } });
    runtime.confirm.mockResolvedValue(true);
    runtime.removeMachine.mockResolvedValue({
      id: "m1",
      label: "Mac M1",
      managementToken: "revoked",
      workerAccess: "revoked",
      managementSessionId: null,
    });
    const container = () => {
      hooks.beginRender();
      return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    };
    const hint = (tree: unknown) =>
      visitElements(tree, (element) => element.type === ConnectDeregisterHint);
    const before = container();
    expect(hint(StudioFleetRoster(before.props))).toBeNull();
    before.props.onRemove(snapshot.machines[1]!);
    await vi.waitFor(() => expect(runtime.removeMachine).toHaveBeenCalledExactlyOnceWith(m4, "m1"));
    expect(runtime.confirm.mock.calls[0]![0]).toContain(
      "If Mac M1 is on your Persi account, it stays registered there until you deregister it: account menu > Manage account > Machines > Deregister.",
    );
    await vi.waitFor(() => expect(container().props.removedLabel).toBe("Mac M1"));
    expect(hint(StudioFleetRoster(container().props))?.props.label).toBe("Mac M1");
    // The next change takes the notice down, so it never outlives its removal.
    runtime.stopWorkers.mockResolvedValue({ remoteSessionKept: false });
    container().props.onWorkers(snapshot.machines[0]!, "stop");
    await vi.waitFor(() => expect(container().props.removedLabel).toBeNull());
  });
  it("keeps the list working against a server from before 1.0.58 and says only removal needs an update", () => {
    const removeButton = (tree: unknown) =>
      visitElements(tree, (element) => element.props.children === "Remove machine");
    const note = (tree: unknown) =>
      visitElements(
        tree,
        (element) =>
          typeof element.props.children === "string" &&
          element.props.children.startsWith("Removing a machine from this list needs"),
      );
    const roster = () => {
      hooks.beginRender();
      return StudioFleetRoster(
        StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] }).props,
      );
    };
    const current = roster();
    expect(removeButton(current)).not.toBeNull();
    expect(note(current)).toBeNull();
    runtime.removeSupported = false;
    const older = roster();
    expect(removeButton(older)).toBeNull();
    expect(note(older)?.props.children).toBe(
      "Removing a machine from this list needs Persi 1.0.58 or later on this server. Connecting, workers and everything else here work as is.",
    );
    expect(connectButton(older)?.props.disabled).toBe(false);
    expect(
      note(
        render({
          canManageWorkers: false,
          removeUnavailable: "Removing a machine from this list needs x",
        }),
      ),
    ).toBeNull();
  });
  it("says why a Connect-only machine this account does not list yet cannot be connected, without pairing", () => {
    const viaConnect = {
      ...snapshot.machines[1]!,
      url: "https://m1.connect.example",
      transport: "connect" as const,
    };
    runtime.snapshot = { ...snapshot, machines: [snapshot.machines[0]!, viaConnect] };
    const connected = () => {
      hooks.beginRender();
      return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    };
    connected().props.onPair(viaConnect);
    expect(runtime.pair).not.toHaveBeenCalled();
    expect(connected().props.error).toBe(CONNECT_ONLY_NOT_LISTED);
  });
  it("shows an unpaired M1 in a fresh browser and calls pairing only on an explicit click", () => {
    const onPair = vi.fn();
    const tree = render({ onPair });
    expect(onPair).not.toHaveBeenCalled();
    const button = connectButton(tree);
    expect(button?.props.disabled).toBe(false);
    (button?.props.onClick as () => void)();
    expect(onPair).toHaveBeenCalledExactlyOnceWith(snapshot.machines[1]);
  });
  it("does not offer pairing for saved/current machines, missing permission, offline, or identity mismatch", () => {
    expect(connectButton(render({ savedEnvironmentIds: [m1] }))).toBeNull();
    expect(connectButton(render({ canPair: false }))).toBeNull();
    for (const status of ["unreachable", "identity-mismatch"] as const) {
      const tree = render({
        snapshot: { ...snapshot, machines: [{ ...snapshot.machines[1]!, status }] },
      });
      expect(connectButton(tree)?.props.disabled).toBe(true);
    }
    expect(connectButton(render({ pending: "m1" }))).toBeNull();
  });
  it("offers Approve again for a saved machine whose server turned down this browser", () => {
    const onPair = vi.fn();
    const tree = render({
      onPair,
      rejectedEnvironmentIds: [m1],
      machineStatuses: {
        [m1]: {
          text: "Connection failed",
          connected: false,
          lastSeen: null,
          reason: "Approve this device again in Persi.",
          retryable: false,
          tone: "error",
        },
      },
    });
    const button = visitElements(tree, (element) => element.props.children === "Approve again");
    expect(button?.props.disabled).toBe(false);
    (button?.props.onClick as () => void)();
    expect(onPair).toHaveBeenCalledExactlyOnceWith(snapshot.machines[1]);
    // Its row says what failed rather than "Reachable".
    expect(
      visitElements(tree, (element) => element.props.children === "Connection failed"),
    ).not.toBeNull();
  });
  it("offers a terminal on each connected machine and opens it in that row", () => {
    const connectedM1 = {
      [m1]: { text: "Connected", connected: true, lastSeen: null, reason: null },
    } as unknown as NonNullable<Parameters<typeof StudioFleetRoster>[0]["machineStatuses"]>;
    const terminalButtons = (tree: unknown) => {
      const found: Array<{ props: Record<string, unknown> }> = [];
      visitElements(tree, (element) => {
        if (element.type === MachineTerminalButton) found.push(element);
        return false;
      });
      return found;
    };
    hooks.reset();
    hooks.beginRender();
    const tree = render({ savedEnvironmentIds: [m1], machineStatuses: connectedM1 });
    // This machine and the connected M1; an unsaved or offline machine gets none.
    expect(terminalButtons(tree).map((button) => button.props.environmentId)).toEqual([m4, m1]);
    expect(terminalButtons(tree)[1]?.props.environmentLabel).toBe("Mac M1");
    expect(visitElements(tree, (element) => element.type === MachineTerminal)).toBeNull();
    hooks.beginRender();
    expect(
      terminalButtons(render({ environmentId: EnvironmentId.make("env-other") })),
    ).toHaveLength(0);

    hooks.reset();
    hooks.beginRender();
    const first = render({ savedEnvironmentIds: [m1], machineStatuses: connectedM1 });
    (terminalButtons(first)[1]?.props.onOpenChange as (open: boolean) => void)(true);
    hooks.beginRender();
    const opened = render({ savedEnvironmentIds: [m1], machineStatuses: connectedM1 });
    expect(
      visitElements(opened, (element) => element.type === MachineTerminal)?.props.environmentId,
    ).toBe(m1);
    expect(terminalButtons(opened)[1]?.props.open).toBe(true);
    expect(runtime.closeTerminal).not.toHaveBeenCalled();
    // Close ends that machine's shell; only an explicit close does.
    (
      visitElements(opened, (element) => element.type === MachineTerminal)?.props
        .onClose as () => void
    )();
    expect(runtime.closeTerminal).toHaveBeenCalledWith(m1);
  });
  it("offers automatic connection on by default and saves the switch as a device setting", () => {
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    expect(wrapper.props.autoConnect).toBe(true);
    const toggle = autoConnectSwitch(StudioFleetRoster(wrapper.props));
    expect(toggle?.props.checked).toBe(true);
    (toggle?.props.onCheckedChange as (checked: boolean) => void)(false);
    expect(runtime.updateSettings).toHaveBeenCalledExactlyOnceWith({
      autoConnectPrivateMachines: false,
    });
    runtime.autoConnect = false;
    hooks.beginRender();
    const off = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    expect(autoConnectSwitch(StudioFleetRoster(off.props))?.props.checked).toBe(false);
  });
  it("lists a skipped fleet-file line beside the machines that still loaded", () => {
    const reason = "url must be a private https://<name>.ts.net address.";
    const message = (tree: unknown) =>
      visitElements(
        tree,
        (element) =>
          element.props.role === "alert" &&
          Array.isArray(element.props.children) &&
          element.props.children.includes(`Invalid entry in fleet config: ${reason}`),
      );
    const tree = render({
      snapshot: {
        ...snapshot,
        invalidEntries: [{ kind: "config", index: 2, label: "Linux VPS", reason }],
      },
    });
    expect(message(tree)).not.toBeNull();
    expect(visitElements(tree, (element) => element.props.children === "Linux VPS")).not.toBeNull();
    expect(connectButton(tree)).not.toBeNull();
    // Shown even when no machine line parsed.
    expect(
      message(
        render({
          snapshot: {
            ...snapshot,
            machines: [],
            invalidEntries: [{ kind: "config", index: 0, reason }],
          },
        }),
      ),
    ).not.toBeNull();
    expect(
      message(
        render({
          failed: true,
          snapshot: { ...snapshot, invalidEntries: [{ kind: "config", index: 0, reason }] },
        }),
      ),
    ).toBeNull();
  });

  it("does not misrepresent loopback as having no remote access or expose a disabled network toggle", () => {
    const row = StudioListenerRow({ policy: "loopback-browser", desktop: false });
    expect(row.props.description).toContain(
      "Private HTTPS and SSH tunnels can still provide remote access",
    );
    expect(row.props.control).toBeUndefined();
  });
});

describe("adding a machine", () => {
  beforeEach(() => {
    hooks.reset();
    runtime.snapshot = snapshot;
    runtime.addMachine.mockReset();
    runtime.removeMachine.mockReset();
    runtime.confirm.mockReset();
    runtime.environments = [];
  });
  const addForm = (tree: unknown) =>
    visitElements(tree, (element) => element.type === "form") as {
      props: { onSubmit: (event: { preventDefault: () => void }) => void };
    } | null;
  it("keeps the pasted line private and unused if management access is declined", async () => {
    runtime.confirm.mockResolvedValue(false);
    const panel = () => {
      hooks.beginRender();
      return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] }).props;
    };
    panel().onInvitationChange("swc-machine-synthetic");
    panel().onAddMachine();
    await vi.waitFor(() => expect(panel().pending).toBeNull());
    expect(runtime.addMachine).not.toHaveBeenCalled();
    expect(runtime.confirm.mock.calls[0]?.[0]).toContain("management key");
    expect(runtime.confirm.mock.calls[0]?.[0]).not.toContain("swc-machine-synthetic");
  });
  it("sends the pasted line, then forgets it and says what happens next", async () => {
    runtime.confirm.mockResolvedValue(true);
    runtime.addMachine.mockResolvedValue({
      id: "m1",
      label: "Mac M1",
      url: "https://m1.tailnet.ts.net",
      environmentId: m1,
      change: "updated",
      previousUrl: "https://fixture.tailnet.ts.net:8443",
    });
    hooks.beginRender();
    const first = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    first.props.onInvitationChange("  swc-machine-synthetic  ");
    hooks.beginRender();
    const typed = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    expect(typed.props.invitation).toBe("  swc-machine-synthetic  ");
    addForm(StudioFleetRoster(typed.props))!.props.onSubmit({ preventDefault: vi.fn() });
    await vi.waitFor(() =>
      expect(runtime.addMachine).toHaveBeenCalledExactlyOnceWith(m4, "swc-machine-synthetic"),
    );
    await vi.waitFor(() => {
      hooks.beginRender();
      const after = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
      expect(after.props.invitation).toBe("");
      expect(after.props.added).toContain("new address");
      expect(after.props.added).not.toContain("Agent access is unchanged");
    });
  });
  it.each([
    { url: "https://prod-0123456789abcdef.spec-weave.com" },
    {
      url: "https://fixture.tailnet.ts.net",
      connectUrl: "https://prod-0123456789abcdef.spec-weave.com",
    },
  ])("shows a saved Connect route without a second pairing action for $url", (addresses) => {
    runtime.snapshot = {
      ...snapshot,
      machines: [snapshot.machines[0]!, { ...snapshot.machines[1]!, ...addresses }],
    };
    runtime.environments = [
      {
        entry: {
          target: { _tag: "RelayConnectionTarget", environmentId: m1, label: "M1" },
          profile: { _tag: "None" },
        },
      },
    ];
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [m1] });
    expect(wrapper.props.savedEnvironmentIds).toEqual([m1]);
    expect(connectButton(StudioFleetRoster(wrapper.props))).toBeNull();
  });

  it("offers Connect machine again for a machine saved here only at an address it left", () => {
    runtime.snapshot = {
      ...snapshot,
      machines: [
        snapshot.machines[0]!,
        { ...snapshot.machines[1]!, url: "https://m1.tailnet.ts.net" },
      ],
    };
    runtime.environments = [
      {
        entry: {
          target: {
            _tag: "BearerConnectionTarget",
            environmentId: m1,
            connectionId: "c1",
            label: "M1",
          },
          profile: {
            _tag: "Some",
            value: {
              _tag: "BearerConnectionProfile",
              httpBaseUrl: "https://fixture.tailnet.ts.net:8443/",
            },
          },
        },
      },
    ];
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [m1] });
    expect(wrapper.props.savedEnvironmentIds).toEqual([]);
    expect(connectButton(StudioFleetRoster(wrapper.props))?.props.disabled).toBe(false);
  });
});

describe("workers on private machines", () => {
  const notAllowed = {
    status: "not_allowed" as const,
    access: null,
    expiresAt: null,
    renewable: true,
    problem: null,
  };
  const withWorkers: StudioFleetSnapshot = {
    ...snapshot,
    machines: snapshot.machines.map((machine) => ({ ...machine, workers: notAllowed })),
  };
  const workersRows = (tree: unknown) => {
    const rows: Array<Record<string, unknown>> = [];
    visitElements(tree, (element) => {
      if (element.type === FleetWorkersRow) rows.push(element.props);
      return false;
    });
    return rows;
  };
  const button = (tree: unknown, label: string) =>
    visitElements(tree, (element) => element.props.children === label);
  beforeEach(() => {
    hooks.reset();
    runtime.snapshot = withWorkers;
    runtime.allowWorkers.mockReset();
    runtime.stopWorkers.mockReset();
  });

  it("shows work and app actions already pending on other controls for the same machine", () => {
    const roster = () =>
      render({
        snapshot: withWorkers,
        onWorkers: vi.fn(),
        onWorkerDraftChange: vi.fn(),
        canManageWorkers: true,
      });
    const opening = beginMachineAction(appKey(m1), "open")!;
    const work = beginMachineAction(workKey(m4, m1), "allow")!;
    try {
      expect(button(roster(), "Connecting…")?.props.disabled).toBe(true);
      expect(workersRows(roster())[0]).toMatchObject({ disabled: true, saving: true });
      work.finish();
      expect(workersRows(roster())[0]?.disabled).toBe(false);
      expect(button(roster(), "Connecting…")?.props.disabled).toBe(true);
    } finally {
      opening.finish();
      work.finish();
    }
  });

  it("offers workers only for other machines, through this server", () => {
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    const rows = workersRows(StudioFleetRoster(wrapper.props));
    expect(rows.map((row) => (row.machine as { id: string }).id)).toEqual(["m1"]);
    expect(rows[0]?.canManage).toBe(true);
  });

  it("allows workers with the chosen access ceiling, sending a pasted code once", async () => {
    runtime.allowWorkers.mockResolvedValue({ id: "m1", workers: notAllowed });
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    wrapper.props.onWorkerDraftChange("m1", { access: "auto-accept-edits", pairingCode: " code " });
    hooks.beginRender();
    const next = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    next.props.onWorkers(withWorkers.machines[1], "allow");
    await vi.waitFor(() => expect(runtime.allowWorkers).toHaveBeenCalledOnce());
    expect(runtime.allowWorkers).toHaveBeenCalledWith(m4, {
      id: "m1",
      access: "auto-accept-edits",
      pairingCode: "code",
    });
    await vi.waitFor(() => {
      hooks.beginRender();
      const after = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
      expect(after.props.workerDrafts.m1).toEqual({ access: "auto-accept-edits", pairingCode: "" });
    });
  });

  it("starts the access choice at Full access on the owner's own machines", () => {
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    expect(wrapper.props.defaultWorkerDraft).toEqual({ access: "full-access", pairingCode: "" });
    // The roster's own fallback agrees, with no stale "auto".
    const rows = workersRows(
      render({
        snapshot: withWorkers,
        onWorkers: vi.fn(),
        onWorkerDraftChange: vi.fn(),
        canManageWorkers: true,
      }),
    );
    expect((rows[0]?.draft as { access: string }).access).toBe("full-access");
  });

  it("changes an allowed grant's access by allowing again with the new ceiling", async () => {
    const allowed = {
      ...notAllowed,
      status: "allowed" as const,
      access: "approval-required" as const,
    };
    const machine = { ...withWorkers.machines[1]!, workers: allowed };
    runtime.snapshot = { ...withWorkers, machines: [withWorkers.machines[0]!, machine] };
    runtime.allowWorkers.mockResolvedValue({
      id: "m1",
      workers: { ...allowed, access: "full-access" },
    });
    hooks.beginRender();
    const wrapper = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    // The row starts from the access in force, so nothing is offered until it changes.
    const [row] = workersRows(StudioFleetRoster(wrapper.props));
    expect(row?.draft).toEqual({ access: "approval-required", pairingCode: "" });
    expect(button(FleetWorkersRow(row as never), "Change access")).toBeNull();
    wrapper.props.onWorkerDraftChange("m1", { access: "full-access", pairingCode: "" });
    hooks.beginRender();
    const next = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    const [changedRow] = workersRows(StudioFleetRoster(next.props));
    const change = button(FleetWorkersRow(changedRow as never), "Change access")!;
    expect(change.props.disabled).toBe(false);
    (change.props.onClick as () => void)();
    await vi.waitFor(() => expect(runtime.allowWorkers).toHaveBeenCalledOnce());
    expect(runtime.allowWorkers).toHaveBeenCalledWith(m4, { id: "m1", access: "full-access" });
  });

  it("says when workers there run below Full access, and offers the terminal code only without a key there", () => {
    const props = {
      machine: {
        ...withWorkers.machines[1]!,
        // No key on that machine, so this server cannot make the code itself.
        pairingConfigured: false,
        workers: {
          ...notAllowed,
          status: "allowed" as const,
          access: "approval-required" as const,
          renewable: false,
        },
      },
      disabled: false,
      canManage: true,
      draft: { access: "approval-required" as const, pairingCode: "" },
      onDraftChange: vi.fn(),
      onAction: vi.fn(),
    };
    const hint = (tree: unknown) =>
      visitElements(
        tree,
        (element) =>
          typeof element.props.children === "string" &&
          element.props.children.startsWith("Workers there run at most at"),
      );
    expect(hint(FleetWorkersRow(props))?.props.children).toContain("Supervised");
    const code = (tree: unknown) =>
      visitElements(tree, (element) => element.type === TerminalCodeField);
    expect(code(FleetWorkersRow(props))).toBeNull();
    const raised = FleetWorkersRow({ ...props, draft: { access: "full-access", pairingCode: "" } });
    expect(code(raised)).not.toBeNull();
    expect(button(raised, "Change access")?.props.disabled).toBe(false);
    // With a key there the change needs nothing pasted.
    const keyed = FleetWorkersRow({
      ...props,
      machine: { ...props.machine, pairingConfigured: true },
      draft: { access: "full-access", pairingCode: "" },
    });
    expect(code(keyed)).toBeNull();
    expect(button(keyed, "Change access")?.props.disabled).toBe(false);
    const full = FleetWorkersRow({
      ...props,
      machine: { ...props.machine, workers: { ...props.machine.workers, access: "full-access" } },
      draft: { access: "full-access", pairingCode: "" },
    });
    expect(hint(full)).toBeNull();
  });

  it("says when Stop could not end the session on the other machine", async () => {
    runtime.stopWorkers.mockResolvedValue({
      id: "m1",
      workers: notAllowed,
      remoteSessionKept: true,
    });
    hooks.beginRender();
    StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] }).props.onWorkers(
      withWorkers.machines[1],
      "stop",
    );
    await vi.waitFor(() => {
      hooks.beginRender();
      const after = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
      expect(after.props.notice).toContain("until it expires");
      expect(after.props.error).toBeNull();
    });
  });

  it("allows without a code on a machine added by a join line", () => {
    // The join line left a key there, but the grant does not renew by itself.
    const props = {
      machine: { ...withWorkers.machines[1]!, workers: { ...notAllowed, renewable: false } },
      disabled: false,
      canManage: true,
      draft: { access: "full-access" as const, pairingCode: "" },
      onDraftChange: vi.fn(),
      onAction: vi.fn(),
    };
    expect(props.machine.pairingConfigured).toBe(true);
    const row = FleetWorkersRow(props);
    expect(
      visitElements(
        row,
        (element) => element.props["aria-label"] === "Connection code made on Mac M1",
      ),
    ).toBeNull();
    const allow = button(row, "Allow workers")!;
    expect(allow.props.disabled).toBe(false);
    (allow.props.onClick as () => void)();
    expect(props.onAction).toHaveBeenCalledExactlyOnceWith("allow");
    // Once that machine refused the code this server made, a code can be pasted.
    const refused = FleetWorkersRow({
      ...props,
      machine: {
        ...props.machine,
        workers: { ...props.machine.workers, problem: "pairing_unavailable" as const },
      },
    });
    const field = visitElements(refused, (element) => element.type === TerminalCodeField);
    expect(field?.props.there).toBe("Mac M1");
    expect(button(refused, "Allow workers")?.props.disabled).toBe(false);
  });

  it("never holds Allow back for a code when this server cannot pair there", () => {
    const props = {
      machine: {
        ...withWorkers.machines[1]!,
        pairingConfigured: false,
        workers: { ...notAllowed, renewable: false },
      },
      disabled: false,
      canManage: true,
      draft: { access: "auto" as const, pairingCode: "" },
      onDraftChange: vi.fn(),
      onAction: vi.fn(),
    };
    const allow = button(FleetWorkersRow(props), "Allow workers")!;
    expect(allow.props.disabled).toBe(false);
    (allow.props.onClick as () => void)();
    expect(props.onAction).toHaveBeenCalledExactlyOnceWith("allow");
  });

  it("offers Stop in the row menu for allowed workers and nothing without a status", () => {
    const onWorkers = vi.fn();
    const allowedSnapshot = {
      ...withWorkers,
      machines: [
        withWorkers.machines[0]!,
        {
          ...withWorkers.machines[1]!,
          workers: { ...notAllowed, status: "allowed" as const, access: "auto" as const },
        },
      ],
    };
    const stop = (tree: unknown) =>
      visitElements(tree, (element) => element.props.children === "Stop workers");
    const tree = render({
      snapshot: allowedSnapshot,
      onWorkers,
      onWorkerDraftChange: vi.fn(),
      canManageWorkers: true,
    });
    (stop(tree)!.props.onClick as () => void)();
    expect(onWorkers).toHaveBeenCalledExactlyOnceWith(allowedSnapshot.machines[1], "stop");
    expect(stop(render({ onWorkers, onWorkerDraftChange: vi.fn() }))).toBeNull();
    expect(
      FleetWorkersRow({
        machine: snapshot.machines[1]!,
        disabled: false,
        canManage: true,
        draft: { access: "auto", pairingCode: "" },
        onDraftChange: vi.fn(),
        onAction: onWorkers,
      }),
    ).toBeNull();
  });
});
describe("the parts a composed card gets", () => {
  const connected = {
    text: "Connected",
    connected: true,
    lastSeen: null,
    reason: null,
    retryable: false,
    tone: "error" as const,
  };
  const partsOf = (overrides: Partial<Parameters<typeof StudioFleetRoster>[0]>) => {
    let card: FleetMachineCardExtras | undefined;
    hooks.beginRender();
    render({
      canCheckReadiness: true,
      renderMachine: (id, _controls, _workers, extras) => {
        if (id === m1) card = extras;
        return null;
      },
      ...overrides,
    });
    return card!;
  };
  beforeEach(() => hooks.reset());

  it("keeps the terminal open in the roster while the fold around it is not drawn", () => {
    const online = { savedEnvironmentIds: [m1], machineStatuses: { [m1]: connected } };
    const terminal = (type: unknown) =>
      visitElements(partsOf(online).tools, (element) => element.type === type);
    expect(terminal(MachineTerminal)).toBeNull();
    (terminal(MachineTerminalButton)!.props.onOpenChange as (open: boolean) => void)(true);
    expect(terminal(MachineTerminal)).not.toBeNull();
    // Drawing no fold is not closing: nothing ended the shell.
    expect(terminal(MachineTerminal)).not.toBeNull();
    expect(runtime.closeTerminal).not.toHaveBeenCalled();
    expect(partsOf(online).connect).toBeNull();
  });

  it("offers Approve again for a refused sign-in, with the reason and no tools", () => {
    const refused = { ...connected, connected: false, reason: "Refused.", lastSeen: "last seen" };
    const card = partsOf({
      rejectedEnvironmentIds: [m1],
      machineStatuses: { [m1]: refused },
    });
    expect(card.connect).toMatchObject({ action: "approve-again", enabled: true });
    expect(card.tools).toBeNull();
    expect(card.notices).not.toBeNull();
    expect(card.lastSeen).toBe("last seen");
  });

  it("says another machine answers at its address, and has no notice for one that is fine", () => {
    const machines = [
      snapshot.machines[0]!,
      { ...snapshot.machines[1]!, status: "identity-mismatch" as const },
    ];
    expect(partsOf({ snapshot: { ...snapshot, machines } }).addressAttention).toBe(true);
    const fine = partsOf({});
    expect(fine.addressAttention).toBe(false);
    expect(fine.notices).toBeNull();
  });

  it("names whose workers stop, keeps the note and offers both without a lock", () => {
    const workers = {
      status: "allowed" as const,
      access: "auto" as const,
      expiresAt: null,
      renewable: true,
      problem: null,
    };
    const machines = [snapshot.machines[0]!, { ...snapshot.machines[1]!, workers }];
    const onWorkers = vi.fn();
    const card = partsOf({
      snapshot: { ...snapshot, machines },
      canManageWorkers: true,
      onWorkers,
      onWorkerDraftChange: vi.fn(),
      onRemove: vi.fn(),
      teamRules: {
        status: "active",
        owner: "Acme",
        fingerprint: "aaaaaaaaaaaa",
        reach: { machines: "same-rules" },
      } as never,
    });
    const items = card.menuItems!("Studio Mac");
    const item = (text: string) =>
      visitElements(items, (element) => element.props.children === text);
    const stop = item("Stop Studio Mac's workers on Mac M1")!;
    expect(stop.props.disabled).toBe(false);
    (stop.props.onClick as () => void)();
    expect(onWorkers).toHaveBeenCalledExactlyOnceWith(machines[1], "stop");
    expect(item("Remove machine")!.props.disabled).toBe(false);
    expect(card.lockMessage).not.toBeNull();
  });
});
describe("the access level on a composed card's outgoing line", () => {
  const dated = {
    status: "allowed" as const,
    access: "auto" as const,
    expiresAt: "2027-01-26T15:00:00.000Z",
    renewable: false,
    problem: null,
  };
  const withGrant = (workers: StudioFleetMachine["workers"]): StudioFleetSnapshot => ({
    ...snapshot,
    machines: [snapshot.machines[0]!, { ...snapshot.machines[1]!, ...(workers && { workers }) }],
  });
  /** The page as it reads now: the other machine's setup step, its line and the bottom error. */
  const read = () => {
    let step: unknown = null;
    const cards: Array<FleetMachineCardExtras | undefined> = [];
    hooks.beginRender();
    const wrapper = StudioFleetConnections({
      environmentId: m4,
      savedEnvironmentIds: [],
      renderMachine: (id, _controls, workers, extras) => {
        if (id === m1) {
          step = workers;
          cards.push(extras);
        }
        return null;
      },
    });
    const roster = StudioFleetRoster(wrapper.props);
    const bottom = visitElements(roster, (element) => element.props.role === "alert");
    return { step, line: cards.at(-1)?.outgoing ?? null, bottom: bottom?.props.children ?? null };
  };
  beforeEach(() => {
    hooks.reset();
    runtime.snapshot = withGrant(dated);
    runtime.allowWorkers.mockReset();
  });

  it("takes the place of the Allow step once that machine allowed this one", () => {
    expect(read()).toMatchObject({ step: null, line: { view: { confirm: "extend" } } });
    runtime.snapshot = withGrant({ ...dated, status: "revoked" });
    const revoked = read();
    expect(revoked.line).toBeNull();
    expect(revoked.step).not.toBeNull();
  });

  it("writes only on the confirm press, then shows the answer with the pick gone", async () => {
    const answer = { ...dated, access: "full-access" as const, expiresAt: "2027-02-20T15:00:00Z" };
    runtime.allowWorkers.mockResolvedValue({ id: "m1", workers: answer });
    read().line!.onPick("full-access");
    expect(runtime.allowWorkers).not.toHaveBeenCalled();
    expect(read().line!.view).toMatchObject({ level: "full-access", confirm: "change" });
    read().line!.onConfirm();
    await vi.waitFor(() => expect(read().line!.workers).toEqual(answer));
    expect(runtime.allowWorkers).toHaveBeenCalledExactlyOnceWith(m4, {
      id: "m1",
      access: "full-access",
    });
    // The next read of the list is what counts, even when the level changed there meanwhile.
    runtime.snapshot = withGrant({ ...dated, access: "approval-required" });
    expect(read().line!.view).toMatchObject({ level: "approval-required", confirm: "extend" });
  });

  it("shows the answer when the list was read again while it was awaited", async () => {
    const answer = { ...dated, access: "full-access" as const };
    let finish!: (result: unknown) => void;
    runtime.allowWorkers.mockReturnValue(new Promise((done) => (finish = done)));
    read().line!.onPick("full-access");
    read().line!.onConfirm();
    runtime.snapshot = withGrant(dated);
    expect(read().line!.busy).toBe(true);
    finish({ id: "m1", workers: answer });
    await vi.waitFor(() => expect(read().line!.busy).toBe(false));
    expect(read().line!.workers).toEqual(answer);
  });

  describe("on two machines before the list is read again", () => {
    const m2 = EnvironmentId.make("env-m2");
    const answer = { ...dated, access: "full-access" as const };
    const cards = () => {
      const byId = new Map<string, FleetMachineCardExtras>();
      hooks.beginRender();
      const wrapper = StudioFleetConnections({
        environmentId: m4,
        savedEnvironmentIds: [],
        renderMachine: (id, _controls, _workers, extras) => {
          if (extras) byId.set(id, extras);
          return null;
        },
      });
      StudioFleetRoster(wrapper.props);
      return byId;
    };
    const line = (id: string) => cards().get(id)!.outgoing!;
    const change = async (id: string) => {
      line(id).onPick("full-access");
      line(id).onConfirm();
      await vi.waitFor(() => expect(line(id).busy).toBe(false));
      expect(line(id).workers).toEqual(answer);
    };
    beforeEach(() => {
      const granted = withGrant(dated);
      runtime.snapshot = {
        ...granted,
        machines: [
          ...granted.machines,
          { ...granted.machines[1]!, id: "m2", environmentId: m2, label: "Mac M2" },
        ],
      };
      runtime.allowWorkers.mockImplementation(async (_environmentId, input: { id: string }) => ({
        id: input.id,
        workers: answer,
      }));
      runtime.stopWorkers.mockReset();
    });

    it("keeps the first answer when the second one arrives", async () => {
      await change(m1);
      await change(m2);
      expect(line(m1).workers).toEqual(answer);
      expect(line(m2).workers).toEqual(answer);
    });

    it("drops only the answer of the machine that was stopped", async () => {
      await change(m1);
      await change(m2);
      runtime.stopWorkers.mockResolvedValue({ id: "m2" });
      const stop = visitElements(
        cards().get(m2)!.menuItems!("Mac M4"),
        (element) => element.props.children === "Stop Mac M4's workers on Mac M2",
      )!;
      (stop.props.onClick as () => void)();
      await vi.waitFor(() => expect(runtime.stopWorkers).toHaveBeenCalledWith(m4, "m2"));
      await vi.waitFor(() => expect(line(m2).busy).toBe(false));
      expect(line(m2).workers).toEqual(dated);
      expect(line(m1).workers).toEqual(answer);
    });
  });

  it("extends at the level in force", async () => {
    runtime.allowWorkers.mockResolvedValue({ id: "m1", workers: dated });
    read().line!.onConfirm();
    await vi.waitFor(() =>
      expect(runtime.allowWorkers).toHaveBeenCalledExactlyOnceWith(m4, {
        id: "m1",
        access: "auto",
      }),
    );
  });

  it("goes back to the level in force after a refusal, with the reason on the line", async () => {
    const wait = "Wait a minute before allowing workers on this machine again.";
    runtime.allowWorkers.mockRejectedValue(new Error(wait));
    read().line!.onPick("full-access");
    read().line!.onConfirm();
    // The one-minute limit means a change just went through, so it is not worded as a failure.
    await vi.waitFor(() =>
      expect(read().line!.error).toContain("changed less than a minute ago"),
    );
    const said = read().line!.error;
    await vi.waitFor(() => expect(read().line!.busy).toBe(false));
    expect(read()).toMatchObject({
      line: { view: { level: "auto", confirm: "extend" } },
      bottom: null,
    });
    // The grant ended meanwhile, and its line with it: the reason is still said.
    const allowed = runtime.snapshot;
    runtime.snapshot = withGrant({ ...dated, status: "revoked" });
    expect(read()).toMatchObject({ line: null, bottom: said });
    // The next pick starts afresh.
    runtime.snapshot = allowed;
    read().line!.onPick("full-access");
    expect(read().line!.error).toBeNull();
  });

  it("asks for a code when that machine refused the one made here, and sends it once", async () => {
    const refused = { ...dated, problem: "pairing_unavailable" as const };
    runtime.allowWorkers.mockResolvedValue({ id: "m1", workers: refused });
    read().line!.onConfirm();
    await vi.waitFor(() => expect(read().line!.view).toMatchObject({ needsCode: true }));
    await vi.waitFor(() => expect(read().line!.busy).toBe(false));
    expect(read().line!.error).toContain("did not allow workers from this machine");
    read().line!.onPairingCode(" code ");
    expect(read().line!.view).toMatchObject({ confirm: "extend" });
    read().line!.onConfirm();
    await vi.waitFor(() =>
      expect(runtime.allowWorkers).toHaveBeenLastCalledWith(m4, {
        id: "m1",
        access: "auto",
        pairingCode: "code",
      }),
    );
    await vi.waitFor(() => expect(read().line!.pairingCode).toBe(""));
  });

  it("keeps the level picked for a first Allow that was refused", async () => {
    const notYet = { ...dated, status: "not_allowed" as const, access: null };
    runtime.snapshot = withGrant(notYet);
    runtime.allowWorkers.mockResolvedValue({ id: "m1", workers: notYet });
    const row = () =>
      visitElements(read().step, (element) => element.type === FleetWorkersRow)!
        .props as unknown as Parameters<typeof FleetWorkersRow>[0];
    row().onDraftChange({ access: "auto", pairingCode: "code" });
    row().onAction("allow");
    await vi.waitFor(() => expect(row().draft).toMatchObject({ access: "auto", pairingCode: "" }));
  });
});
describe("inviting this machine from its own roster", () => {
  const label = (node: unknown): string =>
    typeof node === "string"
      ? node
      : Array.isArray(node)
        ? node.map(label).join("")
        : node && typeof node === "object" && "props" in node
          ? label((node as { props: { children?: unknown } }).props.children)
          : "";
  const inviteButton = (tree: unknown) =>
    visitElements(
      tree,
      (element) =>
        element.props.onClick !== undefined &&
        ["Make a join line", "Manage access required"].includes(label(element)),
    ) as { props: { onClick: () => void; disabled?: boolean; children: unknown } } | null;
  it("offers the invitation to an access manager and opens its dialog", () => {
    const onInvite = vi.fn();
    const dialog = { type: "fleet-invite-dialog", props: {}, key: null };
    const tree = render({ canManageWorkers: true, onInvite, inviteDialog: dialog as never });
    const action = inviteButton(tree)!;
    expect(label(action)).toBe("Make a join line");
    expect(action.props.disabled).toBe(false);
    action.props.onClick();
    expect(onInvite).toHaveBeenCalledOnce();
  });
  it("needs Manage access, like Add a machine and Allow workers", () => {
    const action = inviteButton(render({ canManageWorkers: false, onInvite: vi.fn() }))!;
    expect(label(action)).toBe("Manage access required");
    expect(action.props.disabled).toBe(true);
  });
  describe("folded under Another account, or no Connect", () => {
    const fold = (tree: unknown) =>
      visitElements(tree, (element) => element.type === OtherAccountJoinFold) as {
        props: { openFor: boolean; targetIds: ReadonlyArray<string>; children: unknown };
      } | null;
    const both = {
      onAddMachine: vi.fn(),
      onInvitationChange: vi.fn(),
      onInvite: vi.fn(),
      canManageWorkers: true,
    };
    it("opens for a typed join line, a running add and the open join dialog", () => {
      expect(fold(render({ ...both, invitation: "swc-machine-abc" }))!.props.openFor).toBe(true);
      expect(fold(render({ ...both, invitation: "   " }))!.props.openFor).toBe(false);
      expect(fold(render({ ...both, pending: "add-machine" }))!.props.openFor).toBe(true);
      expect(fold(render({ ...both, pending: "m1" }))!.props.openFor).toBe(false);
      expect(fold(render({ ...both, inviteOpen: true }))!.props.openFor).toBe(true);
    });
    it("stays open in a build without Persi, where it is the only way to join", () => {
      runtime.cloud = false;
      try {
        expect(fold(render(both))!.props.openFor).toBe(true);
      } finally {
        runtime.cloud = true;
      }
    });
    it("is left out where neither path is offered", () => {
      expect(fold(render())).toBeNull();
      expect(fold(render({ onInvite: vi.fn() }))).not.toBeNull();
    });
    it("gets the code row only where this window may offer it, asked about the viewed machine", () => {
      const row = () => {
        hooks.reset();
        runtime.snapshot = snapshot;
        runtime.environments = [];
        runtime.deviceCodeAskedFor = [];
        hooks.beginRender();
        return StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] }).props
          .deviceCodeRow as { type: { name: string } } | null;
      };
      try {
        expect(row()?.type.name).toBe("AddDeviceWithCodeRow");
        expect(runtime.deviceCodeAskedFor).toEqual([m4]);
        runtime.canAddDeviceWithCode = false;
        expect(row()).toBeNull();
      } finally {
        runtime.canAddDeviceWithCode = true;
      }
    });
  });
  it("hands the dialog to the roster with this machine's name and permission", () => {
    hooks.reset();
    runtime.snapshot = snapshot;
    runtime.environments = [];
    hooks.beginRender();
    const tree = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    const dialog = tree.props.inviteDialog as {
      props: { environmentId: string; canManage: boolean; open: boolean };
    };
    expect(dialog.props).toMatchObject({ environmentId: m4, canManage: true, open: false });
    (tree.props.onInvite as () => void)();
    hooks.beginRender();
    const opened = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    expect((opened.props.inviteDialog as { props: { open: boolean } }).props.open).toBe(true);
  });
  it("tells the join dialog which machines agents here may start work on, by nickname", () => {
    const workers = (status: "allowed" | "expired") => ({
      status,
      access: null,
      expiresAt: null,
      renewable: true,
      problem: null,
    });
    hooks.reset();
    runtime.snapshot = {
      ...snapshot,
      machines: [
        { ...snapshot.machines[0]!, workers: workers("allowed") },
        { ...snapshot.machines[1]!, workers: workers("allowed") },
        {
          ...snapshot.machines[1]!,
          id: "m3",
          environmentId: EnvironmentId.make("env-m3"),
          label: "Mac M3",
          workers: workers("expired"),
        },
      ],
    };
    runtime.environments = [];
    runtime.nicknames = { "env-m1": "Studio Mac" };
    hooks.beginRender();
    const tree = StudioFleetConnections({ environmentId: m4, savedEnvironmentIds: [] });
    runtime.nicknames = {};
    const dialog = tree.props.inviteDialog as { props: { managedMachines: string[] } };
    // Not this machine, not the expired grant, and the name the person gave it.
    expect(dialog.props.managedMachines).toEqual(["Studio Mac"]);
  });
});
