// @vitest-environment jsdom
import { act, cloneElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@specweave-studio/contracts";
import type {
  StudioFleetMachine,
  StudioFleetSnapshot,
} from "@specweave-studio/contracts/studioFleet";

const m4 = EnvironmentId.make("env-m4");
const m3 = EnvironmentId.make("env-m3");
const m1 = EnvironmentId.make("env-m1");

const runtime = vi.hoisted(() => ({
  fleet: null as unknown,
  environments: [] as unknown[],
  projects: [] as unknown[],
  blocks: [] as unknown[],
  grants: null as unknown,
  otherGrants: null as unknown,
  discovered: new Map<string, unknown>(),
  discovering: false,
  nicknames: {} as Record<string, string>,
  connect: vi.fn(async () => {}),
  createCredential: vi.fn(),
  // What the fleet roster hands a composed card: its controls and its own extras.
  controls: null as ReactNode,
  card: undefined as Partial<FleetMachineCardExtras> | undefined,
  // The one next step the page read for this machine, and whether this build has Connect.
  step: "add-phone" as "sign-in" | "turn-on" | "add-phone" | "done" | "loading",
  connectKind: "on" as "on" | "unknown" | "unavailable",
  phoneCard: true,
  // The desktop app, which can add a machine it has full access to.
  electron: false,
  // The calls the allow step makes on the other machine.
  readMachines: vi.fn(async (): Promise<unknown[]> => []),
  addMachine: vi.fn(async (): Promise<unknown> => ({})),
  askMachine: vi.fn(async () => undefined),
  allowWorkers: vi.fn(async (): Promise<unknown> => ({})),
}));

// 1724: the "Approve from" button reads this machine's fleet; its own test covers it.
vi.mock("../devices/ApproveFromFleetMachine", () => ({ ApproveFromFleetMachine: () => null }));
vi.mock("../../cloud/managedMachines", () => ({ useManagedMachineIds: () => new Set() }));
vi.mock("./useSettingsProjectGroups", () => ({ useSettingsProjectGroups: () => [] }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("./settingsLayout", () => ({
  useSettingsSearchTarget: () => () => undefined,
  useSettingsSearchTargetId: () => null,
  TeamRulesLabel: ({ children }: { children: ReactNode }) => <em>{children}</em>,
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: ({
    title,
    headerAction,
    children,
  }: {
    title: string;
    headerAction?: ReactNode;
    children: ReactNode;
  }) => (
    <section aria-label={title}>
      {headerAction}
      {children}
    </section>
  ),
}));
vi.mock("../ui/button", () => ({
  Button: ({ children, render, ...props }: ComponentProps<"button"> & { render?: ReactElement }) =>
    render ? cloneElement(render, {}, children) : <button {...props}>{children}</button>,
}));
vi.mock("../ui/badge", () => ({
  Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/input", () => ({
  Input: (props: ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) => (
    <>
      {render}
      {children}
    </>
  ),
  TooltipPopup: () => null,
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: vi.fn(async () => true) }));
vi.mock("./CloudEnvironmentsSection", () => ({ CloudEnvironmentsSection: () => null }));
vi.mock("./HandoffModeSettings", () => ({ HandoffModeSettings: () => null }));
// Access requests poll every connected machine; they have their own tests.
vi.mock("../away/AwayAccessRequests", () => ({ AwayAccessRequestsAll: () => null }));
vi.mock("./usePrimaryFleet", () => ({ usePrimaryFleet: () => runtime.fleet }));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return runtime.electron;
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: runtime.environments }),
  usePrimaryEnvironmentId: () => null,
  useRelayEnvironmentDiscovery: () => ({
    environments: runtime.discovered,
    refreshing: runtime.discovering,
    offline: false,
    error: { _tag: "None" },
  }),
}));
vi.mock("../../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../../state/relay", () => ({ relayEnvironmentDiscovery: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/entities", () => ({
  useProjects: () => runtime.projects,
  useThreadShells: () => [],
  useServerConfigs: () => new Map(),
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  useEnvironmentScopeAccess: () => "granted",
}));
vi.mock("../../state/desktopNetworkAccess", () => ({ desktopNetworkAccessStateAtom: null }));
vi.mock("../../studio/fleet", () => ({
  useStudioFleet: () => ({ snapshot: null, loading: false, failed: false, refresh: vi.fn() }),
  useMachineWorkGrants: (id: string) => ({
    snapshot: id === "env-m2" ? runtime.otherGrants : runtime.grants,
    loading: false,
    failed: false,
    refresh: vi.fn(),
  }),
  changeMachineWorkGrant: vi.fn(),
  readStudioFleetMachines: runtime.readMachines,
  addVisibleMachineToStudioFleet: runtime.addMachine,
  allowStudioFleetWorkers: runtime.allowWorkers,
  askMachineToAllow: runtime.askMachine,
}));
vi.mock("../studio/shell/HostLimits", () => ({ useHostLimitBlocks: () => runtime.blocks }));
vi.mock("../../connection/desktopLocal", () => ({ isThisMachineTarget: () => false }));
vi.mock("../../studio/machineNickname", () => ({
  useMachineNickname: (environmentId: string, label?: string) =>
    runtime.nicknames[environmentId] ?? label ?? "",
  useMachineNicknames: () => (environmentId: string, label?: string | null) =>
    runtime.nicknames[environmentId] ?? label ?? environmentId,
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
vi.mock("./MachineColor", () => ({
  MachineColorButton: () => <span data-machine-color-button="" />,
}));
vi.mock("./RenameMachineDialog", () => ({ RenameMachineDialog: () => null }));
vi.mock("./AddProjectToMachine", () => ({
  AddProjectToMachine: ({
    environmentId,
    name,
    onChoose,
  }: {
    environmentId: string;
    name: string;
    onChoose: (target: { environmentId: string; source: { id: string } }) => void;
  }) => (
    <button
      type="button"
      data-add-project={name}
      onClick={() => onChoose({ environmentId, source: { id: "p-chosen" } })}
    />
  ),
  AddProjectToMachineDialog: ({
    target,
  }: {
    target: { environmentId: string; source: { id: string } } | null;
  }) =>
    target ? <div data-add-dialog={`${target.source.id} to ${target.environmentId}`} /> : null,
}));

vi.mock("../../environments/primary", () => ({
  createServerPairingCredential: runtime.createCredential,
  readPrimaryEnvironmentTarget: () => ({ target: { httpBaseUrl: "https://m4max.tailnet.ts.net" } }),
}));

vi.mock("./ConnectionsSettings", () => ({
  ConnectionsSettings: ({ additionalMachines, renderMachine, renderLayout }: any) =>
    renderLayout({
      otherMachines: (
        <ul data-part="other-machines">
          {additionalMachines}
          {(runtime.fleet as { snapshot?: StudioFleetSnapshot })?.snapshot?.machines?.map(
            (machine: any) =>
              renderMachine(machine.environmentId, runtime.controls, null, runtime.card),
          )}
        </ul>
      ),
      pairPhone: <div data-part="pair-phone" />,
      thisMachine: <div data-part="this-machine-rows" />,
      savedConnections: <div data-part="saved-connections" />,
      routing: <div data-part="routing" />,
    }),
}));
// The summary, the next step and the phone card read Persi Connect; they have their own tests.
vi.mock("./MachineSummary", () => ({
  MachineHardwareLoadLine: () => null,
  MachineSetupState: ({ children }: { children: (setup: unknown) => ReactNode }) =>
    children({ step: { kind: runtime.step }, connect: { kind: runtime.connectKind } }),
  MachineSummary: ({ rows }: { rows: readonly unknown[] }) => (
    <header data-part="summary" data-rows={rows.length} />
  ),
}));
vi.mock("./PhoneConnectSettings", () => ({
  isPhoneConnectShown: () => runtime.phoneCard,
  PhoneConnectSettings: ({ setup, pairRow }: { setup?: unknown; pairRow?: ReactNode }) => (
    <section data-part="your-phone" data-has-setup={setup ? "yes" : "no"}>
      {pairRow}
    </section>
  ),
}));
vi.mock("./ThisMachineAdvanced", () => ({
  ThisMachineAdvanced: ({ children }: { children: ReactNode }) => (
    <details data-part="advanced">{children}</details>
  ),
}));
// The checklist and its Privacy access row: ThisMachineReadiness.test.tsx.
vi.mock("./MachineReadinessChecklist", () => ({ MachineReadinessChecklist: () => null }));
import { MachineCardsStartOpen } from "./MachineRow";
import { AddForAgentsView } from "./MachineSetupAndRepair";
import { ConnectBothWaysView, MachinesSettingsPanel } from "./MachinesSettings";
import { type OutgoingAccessLine, useWorkGrantChanges } from "./MachineCardDirections";
import { changeMachineWorkGrant, useMachineWorkGrants } from "../../studio/fleet";
import type { FleetMachineCardExtras } from "./StudioFleetConnections";

/** Other machines' cards start folded; most tests here read what is inside them. */
function OpenCardsPanel() {
  // Updates must reach the panel: the compiler would otherwise keep the first element.
  "use no memo";
  return (
    <MachineCardsStartOpen.Provider value>
      <MachinesSettingsPanel />
    </MachineCardsStartOpen.Provider>
  );
}
import { requestConfirmDialog } from "../../confirmDialog";
import { getLocalePreference, loadLocaleCatalogs, setLocalePreference } from "../../i18n";
import { toastManager } from "../ui/toast";
import { teamRulesMachineLock } from "../../teamRules/teamRulesView";

const machine = (
  environmentId: EnvironmentId,
  label: string,
  extra: Partial<StudioFleetMachine> = {},
): StudioFleetMachine => ({
  id: label.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  environmentId,
  label,
  url: `https://${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.tailnet.ts.net`,
  status: "reachable",
  pairingConfigured: true,
  ...extra,
});
const snapshot: StudioFleetSnapshot = {
  configured: true,
  connectPermission: "access:write",
  observedAt: "2026-10-19T12:00:00Z",
  listener: "network",
  machines: [
    machine(m3, "MacBook Pro", {
      workers: {
        status: "allowed",
        access: "auto",
        expiresAt: null,
        renewable: true,
        problem: null,
      },
    }),
    machine(m1, "M1Max"),
  ],
};
const environment = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  entry: {},
  connection: { phase: "connected", error: null },
});
const member = (environmentId: EnvironmentId, projectId: string) => ({
  environmentId,
  projectId: ProjectId.make(projectId),
  coordinatorThreadId: ThreadId.make(`project-coordinator:${projectId}`),
});

function setUp() {
  runtime.discovered = new Map();
  runtime.discovering = false;
  runtime.grants = null;
  runtime.otherGrants = null;
  runtime.nicknames = {};
  runtime.step = "add-phone";
  runtime.connectKind = "on";
  runtime.phoneCard = true;
  runtime.fleet = {
    primaryEnvironmentId: m4,
    snapshot,
    loading: false,
    failed: false,
    refresh: vi.fn(),
    canPair: true,
    savedOrigins: new Map(),
    unseen: [snapshot.machines[1]],
    connect: runtime.connect,
  };
  runtime.environments = [environment(m4, "M4MAX"), environment(m3, "MacBook Pro")];
  runtime.projects = [
    {
      environmentId: m3,
      id: "p-m3",
      title: "easychamp",
      workspaceRoot: "/Users/a/easychamp",
      workspaceSettings: {
        kind: "code",
        logicalProject: {
          id: "logical-easychamp",
          title: "EasyChamp",
          coordinatorId: "c",
          members: [member(m4, "p-m4"), member(m3, "p-m3")],
        },
        coordinatorBinding: { epoch: 1, state: "transferred" },
      },
    },
  ];
  runtime.blocks = [
    {
      environmentId: m3,
      providers: [
        {
          key: "codex",
          label: "Codex",
          identity: "someone@example.com",
          sharedWith: ["M4MAX"],
        },
      ],
    },
  ];
}

let rendered: ReactTestRenderer | null = null;
afterEach(async () => {
  if (rendered) await act(async () => rendered!.unmount());
  rendered = null;
  runtime.controls = null;
  runtime.card = undefined;
  vi.clearAllMocks();
});

describe("Settings > Machines", () => {
  it("reports a saved time limit with an expired session as still off", async () => {
    setUp();
    const grant = {
      coordinatorEnvironmentId: m3,
      machineLabel: "Garden Mac",
      status: "expired",
      renews: true,
      expiresAt: null,
    };
    runtime.grants = { grants: [grant], projects: [], accounts: [] };
    vi.mocked(changeMachineWorkGrant).mockResolvedValueOnce(grant as never);
    vi.mocked(toastManager.add).mockClear();
    function Editor() {
      const changes = useWorkGrantChanges(m4, useMachineWorkGrants(m4), "Studio Mac");
      return (
        <button
          onClick={() =>
            changes.change({
              action: "update",
              input: { coordinatorEnvironmentId: m3, duration: "7d" },
            })
          }
        >
          {changes.error}
        </button>
      );
    }
    await act(async () => {
      rendered = create(<Editor />);
    });
    await act(async () => rendered!.root.findByType("button").props.onClick());
    expect(rendered!.root.findByType("button").props.children).toContain(
      "Access is still off. Choose Allow… on Garden Mac",
    );
    expect(toastManager.add).not.toHaveBeenCalled();
  });

  it("keeps a failed renewal with its direction when the machine card is folded", () => {
    setUp();
    runtime.fleet = {
      ...(runtime.fleet as object),
      snapshot: {
        ...snapshot,
        machines: [
          machine(m3, "MacBook Pro", {
            workers: { ...snapshot.machines[0]!.workers!, status: "expiring" },
          }),
        ],
      },
    };
    const folded = renderToStaticMarkup(<MachinesSettingsPanel />);
    expect(folded).toMatch(
      /data-machine-summary="">[^<]*M4MAX can start work on MacBook Pro · Automatic renewal failed\. Persi will retry\./,
    );
    expect(
      renderToStaticMarkup(<OpenCardsPanel />).match(/Automatic renewal failed/g),
    ).toHaveLength(1);
  });

  it("counts one project in the singular on a folded card", () => {
    setUp();
    const summary = () => {
      const html = renderToStaticMarkup(<MachinesSettingsPanel />);
      return /data-machine-summary="">([^<]*)</u.exec(html)![1];
    };
    expect(summary()).toMatch(/^1 project ·/u);
    const first = runtime.projects[0] as object;
    runtime.projects = [
      first,
      { ...first, id: "p-two", title: "Two", workspaceRoot: "/Users/a/two", workspaceSettings: {} },
    ];
    expect(summary()).toMatch(/^2 projects ·/u);
  });

  it("offers to add a project only on a connected machine that holds none", () => {
    setUp();
    // MacBook Pro (m3) is connected and has a project; M1Max is not connected, M4MAX is here.
    expect(renderToStaticMarkup(<OpenCardsPanel />)).not.toContain("data-add-project");
    runtime.projects = [];
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html.match(/data-add-project="[^"]*"/g)).toEqual(['data-add-project="MacBook Pro"']);
    expect(html).not.toContain("data-add-dialog");
  });

  it("keeps the add dialog open when the card that opened it changes or leaves", async () => {
    setUp();
    const withProject = runtime.projects;
    runtime.projects = [];
    await act(async () => {
      rendered = create(<OpenCardsPanel />);
    });
    const dialogs = () =>
      rendered!.root
        .findAll((node) => typeof node.props["data-add-dialog"] === "string")
        .map((node) => node.props["data-add-dialog"]);
    const prompts = () =>
      rendered!.root.findAll(
        (node) => node.type === "button" && node.props["data-add-project"] !== undefined,
      );
    await act(async () => prompts()[0]!.props.onClick());
    expect(dialogs()).toEqual([`p-chosen to ${m3}`]);

    // The project arrives on the machine: its prompt goes, the dialog stays.
    runtime.projects = withProject;
    await act(async () => rendered!.update(<OpenCardsPanel />));
    expect(prompts()).toHaveLength(0);
    expect(dialogs()).toEqual([`p-chosen to ${m3}`]);

    // The machine drops out of the list for a moment, as after a failed check.
    runtime.environments = [environment(m4, "M4MAX")];
    runtime.fleet = {
      ...(runtime.fleet as object),
      snapshot: { ...snapshot, machines: [] },
      unseen: [],
    };
    await act(async () => rendered!.update(<OpenCardsPanel />));
    expect(dialogs()).toEqual([`p-chosen to ${m3}`]);
  });

  it("shows the fingerprint and flags drift once a machine has rules", () => {
    setUp();
    runtime.environments = [
      {
        ...environment(m4, "M4MAX"),
        serverConfig: {
          teamRules: {
            status: "active",
            owner: "Acme",
            fingerprint: "aaaaaaaaaaaa",
            reach: { machines: "same-rules" },
          },
        },
      },
      {
        ...environment(m3, "MacBook Pro"),
        serverConfig: {
          teamRules: { status: "active", owner: "Acme", fingerprint: "aaaaaaaaaaaa" },
        },
      },
    ];
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html).toContain("Team rules");
    expect(html).toContain("rules aaaaaaaa");
    expect(html).toContain("Rules on this machine");
    expect(html).toContain("Same rules");
    // M1Max is reachable with no rules, so same-rules refuses it and its Connect is locked.
    expect(html).toContain("No rules");
    expect(html).toContain("Work refused.");
    expect(html).toContain("Set by Acme");
    expect(html).toContain("M1Max has different rules");
    expect(html).toContain("inert");
  });

  it("replaces Connect both ways with the lock", () => {
    const html = renderToStaticMarkup(
      <ConnectBothWaysView
        machineLabel="MacBook Pro"
        canCreate
        creating={false}
        created={null}
        teamRulesLock={{ setBy: "Set by Acme", message: "Acme's rules turn this off." }}
        onCreate={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    expect(html).toContain("Set by Acme");
    expect(html).not.toContain("one-time link");
  });

  it("lists who can run work on this Mac and says it on that machine's row", () => {
    setUp();
    runtime.grants = {
      grants: [
        {
          coordinatorEnvironmentId: m3,
          machineLabel: "MacBook Pro",
          projects: { kind: "linked" },
          accounts: { kind: "all" },
          owner: "self",
          hopLimit: 2,
          runtimeCap: "auto",
          expiresAt: null,
          status: "active",
          revokedAt: null,
          interruptAt: null,
          runningThreads: 1,
          legacy: false,
        },
      ],
      projects: [{ id: ProjectId.make("p-m4"), title: "easychamp", linkedTo: [m3] }],
      accounts: [],
    };
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html).toContain('aria-label="Who can run work here"');
    expect(html).toContain("MacBook Pro can start work on M4MAX");
    expect(html).toContain("Linked projects");
    expect(html.match(/MacBook Pro can start work on M4MAX/g)).toHaveLength(1);
    expect(html).toContain('data-direction-action="stop"');
    expect(html).not.toContain("use this machine too");
  });

  it("draws this machine once when the fleet list names it too", () => {
    setUp();
    runtime.fleet = {
      ...(runtime.fleet as object),
      snapshot: { ...snapshot, machines: [machine(m4, "M4MAX"), ...snapshot.machines] },
    };
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html.match(/aria-label="M4MAX"/g)).toHaveLength(1);
    const others = html.slice(html.indexOf('data-part="other-machines"'));
    expect(others).not.toContain('aria-label="M4MAX"');
    // Its card is not in the list, so its readiness checklist has a fold of its own above.
    expect(html.match(/data-machine-here-readiness/g)).toHaveLength(1);
    expect(others).not.toContain("data-machine-here-readiness");
    expect(others).toContain('aria-label="MacBook Pro"');
  });

  it("offers letting a connected machine without a grant here use this machine too", () => {
    setUp();
    runtime.grants = { grants: [], projects: [], accounts: [] };
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html).toContain("MacBook Pro can&#x27;t start work on M4MAX");
    expect(html).not.toContain("Not set up");
    expect(html).toContain('data-direction-action="allow-setup"');
    expect(html).not.toContain("use this machine too");
    // Never for this machine itself.
    expect(html).not.toContain("M4MAX can&#x27;t start work on M4MAX");
  });

  it("shows no allow-back step before the grants load or once that machine holds a grant", () => {
    setUp();
    expect(renderToStaticMarkup(<OpenCardsPanel />)).not.toContain(">Allow MacBook Pro<");
    runtime.grants = {
      grants: [
        {
          coordinatorEnvironmentId: m3,
          machineLabel: "MacBook Pro",
          projects: { kind: "linked" },
          accounts: { kind: "all" },
          owner: "self",
          hopLimit: 2,
          runtimeCap: "auto",
          expiresAt: null,
          status: "revoked",
          revokedAt: null,
          interruptAt: null,
          runningThreads: 0,
          legacy: false,
        },
      ],
      projects: [],
      accounts: [],
    };
    expect(renderToStaticMarkup(<OpenCardsPanel />)).not.toContain(">Allow MacBook Pro<");
  });

  it("names a coordinator the server sends only by id, never printing the raw id", () => {
    setUp();
    const grant = {
      coordinatorEnvironmentId: m3,
      machineLabel: m3 as string,
      projects: { kind: "linked" as const },
      accounts: { kind: "all" as const },
      owner: "self" as const,
      hopLimit: 2,
      runtimeCap: "auto" as const,
      expiresAt: null,
      status: "active" as const,
      revokedAt: null,
      interruptAt: null,
      runningThreads: 0,
      legacy: false,
    };
    runtime.grants = { grants: [grant], projects: [], accounts: [] };
    runtime.nicknames = { [m3]: "M3" };
    const html = renderToStaticMarkup(<OpenCardsPanel />);
    expect(html).toContain("Projects linked to M3 (none yet)");
    expect(html).not.toContain(`Projects linked to ${m3}`);
  });

  it("connects a private machine this app cannot see with the fleet pairing", async () => {
    setUp();
    await act(async () => {
      rendered = create(<OpenCardsPanel />);
    });
    const connect = rendered!.root
      .findAllByType("button")
      .find((button) => button.props.children === "Connect app");
    expect(connect).toBeDefined();
    await act(async () => connect!.props.onClick());
    expect(runtime.connect).toHaveBeenCalledWith(snapshot.machines[1]);
  });

  it("makes a one-time link for the other machine's app and says where to paste it", async () => {
    setUp();
    runtime.createCredential.mockResolvedValue({
      id: "link",
      credential: "pairing-secret",
      expiresAt: { epochMillis: Date.UTC(2026, 9, 19, 12, 5) },
    });
    // MacBook Pro holds no grant here, so its card has a step to open.
    runtime.grants = { grants: [], projects: [], accounts: [] };
    await act(async () => {
      rendered = create(<OpenCardsPanel />);
    });
    await openConnectionDetails();
    const bothWays = rendered!.root
      .findAllByType("button")
      .find((button) => button.props.children === "Make connection link");
    await act(async () => bothWays!.props.onClick());
    expect(runtime.createCredential).toHaveBeenCalledWith(
      expect.objectContaining({ label: "App on MacBook Pro" }),
    );
    // The step beside it has inputs of its own.
    const input = rendered!.root
      .findAllByType("input")
      .find((field) => String(field.props.value).startsWith("https://"))!;
    expect(input.props.value).toBe("https://m4max.tailnet.ts.net/pair#token=pairing-secret");
    expect(JSON.stringify(rendered!.toJSON())).toContain(
      "On MacBook Pro, open Settings > Machines > Advanced > Saved connections > Add connection > Remote link and paste this link.",
    );
  });

  it("falls back to the connection code when no address another machine can open is known", () => {
    const html = renderToStaticMarkup(
      <ConnectBothWaysView
        machineLabel="MacBook Pro"
        canCreate
        creating={false}
        created={{ link: null, code: "pairing-secret", expiresAt: "12:05 PM" }}
        onCreate={vi.fn()}
        onDone={vi.fn()}
      />,
    );
    expect(html).toContain("enter this machine&#x27;s private address and this connection code");
    expect(html).toContain("Works once, until 12:05 PM");
  });
});

/** Opens Set up and repair through the direction rows' Set up… or first-time Allow…. */
async function openConnectionDetails() {
  const openers = rendered!.root
    .findAllByType("button")
    .filter((button) => ["allow-setup", "set-up"].includes(button.props["data-direction-action"]));
  for (const opener of openers) await act(async () => opener.props.onClick());
}

describe("the access level on the outgoing line", () => {
  const access = (extra: Partial<OutgoingAccessLine> = {}): OutgoingAccessLine => ({
    workers: {
      status: "allowed",
      access: "auto",
      expiresAt: "2027-01-26T15:00:00.000Z",
      renewable: false,
      problem: null,
    },
    view: { level: "auto", confirm: "extend", needsCode: false },
    pairingCode: "",
    busy: false,
    canManage: true,
    lock: null,
    lockMessage: null,
    error: null,
    problem: null,
    onPick: vi.fn(),
    onPairingCode: vi.fn(),
    onConfirm: vi.fn(),
    ...extra,
  });
  const mount = async (
    line: OutgoingAccessLine | null,
    arrange?: () => void,
    machineExtra: Partial<StudioFleetMachine> = {},
  ) => {
    setUp();
    arrange?.();
    runtime.nicknames = { [m4]: "Studio Mac", [m3]: "Work laptop" };
    runtime.fleet = {
      ...(runtime.fleet as object),
      snapshot: {
        ...snapshot,
        machines: [{ ...snapshot.machines[0]!, ...machineExtra }],
        workerAsks: (runtime.fleet as { asks?: unknown }).asks,
      },
    };
    if (line) runtime.card = { outgoing: line };
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<OpenCardsPanel />));
    const card = container.querySelector<HTMLElement>('li[aria-label="Work laptop"]')!;
    return {
      card,
      outgoing: card.querySelector<HTMLElement>('[data-direction="outgoing"]')!,
      done: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  };
  const level = (row: HTMLElement) =>
    row.querySelector<HTMLButtonElement>('[aria-label="Most access for agents from Studio Mac"]');

  it("carries the level, the end date and Extend, and nothing opens the panel", async () => {
    const line = access();
    const { card, outgoing, done } = await mount(line);
    expect(outgoing.dataset.directionAllowed).toBe("yes");
    expect(level(outgoing)!.textContent).toBe("Auto");
    expect(outgoing.textContent).toMatch(/Ends January 2\d\. It does not renew by itself\./u);
    const extend = outgoing.querySelector<HTMLButtonElement>('[data-direction-action="extend"]')!;
    expect(extend.textContent).toBe("Extend");
    // The first press only says what Extend does; nothing is sent until it is confirmed.
    await act(async () => extend.click());
    expect(line.onConfirm).not.toHaveBeenCalled();
    const popup = document.querySelector<HTMLElement>('[data-extend-phase="explain"]')!;
    expect(popup.textContent).toContain("replaces the time left and does not add to it");
    const confirm = popup.querySelector<HTMLButtonElement>('[data-extend-action="confirm"]')!;
    expect(confirm.textContent).toBe("Extend now");
    await act(async () => confirm.click());
    expect(line.onConfirm).toHaveBeenCalledTimes(1);
    expect(outgoing.querySelector("[aria-controls$='-details']")).toBeNull();
    expect(card.querySelector('[data-setup-step="outgoing"]')).toBeNull();
    await done();
  });

  it("hides Extend only while an ask is live, not after the quiet hour of a Not now", async () => {
    const withAsk = (askAgainAt: string | null) => () => {
      runtime.fleet = {
        ...(runtime.fleet as object),
        asks: {
          canAsk: [],
          received: [],
          sent: [
            {
              environmentId: m3,
              askedAt: "2026-12-28T13:00:00.000Z",
              state: "declined",
              askAgainAt,
            },
          ],
        },
      };
    };
    for (const [again, offered] of [
      ["2026-12-28T15:00:00.000Z", false],
      [null, true],
    ] as const) {
      const { outgoing, done } = await mount(access(), withAsk(again));
      expect(outgoing.querySelector('[data-direction-action="extend"]') !== null).toBe(offered);
      await done();
    }
  });

  it("says a refused ask in the chosen language, on the line", async () => {
    const before = getLocalePreference();
    runtime.askMachine.mockRejectedValueOnce(
      new Error("Could not ask that machine. Refresh, then retry."),
    );
    await loadLocaleCatalogs("de");
    setLocalePreference("de");
    try {
      const { outgoing, done } = await mount(
        access({ view: { level: "auto", confirm: null, needsCode: true } }),
        () => {
          runtime.fleet = {
            ...(runtime.fleet as object),
            asks: { canAsk: [m3], received: [], sent: [] },
          };
        },
        { pairingConfigured: false },
      );
      const ask = outgoing.querySelector<HTMLButtonElement>('[data-direction-action="ask"]')!;
      await act(async () => ask.click());
      expect(outgoing.textContent).toContain("Jener Rechner konnte nicht gefragt werden.");
      await done();
    } finally {
      setLocalePreference(before);
    }
  });

  it("keeps the terminal code folded beside the confirm button and says why a change did not take", async () => {
    const { outgoing, done } = await mount(
      access({
        view: { level: "full-access", confirm: "change", needsCode: true },
        error: "Wait a minute.",
      }),
    );
    expect(level(outgoing)!.textContent).toBe("Full access");
    const code = outgoing.querySelector('[aria-label="Code from Work laptop\'s terminal"]')!;
    // Only a machine without an app window needs one, so it stays folded.
    expect(code.closest("details")!.open).toBe(false);
    const change = outgoing.querySelector<HTMLButtonElement>(
      '[data-direction-action="change-access"]',
    )!;
    expect(change.textContent).toBe("Change access");
    // The other machine answers for itself; the code is only a way around it.
    expect(change.disabled).toBe(false);
    expect(outgoing.querySelector('[role="alert"]')!.textContent).toBe("Wait a minute.");
    await done();
  });

  it("is turned off with the reason, and has no button, without Manage access", async () => {
    const { outgoing, done } = await mount(
      access({
        canManage: false,
        view: { level: "auto", confirm: null, needsCode: false },
      }),
    );
    expect(level(outgoing)!.hasAttribute("data-disabled")).toBe(true);
    expect(outgoing.querySelector("[data-direction-action]")).toBeNull();
    expect(outgoing.textContent).toContain("Changing this needs Manage access on this machine.");
    await done();
  });

  it("says a team rule that stops both Connect and the level once, on the line", async () => {
    const teamRules = {
      status: "active",
      owner: "Acme",
      fingerprint: "aaaaaaaaaaaa",
      reach: { machines: "same-rules" },
    } as const;
    const lock = teamRulesMachineLock(teamRules, { label: "MacBook Pro", fingerprint: undefined })!;
    const { card, outgoing, done } = await mount(
      access({ lock, lockMessage: lock.message }),
      // Not saved in this browser, so the row has a Connect the same rule turns off.
      () => {
        runtime.environments = [{ ...environment(m4, "M4MAX"), serverConfig: { teamRules } }];
      },
    );
    expect(card.querySelector("[data-team-rules-locked]")!.textContent).toMatch(/Connect/u);
    expect(card.textContent!.split(lock.message)).toHaveLength(2);
    expect(outgoing.textContent).toContain(lock.message);
    await done();
  });

  it("says the level in words on a card without controls", async () => {
    const { outgoing, done } = await mount(null);
    expect(outgoing.textContent).toBe(
      "Studio Mac can start work on Work laptop · Auto · renews by itself",
    );
    expect(outgoing.querySelector("button")).toBeNull();
    await done();
  });
});

describe("another machine's card and its Set up and repair fold", () => {
  const mount = async (card?: Partial<FleetMachineCardExtras>) => {
    runtime.nicknames = { [m4]: "Studio Mac", [m3]: "Work laptop" };
    runtime.card = card;
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<OpenCardsPanel />));
    const node = container.querySelector<HTMLElement>('li[aria-label="Work laptop"]')!;
    const fold = node.querySelector<HTMLButtonElement>("[data-connection-details]");
    return {
      card: node,
      fold,
      panel: () => node.querySelector<HTMLElement>('[data-slot="connection-details"]'),
      redraw: () => act(async () => root.render(<OpenCardsPanel />)),
      done: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  };
  const route = { via: "connect", host: "work.example.com", relay: null } as const;

  it("holds the tools, the route and an account count without an email, closed at first", async () => {
    setUp();
    const { card, fold, panel, done } = await mount({ tools: <b>tools</b>, route });
    expect(panel()).toBeNull();
    await act(async () => fold!.click());
    const text = panel()!.textContent!;
    expect(text).toMatch(
      /tools.*Reached through Persi.*work\.example\.com.*Accounts on Work laptop/u,
    );
    expect(text).toContain("1 provider signed in");
    expect(card.textContent).not.toContain("someone@example.com");
    expect(panel()!.querySelector('a[href="/settings/providers"]')).not.toBeNull();
    await act(async () => fold!.click());
    expect(panel()).toBeNull();
    await done();
  });

  it("shows what is wrong above the fold and one Connect, the fleet's for a refused sign-in", async () => {
    setUp();
    runtime.fleet = {
      ...(runtime.fleet as object),
      savedOrigins: new Map([[m3, new Set(["https://old.example.com"])]]),
    };
    const { card, panel, done } = await mount({
      tools: null,
      route: { ...route, via: "none" },
      notices: <p>No answer from it.</p>,
      addressAttention: true,
      lockMessage: "Different rules.",
      lastSeen: "last seen 2h ago",
      connect: { action: "approve-again", enabled: true, node: <button>Approve again</button> },
    });
    expect(panel()).toBeNull();
    const words = card.querySelector("[data-machine-notices]")!.textContent;
    expect(words).toBe("Address needs attentionNo answer from it.Different rules.");
    expect(card.textContent).toContain("last seen 2h ago");
    const buttons = [...card.querySelectorAll("button")].map((button) => button.textContent);
    expect(buttons.filter((text) => /Connect|Approve/u.test(text ?? ""))).toEqual([
      "Approve again",
    ]);
    await done();
  });

  it("says why a connected machine has no tools and names the button that brings them back", async () => {
    setUp();
    runtime.fleet = {
      ...(runtime.fleet as object),
      savedOrigins: new Map([[m3, new Set(["https://old.example.com"])]]),
    };
    const { card, fold, panel, done } = await mount({ tools: null, route });
    await act(async () => fold!.click());
    expect(panel()!.querySelector("[data-machine-tools-hidden]")!.textContent).toContain(
      "Choose Connect app on this card",
    );
    expect(
      [...card.querySelectorAll("button")].filter((button) => button.textContent === "Connect app"),
    ).toHaveLength(1);
    await done();
  });

  it("offers a pairing link only for a machine off this window's Persi account", async () => {
    setUp();
    for (const [account, offered] of [
      [[m4, m3], false],
      [[m3], true],
    ] as const) {
      runtime.discovered = new Map(
        account.map((id) => [id, { environment: { label: id }, availability: "online" }]),
      );
      runtime.discovering = false;
      const { fold, panel, redraw, done } = await mount({ route });
      await act(async () => fold!.click());
      expect(panel()!.textContent!.includes("Make connection link")).toBe(offered);
      // The list is read again from empty: the last answer stands.
      runtime.discovered = new Map();
      runtime.discovering = true;
      await redraw();
      expect(panel()!.textContent!.includes("Make connection link")).toBe(offered);
      await done();
    }
  });

  it("keeps Open in Providers on a machine that reports no sign-in", async () => {
    setUp();
    runtime.blocks = [{ environmentId: m3, providers: [] }];
    // Its settings were read, so no sign-in means none rather than not yet known.
    runtime.environments = [
      environment(m4, "M4MAX"),
      { ...environment(m3, "MacBook Pro"), serverConfig: {} },
    ];
    runtime.fleet = { ...(runtime.fleet as object), snapshot: null };
    const { fold, panel, done } = await mount();
    await act(async () => fold!.click());
    expect(panel()!.textContent).toContain("No account reported.");
    expect(panel()!.querySelector('a[href="/settings/providers"]')).not.toBeNull();
    await done();
  });

  it("has no fold on a card with nothing to set up, repair or count", async () => {
    setUp();
    runtime.blocks = [];
    runtime.fleet = { ...(runtime.fleet as object), snapshot: null };
    const { fold, done } = await mount();
    expect(fold).toBeNull();
    await done();
  });
});

describe("Add for agents", () => {
  const view = (allowed: boolean, error: string | null = null) =>
    renderToStaticMarkup(
      <AddForAgentsView
        machineLabel="Windows"
        allowed={allowed}
        adding={false}
        error={error}
        onAdd={vi.fn()}
      />,
    );

  it("offers the button when this app can reach both machines", () => {
    const html = view(true);
    expect(html).toContain(">Add Windows<");
    expect(html).toContain(
      "Add lets this machine manage Windows. Allow separately lets its agents start work there.",
    );
  });

  it("names the machine that can allow it, with no button, when the connection cannot add it", () => {
    const html = renderToStaticMarkup(
      <AddForAgentsView
        machineLabel="Windows"
        hereLabel="M4"
        allowed={false}
        adding={false}
        error={null}
        onAdd={vi.fn()}
      />,
    );
    expect(html).not.toContain(">Add Windows<");
    expect(html).toContain(
      "On Windows, open Settings &gt; Machines and choose Allow… on M4&#x27;s card.",
    );
    expect(html).not.toMatch(/main machine/iu);
  });
});

describe("Machine card: Set up… and Allow… always land on a step", () => {
  const m2 = EnvironmentId.make("env-m2");
  let container: HTMLDivElement;
  let root: import("react-dom/client").Root;
  async function mount() {
    setUp();
    // ministorm is connected but not on this machine's server, and has no grant here.
    runtime.environments = [...runtime.environments, environment(m2, "ministorm")];
    runtime.grants = { grants: [], projects: [], accounts: [] };
    const { createRoot } = await import("react-dom/client");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<OpenCardsPanel />));
    return container.querySelector<HTMLElement>('li[aria-label="ministorm"]')!;
  }
  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    runtime.electron = false;
  });
  /** Presses twice; the second press, with the panel already open, used to do nothing. */
  async function pressTwice(button: HTMLButtonElement, landed: () => void) {
    for (const _press of [1, 2]) {
      button.focus();
      await act(async () => button.click());
      expect(document.activeElement).not.toBe(button);
      landed();
    }
  }

  it("says where to allow it, with no dead button, when this app cannot add the machine", async () => {
    const card = await mount();
    const outgoing = card.querySelector('[data-direction="outgoing"]')!;
    expect(outgoing.textContent).toContain("M4MAX can't start work on ministorm");
    expect(outgoing.textContent).toContain("Allow it on ministorm in Settings > Machines");
    expect(outgoing.querySelector("button")).toBeNull();
    expect(card.textContent).not.toMatch(/main machine|this machine can/iu);
  });

  it("the first-time Allow… only focuses a step that cannot run, and says why", async () => {
    vi.mocked(requestConfirmDialog).mockClear();
    const card = await mount();
    const allow = card.querySelector<HTMLButtonElement>('[data-direction-action="allow-setup"]')!;
    await pressTwice(allow, () =>
      expect(
        card.querySelector('[data-setup-step="incoming"]')!.contains(document.activeElement),
      ).toBe(true),
    );
    expect(card.querySelector('[data-setup-step="incoming"]')!.textContent).toContain(
      "Open the installed desktop app to set this up.",
    );
    expect(requestConfirmDialog).not.toHaveBeenCalled();
    expect(runtime.allowWorkers).not.toHaveBeenCalled();
  });

  describe("the first-time Allow… asks at once (1606)", () => {
    const allowed = (renewable: boolean) => ({
      id: "line-m4",
      environmentId: m4,
      workers: {
        status: "allowed",
        access: "full-access",
        expiresAt: "2027-01-02T05:11:41.150Z",
        renewable,
        problem: null,
      },
    });
    beforeEach(() => {
      runtime.electron = true;
      vi.mocked(requestConfirmDialog).mockReset().mockResolvedValue(true);
      vi.mocked(toastManager.add).mockClear();
      runtime.readMachines.mockReset().mockResolvedValue([]);
      runtime.addMachine.mockReset().mockResolvedValue({ id: "line-m4", environmentId: m4 });
      runtime.allowWorkers.mockReset().mockResolvedValue(allowed(false));
    });
    const press = async (card: HTMLElement) => {
      const allow = card.querySelector<HTMLButtonElement>('[data-direction-action="allow-setup"]')!;
      await act(async () => allow.click());
      // The confirmation and the calls behind it settle over a few turns.
      await act(async () => {
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      });
    };

    it("opens the step's own confirmation and grants on Confirm, with a toast", async () => {
      const card = await mount();
      expect(card.querySelector('[data-setup-step="incoming"]')).toBeNull();
      await press(card);
      expect(card.querySelector('[data-setup-step="incoming"]')).not.toBeNull();
      expect(requestConfirmDialog).toHaveBeenCalledTimes(1);
      expect(vi.mocked(requestConfirmDialog).mock.calls[0]![0]).toContain(
        "Allow ministorm to run work on M4MAX?",
      );
      // The same calls, at the level the step shows, as pressing "Allow ministorm" there.
      expect(runtime.allowWorkers).toHaveBeenCalledTimes(1);
      expect(runtime.allowWorkers).toHaveBeenCalledWith(m2, {
        id: "line-m4",
        access: "full-access",
      });
      const date = new Date("2027-01-02T05:11:41.150Z").toLocaleDateString("en", {
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      expect(toastManager.add).toHaveBeenCalledWith({
        type: "success",
        title: "ministorm can now start work on M4MAX",
        description: `Full access · until ${date}`,
      });
    });

    it("says a renewing grant renews by itself", async () => {
      runtime.allowWorkers.mockResolvedValue(allowed(true));
      await press(await mount());
      expect(toastManager.add).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Full access · renews by itself" }),
      );
    });

    it("grants nothing and says nothing when the confirmation is cancelled", async () => {
      vi.mocked(requestConfirmDialog).mockResolvedValue(false);
      await press(await mount());
      expect(requestConfirmDialog).toHaveBeenCalledTimes(1);
      expect(runtime.readMachines).not.toHaveBeenCalled();
      expect(runtime.allowWorkers).not.toHaveBeenCalled();
      expect(toastManager.add).not.toHaveBeenCalled();
    });

    it("a second press with the panel open asks again instead of doing nothing", async () => {
      vi.mocked(requestConfirmDialog).mockResolvedValue(false);
      const card = await mount();
      await press(card);
      await press(card);
      expect(requestConfirmDialog).toHaveBeenCalledTimes(2);
    });

    it("asks once while the confirmation is open, at the level chosen in the step", async () => {
      let answer: (confirmed: boolean) => void = () => {};
      vi.mocked(requestConfirmDialog).mockImplementation(
        () => new Promise<boolean>((resolve) => (answer = resolve)),
      );
      const card = await mount();
      // Open the step without asking, and choose a level other than the default.
      const fold = card.querySelector<HTMLButtonElement>("[data-connection-details]")!;
      expect(fold.textContent).toBe("Set up and repair");
      expect(fold.getAttribute("aria-expanded")).toBe("false");
      await act(async () => fold.click());
      // The fold only opens the steps: nothing is asked.
      expect(requestConfirmDialog).not.toHaveBeenCalled();
      const select = card.querySelector<HTMLSelectElement>('[data-setup-step="incoming"] select')!;
      const other = [...select.options].find((option) => option.value !== select.value)!;
      await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(
          HTMLSelectElement.prototype,
          "value",
        )!.set!;
        setValue.call(select, other.value);
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await press(card);
      await press(card);
      const trigger = card.querySelector<HTMLButtonElement>(
        '[data-direction-action="allow-setup"]',
      )!;
      expect(trigger.disabled).toBe(true);
      expect(trigger.textContent).toBe("Setting up…");
      expect(
        card.querySelector<HTMLButtonElement>('[data-setup-step="incoming"] [data-setup-action]')!
          .disabled,
      ).toBe(true);
      // The second press finds the step busy: one confirmation, and nothing sent yet.
      expect(requestConfirmDialog).toHaveBeenCalledTimes(1);
      expect(vi.mocked(requestConfirmDialog).mock.calls[0]![0]).toContain(
        `with up to ${other.textContent}`,
      );
      expect(runtime.readMachines).not.toHaveBeenCalled();
      expect(runtime.allowWorkers).not.toHaveBeenCalled();
      await act(async () => {
        answer(true);
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      });
      expect(runtime.allowWorkers).toHaveBeenCalledTimes(1);
      expect(runtime.allowWorkers).toHaveBeenCalledWith(m2, { id: "line-m4", access: other.value });
    });

    it.each([true, false])(
      "warns before adding a management key with known limits: %s",
      async (known) => {
        const card = await mount();
        runtime.otherGrants = known
          ? {
              grants: [
                {
                  coordinatorEnvironmentId: m4,
                  projects: { kind: "listed" },
                  accounts: { kind: "none" },
                  owner: "other",
                  status: "revoked",
                },
              ],
            }
          : null;
        vi.mocked(requestConfirmDialog).mockResolvedValue(false);
        await act(async () =>
          card.querySelector<HTMLButtonElement>('[data-direction-action="set-up"]')!.click(),
        );
        const add = card.querySelector<HTMLButtonElement>(
          '[data-setup-step="outgoing"] [data-setup-action]',
        )!;
        await act(async () => add.click());
        expect(requestConfirmDialog).toHaveBeenCalledWith(
          expect.stringContaining(known ? "Chosen projects" : "Could not verify agent access"),
          expect.objectContaining({ variant: "destructive" }),
        );
        expect(vi.mocked(requestConfirmDialog).mock.calls[0]?.[0]).toContain(
          "Let M4MAX manage ministorm?",
        );
        expect(runtime.addMachine).not.toHaveBeenCalled();
      },
    );

    it("never presses the other direction's Add when the allow step is gone", async () => {
      const card = await mount();
      const allow = card.querySelector<HTMLButtonElement>('[data-direction-action="allow-setup"]')!;
      // The grants answer is lost between the press and the panel opening: no allow step.
      await act(async () => {
        allow.click();
        runtime.grants = null;
        root.render(<OpenCardsPanel />);
      });
      await act(async () => {
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      });
      expect(card.querySelector('[data-setup-step="incoming"]')).toBeNull();
      // Add for the other direction is there and enabled, and was left alone.
      const add = card.querySelector<HTMLButtonElement>(
        '[data-setup-step="outgoing"] [data-setup-action]',
      )!;
      expect(add.textContent).toBe("Add ministorm");
      expect(add.disabled).toBe(false);
      // The panel holds the focus, so the next key press cannot reach Add either.
      expect(document.activeElement).toBe(card.querySelector('[data-slot="connection-details"]'));
      expect(requestConfirmDialog).not.toHaveBeenCalled();
      expect(runtime.addMachine).not.toHaveBeenCalled();
      expect(runtime.allowWorkers).not.toHaveBeenCalled();
    });

    it("says a failure in a toast as well as under the button", async () => {
      runtime.allowWorkers.mockRejectedValue(new Error("Machine offline"));
      const card = await mount();
      await press(card);
      const added = vi.mocked(toastManager.add).mock.calls[0]![0] as {
        type: string;
        title: string;
        description: string;
      };
      expect(added.type).toBe("error");
      expect(added.title).toBe("Could not allow ministorm");
      expect(added.description).toContain("Machine offline");
      expect(card.querySelector('[role="alert"]')!.textContent).toBe(added.description);
    });
  });
});
