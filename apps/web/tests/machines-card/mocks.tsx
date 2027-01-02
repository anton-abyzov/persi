// Stand-ins for what Settings > Machines reads and calls (2081). `?scene=` picks the state of the
// machines; every machine, address and account here is invented. Nothing talks to a server.
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type EnvironmentConnectionPresentation,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@specweave-studio/client-runtime/connection";
import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  EnvironmentId,
  type EnvironmentMachineKind,
  type ServerConfig,
} from "@specweave-studio/contracts";
import type {
  StudioFleetMachine,
  StudioFleetSnapshot,
  StudioFleetWorkers,
  StudioFleetWorkersAllowInput,
  StudioFleetWorkersResult,
  StudioWorkGrant,
  StudioWorkGrantsSnapshot,
} from "@specweave-studio/contracts/studioFleet";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import type {
  AskSetupAnswer,
  MachineReadinessAnswer,
} from "../../src/components/screenShare/screenShareReadiness.logic";
import { recordMachinePhases } from "../../src/lib/machineLastSeen";

/** What verify.mjs opens, one page each. */
const SCENES = {
  /** Connected, both directions allowed, the outgoing grant ends on a date. */
  dated: {},
  renewable: { renewable: true },
  "renewal-failed": { ending: true, renewable: true },
  offline: { offline: true },
  /** Attic Linux is connected but not on this machine's own list, so its card has no controls. */
  additional: { additional: true },
  "no-manage": { manage: false },
  "other-account": { account: false },
  /** Garden Mac cannot be reached for a change of access. */
  refusing: { fails: "unreachable" },
  /** Garden Mac turns down every change of access. */
  "turned-down": { fails: "pairing_unavailable" },
  /** This machine has no key there, so a change needs a code made on Garden Mac. */
  code: { needsCode: true },
  /** Garden Mac is listed here but has not allowed this machine yet. */
  "not-allowed": { allowed: false },
  "send-only": { noIncoming: true, renewable: true },
  "legacy-expired": { legacyExpired: true, renewable: true },
  /** Access ran out both ways; the key here no longer works there, so nothing renewed (2089). */
  "ran-out": { ranOut: true, asks: { canAsk: true } },
  /** The same, asked from here: not read there yet, read there, and turned down. */
  "ask-waiting": { ranOut: true, asks: { canAsk: true, state: "waiting" } },
  "ask-received": { ranOut: true, asks: { canAsk: true, state: "received" } },
  "ask-declined": { ranOut: true, asks: { canAsk: true, state: "declined" } },
  /** Garden Mac has no key here, so it cannot read an ask. */
  "cannot-ask": { ranOut: true, asks: { canAsk: false } },
  /** Garden Mac asks to start work here. */
  "asked-here": { ranOut: true, asks: { canAsk: true, here: true } },
  /** Access there ends in 3 days and does not renew. */
  ending: { ending: true, asks: { canAsk: true } },
  /** Access there ends in 12 days, so Extend moves its end (2156). */
  aging: { aging: true },
  /** The same, with the answer held until the page is told to give it. */
  "aging-held": { aging: true, held: true },
  /** The same, with Garden Mac out of reach for the change. */
  "aging-refused": { aging: true, fails: "unreachable" },
  /** The same, changed elsewhere less than a minute ago. */
  "aging-limited": { aging: true, limited: true },
  "screen-ready": { screen: "ready" },
  /** Sharing is on there, but macOS does not let Persi record the screen. */
  "screen-blocked": { screen: "blocked" },
  /** Garden Mac has not approved this device, so it does not say what its screen needs. */
  "screen-refused": { screen: "refused" },
} satisfies Record<string, Scene>;
interface Scene {
  readonly renewable?: boolean;
  readonly offline?: boolean;
  readonly additional?: boolean;
  /** This window may change access. */
  readonly manage?: boolean;
  /** Garden Mac is on this window's Persi account. */
  readonly account?: boolean;
  /** Why a change of access does not take. */
  readonly fails?: NonNullable<StudioFleetWorkers["problem"]>;
  readonly needsCode?: boolean;
  /** Garden Mac lets this machine start work there. */
  readonly allowed?: boolean;
  readonly ranOut?: boolean;
  readonly noIncoming?: boolean;
  readonly legacyExpired?: boolean;
  readonly ending?: boolean;
  /** The grant ends before a new term would, so an extension shows two ends. */
  readonly aging?: boolean;
  /** A change is answered only when `window.fixture.answer()` is called. */
  readonly held?: boolean;
  /** A change is refused by the one-minute limit. */
  readonly limited?: boolean;
  readonly asks?: {
    readonly canAsk: boolean;
    readonly state?: "waiting" | "received" | "declined";
    readonly here?: boolean;
  };
  /** What Garden Mac answers about its screen; sharing is off there when absent. */
  readonly screen?: "ready" | "blocked" | "refused";
}
const requested = new URLSearchParams(location.search).get("scene") ?? "dated";
if (!(requested in SCENES)) throw new Error(`No scene called ${requested}.`);
const scene: Scene = SCENES[requested as keyof typeof SCENES];
const manage = scene.manage !== false;

export const HERE = EnvironmentId.make("env-studio-mac");
const GARDEN = EnvironmentId.make("env-garden-mac");
const ATTIC = EnvironmentId.make("env-attic-linux");
const GARDEN_URL = "https://garden-mac.example-tailnet.ts.net";
const GARDEN_CONNECT_URL = "https://garden-7f3a.connect.example.test";
/** verify.mjs stops the page's clock at this moment. */
const NOW = Date.parse("2026-12-27T15:00:00.000Z");
const ENDS = "2027-01-26T15:00:00.000Z";
const LOST = NOW - 2 * 60 * 60_000;

/** What the page asked other machines or this server to do, in order. */
export const calls: Array<{ readonly call: string; readonly input: unknown }> = [];
const record = (call: string, input: unknown) => void calls.push({ call, input });

// ---- Machines this app is connected to ----

/** Whether a machine is on this window's Persi account. */
const onAccount = (id: EnvironmentId) => id !== GARDEN || scene.account !== false;

const pairedEntry = (
  environmentId: EnvironmentId,
  label: string,
  httpBaseUrl: string,
  /** It also has the route over Persi that a machine on the account gets. */
  onAccount: boolean,
): ConnectionCatalogEntry => {
  const connectionId = `bearer-${environmentId}`;
  return {
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
    ...(onAccount
      ? {
          alternateRoutes: [
            {
              target: new RelayConnectionTarget({ environmentId, label }),
              profile: Option.none(),
            },
          ],
        }
      : {}),
    enabled: true,
  };
};

const CONNECTED: EnvironmentConnectionPresentation = {
  phase: "connected",
  error: null,
  traceId: null,
};
const ASLEEP: EnvironmentConnectionPresentation = {
  phase: "reconnecting",
  error: "No answer.",
  traceId: null,
  lostAt: LOST,
  lastConnectedAt: LOST,
  cause: "no-service",
};
// The app notes when it last saw a machine; this device saw Garden Mac until it was lost.
if (scene.offline) recordMachinePhases([{ environmentId: GARDEN, connection: CONNECTED }], LOST);

/** The fields these screens read; a real config has many more. */
const configOf = (
  environmentId: EnvironmentId,
  label: string,
  os: "darwin" | "linux",
  machine: EnvironmentMachineKind,
) =>
  ({
    environment: {
      environmentId,
      label,
      platform: { os, arch: "arm64", machine },
      serverVersion: "1.2.6",
      capabilities: {
        screenShare: true,
        studioFleetRemove: true,
        fleetAccountJoinWorkers: true,
        machineProvision: true,
      },
    },
    settings: { machineNicknames: {} },
    directEndpoints: [],
    providers: [],
  }) as unknown as ServerConfig;

interface Machine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entry: ConnectionCatalogEntry;
  readonly connection: EnvironmentConnectionPresentation;
  /** Kept while a machine is offline, as the app keeps the last one it read. */
  readonly serverConfig: ServerConfig;
}
const machines: ReadonlyArray<Machine> = [
  {
    environmentId: HERE,
    label: "Studio Mac",
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: HERE,
        label: "Studio Mac",
        httpBaseUrl: "http://127.0.0.1:8319",
        wsBaseUrl: "ws://127.0.0.1:8319",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: CONNECTED,
    serverConfig: configOf(HERE, "Studio Mac", "darwin", "desktop"),
  },
  {
    environmentId: GARDEN,
    label: "Garden Mac",
    entry: pairedEntry(GARDEN, "Garden Mac", GARDEN_URL, onAccount(GARDEN)),
    connection: scene.offline ? ASLEEP : CONNECTED,
    serverConfig: configOf(GARDEN, "Garden Mac", "darwin", "laptop"),
  },
  ...(scene.additional
    ? [
        {
          environmentId: ATTIC,
          label: "Attic Linux",
          entry: pairedEntry(
            ATTIC,
            "Attic Linux",
            "https://attic-linux.example-tailnet.ts.net",
            true,
          ),
          connection: CONNECTED,
          serverConfig: configOf(ATTIC, "Attic Linux", "linux", "linux"),
        },
      ]
    : []),
];
const environments = machines.map((machine) => ({
  ...machine,
  displayUrl: null,
  relayManaged: false,
}));
/** As ConnectionsSettings lists them: every machine but this one. */
export const savedMachineIds = machines
  .map((machine) => machine.environmentId)
  .filter((id) => id !== HERE);

const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
const configs = new Map(machines.map((machine) => [machine.environmentId, machine.serverConfig]));
const ENVIRONMENTS = {
  isReady: true,
  networkStatus: "online",
  environments,
  presentationById: byId,
};
export const useEnvironments = () => ENVIRONMENTS;
export const useEnvironment = (id: EnvironmentId | null) =>
  id === null ? null : (byId.get(id) ?? null);
export const usePrimaryEnvironment = () => byId.get(HERE)!;
export const usePrimaryEnvironmentId = () => HERE;
export const useServerConfigs = () => configs;

/** The machines on this window's Persi account. */
const DISCOVERY = {
  environments: new Map(
    machines
      .filter((machine) => onAccount(machine.environmentId))
      .map((machine) => [
        machine.environmentId,
        {
          environment: { environmentId: machine.environmentId, label: machine.label },
          availability: machine.connection.phase === "connected" ? "online" : "offline",
        },
      ]),
  ),
  refreshing: false,
  offline: false,
  error: Option.none(),
};
export const useRelayEnvironmentDiscovery = () => DISCOVERY;

/** A command or atom nobody expected still has a name, so `calls` can say which it was. */
const named = <T extends object>(known: T, prefix: string): T =>
  new Proxy(known, {
    get: (target, key) =>
      key in target ? Reflect.get(target, key) : { label: `${prefix}.${String(key)}` },
  });
export const environmentCatalog = named(
  {
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map(machines.map((machine) => [machine.environmentId, machine.entry])),
    }).pipe(Atom.keepAlive),
    networkStatusValueAtom: Atom.make("online").pipe(Atom.keepAlive),
  },
  "environmentCatalog",
);
export const environmentServerConfigsAtom = Atom.make(configs).pipe(Atom.keepAlive);
const configAtoms = Atom.family((id: EnvironmentId) =>
  Atom.make(configs.get(id) ?? null).pipe(Atom.keepAlive),
);
export const serverEnvironment = named({ configValueAtom: configAtoms }, "serverEnvironment");

/** Every scope, except changing access in the scene without it. */
const allowed = (scope: AuthEnvironmentScope) => manage || scope !== AuthAccessWriteScope;
export const useEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
  id !== null &&
  allowed(scope) &&
  !(scene.legacyExpired && id === GARDEN && scope === AuthAccessWriteScope);
export const readEnvironmentScope = useEnvironmentScope;
export const useEnvironmentsWithScope = (
  ids: ReadonlyArray<EnvironmentId>,
  scope: AuthEnvironmentScope,
) => (allowed(scope) ? ids : []);

export const useAtomCommand =
  (command: { readonly label?: string } | undefined) => async (input: unknown) => {
    record(command?.label ?? "command", input);
    return { _tag: "Success" as const, value: { entries: [] } };
  };

// ---- This machine's list and its grants, changed by the page's own calls ----

const hardware = (cpuModel: string, cpuCores: number, memoryGiB: number, machineKind: string) => ({
  cpuCores,
  memoryGiB,
  arch: "arm64" as const,
  cpuModel,
  machineKind,
  observedAt: "2026-12-27T14:59:00.000Z",
});
const ALLOWED: StudioFleetWorkers = {
  status: "allowed",
  access: "full-access",
  expiresAt: scene.aging ? new Date(NOW + 12 * 24 * 60 * 60_000).toISOString() : ENDS,
  renewable: scene.renewable === true,
  problem: null,
};
const NOT_ALLOWED: StudioFleetWorkers = {
  status: "not_allowed",
  access: null,
  expiresAt: null,
  renewable: false,
  problem: null,
};
const RAN_OUT: StudioFleetWorkers = {
  ...ALLOWED,
  status: "expired",
  expiresAt: "2026-12-27T08:20:00.000Z",
  problem: "pairing_unavailable",
};
const ENDING: StudioFleetWorkers = {
  ...ALLOWED,
  status: "expiring",
  expiresAt: "2026-12-30T15:00:00.000Z",
};
const garden: StudioFleetMachine = {
  id: "garden-mac",
  label: "Garden Mac",
  environmentId: GARDEN,
  url: GARDEN_URL,
  connectUrl: GARDEN_CONNECT_URL,
  ...(scene.offline ? {} : { transport: "connect" as const, managementBinding: "proof" as const }),
  status: scene.offline ? "unreachable" : "reachable",
  pairingConfigured: scene.needsCode !== true,
  machineName: "Garden MacBook Pro",
  workers: scene.ranOut
    ? RAN_OUT
    : scene.ending
      ? ENDING
      : scene.allowed === false
        ? NOT_ALLOWED
        : ALLOWED,
  hardware: hardware("Apple M4 Pro", 14, 48, "laptop"),
};
const grantToGarden: StudioWorkGrant = {
  coordinatorEnvironmentId: GARDEN,
  machineLabel: "Garden Mac",
  projects: { kind: "all" },
  accounts: { kind: "all" },
  owner: "self",
  hopLimit: 2,
  runtimeCap: scene.legacyExpired ? "auto" : "full-access",
  expiresAt: null,
  endsAt: null,
  status: scene.ranOut || scene.legacyExpired ? "expired" : "active",
  revokedAt: null,
  interruptAt: null,
  runningThreads: 0,
  legacy: false,
  routines: true,
  kind: "own",
  renews: scene.ranOut !== true,
};

/** One value the page reads and its calls change. */
function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  const read = () => value;
  return {
    read,
    set: (next: T) => {
      value = next;
      for (const listener of listeners) listener();
    },
    use: () =>
      useSyncExternalStore((listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      }, read),
  };
}
const askSent = (state: "waiting" | "received" | "declined") => ({
  environmentId: GARDEN,
  askedAt: "2026-12-27T14:59:00.000Z",
  state,
  askAgainAt: state === "declined" ? "2026-12-27T15:59:00.000Z" : null,
});
const fleet = store<StudioFleetSnapshot>({
  configured: true,
  connectPermission: "access:write",
  observedAt: "2026-12-27T14:59:30.000Z",
  listener: "network",
  machines: [garden],
  ...(scene.asks
    ? {
        workerAsks: {
          canAsk: scene.asks.canAsk ? [GARDEN] : [],
          sent: scene.asks.state ? [askSent(scene.asks.state)] : [],
          received: scene.asks.here
            ? [
                {
                  environmentId: GARDEN,
                  id: "ask-garden-1",
                  receivedAt: "2026-12-27T14:58:00.000Z",
                },
              ]
            : [],
        },
      }
    : {}),
  localHardware: hardware("Apple M4 Max", 16, 64, "desktop"),
});
const grants = store<StudioWorkGrantsSnapshot>({
  grants: scene.noIncoming ? [] : [grantToGarden],
  durations: true,
  projects: [],
  accounts: [],
});

const refresh = () => record("refresh", null);
export const usePrimaryFleetSnapshot = (id: EnvironmentId | null) => {
  const snapshot = fleet.use();
  return id === HERE ? snapshot : null;
};
/** Only this machine's list is known; the list Garden Mac keeps is not. */
export const useStudioFleet = (id: EnvironmentId) => ({
  snapshot: usePrimaryFleetSnapshot(id),
  loading: false,
  failed: false,
  refresh,
});
export const useMachineWorkGrants = () => ({
  snapshot: grants.use(),
  loading: false,
  failed: false,
  refresh,
});

export const readStudioFleetSnapshot = () => fleet.read();

const answered = () => new Promise((done) => setTimeout(done, 100));
/** Answers a held change waits for; `answerHeld` gives them. */
const held: Array<() => void> = [];
export const answerHeld = () => {
  for (const answer of held.splice(0)) answer();
};
const setWorkers = (id: string, workers: StudioFleetWorkers) => {
  const now = fleet.read();
  fleet.set({
    ...now,
    machines: now.machines.map((machine) =>
      machine.id === id ? { ...machine, workers } : machine,
    ),
  });
  return workers;
};
export async function allowStudioFleetWorkers(
  _environmentId: EnvironmentId,
  input: StudioFleetWorkersAllowInput,
): Promise<StudioFleetWorkersResult> {
  record("allowWorkers", input);
  await answered();
  if (scene.held) await new Promise<void>((answer) => held.push(answer));
  if (scene.limited)
    throw new Error("Wait a minute before allowing workers on this machine again.");
  // As a server answers it: the grant in force, with why nothing changed beside it.
  if (scene.fails)
    return {
      id: input.id,
      workers: setWorkers(input.id, { ...ALLOWED, problem: scene.fails }),
    };
  return {
    id: input.id,
    workers: setWorkers(input.id, {
      status: "allowed",
      access: input.access,
      // As a server answers it: a new 30-day term from the press, whatever was left.
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString(),
      renewable: scene.renewable === true,
      problem: null,
    }),
  };
}
/** The ask is left here at once; Garden Mac reads it within a minute. */
export async function askMachineToAllow(_here: EnvironmentId, target: EnvironmentId) {
  record("askMachine", { target });
  await answered();
  const now = fleet.read();
  fleet.set({
    ...now,
    workerAsks: { canAsk: [GARDEN], received: [], sent: [askSent("waiting")] },
  });
}
export async function declineMachineAsk(
  _here: EnvironmentId,
  coordinator: EnvironmentId,
  id: string,
) {
  record("declineAsk", { coordinator, id });
  await answered();
}
export async function allowIncomingStudioFleetWorkers(
  _here: EnvironmentId,
  id: string,
  access: StudioFleetWorkers["access"],
): Promise<StudioFleetWorkersResult> {
  record("allowIncoming", { id, access });
  await answered();
  grants.set({
    ...grants.read(),
    grants: [{ ...grantToGarden, status: "active", renews: true, runtimeCap: access }],
  });
  return { id, workers: { ...ALLOWED, access } };
}
export async function stopStudioFleetWorkers(
  _environmentId: EnvironmentId,
  id: string,
): Promise<StudioFleetWorkersResult> {
  record("stopWorkers", { id });
  await answered();
  return {
    id,
    workers: setWorkers(id, NOT_ALLOWED),
  };
}
export async function removeStudioFleetMachine(_environmentId: EnvironmentId, id: string) {
  record("removeMachine", { id });
  await answered();
  const now = fleet.read();
  fleet.set({ ...now, machines: now.machines.filter((machine) => machine.id !== id) });
  return { id, workerAccess: "revoked" as const, managementToken: "revoked" as const };
}
export async function changeMachineWorkGrant(
  _environmentId: EnvironmentId,
  change: { readonly action: "update" | "revoke" | "restore"; readonly input: unknown },
): Promise<StudioWorkGrant> {
  record("changeGrant", change);
  await answered();
  const next: StudioWorkGrant =
    change.action === "revoke"
      ? { ...grantToGarden, status: "revoked", revokedAt: new Date(Date.now()).toISOString() }
      : grantToGarden;
  grants.set({ ...grants.read(), grants: [next] });
  return next;
}

// ---- Projects and sign-ins ----

const project = (environmentId: EnvironmentId, id: string, title: string) => ({
  environmentId,
  id,
  title,
  workspaceRoot: `/Users/ana/Projects/${title.toLowerCase().replaceAll(" ", "-")}`,
});
const PROJECTS = [
  project(GARDEN, "p-seeds", "Seed catalog"),
  project(GARDEN, "p-paths", "Garden paths"),
  project(HERE, "p-frames", "Picture frames"),
  ...(scene.additional ? [project(ATTIC, "p-backups", "Backups")] : []),
];
export const useProjects = () => PROJECTS;
const NO_THREADS: ReadonlyArray<never> = [];
export const useThreadShells = () => NO_THREADS;

const signIn = (key: string, label: string, identity: string, sharedWith: string[] = []) => ({
  key,
  label,
  identity,
  sharedWith,
});
const HOST_BLOCKS = [
  {
    environmentId: GARDEN,
    providers: [
      signIn("claude", "Claude", "ana@example.test", ["Studio Mac"]),
      signIn("codex", "Codex", "ana@example.test"),
      signIn("cursor", "Cursor", "ana.work@example.test"),
    ],
  },
  { environmentId: HERE, providers: [signIn("claude", "Claude", "ana@example.test")] },
  { environmentId: ATTIC, providers: [signIn("codex", "Codex", "attic@example.test")] },
];
export const useHostLimitBlocks = () => HOST_BLOCKS;

// ---- Screen sharing ----

const OFF: MachineReadinessAnswer = {
  app: "attached",
  supported: true,
  enabled: false,
  readiness: {
    screenRecording: true,
    control: null,
    controlList: "accessibility",
    controlWasAllowed: false,
  },
};
const BLOCKED: MachineReadinessAnswer = {
  ...OFF,
  enabled: true,
  readiness: { ...OFF.readiness!, screenRecording: false },
};
const READY: MachineReadinessAnswer = {
  app: "attached",
  supported: true,
  enabled: true,
  platform: "linux",
  readiness: {
    screenRecording: true,
    control: null,
    controlList: "",
    controlWasAllowed: false,
    platform: "linux",
  },
};
export const readMachineReadiness = async (id: EnvironmentId): Promise<MachineReadinessAnswer> => {
  record("readReadiness", { id });
  if (id !== GARDEN || scene.screen === "ready") return READY;
  if (scene.screen === "refused") return "refused";
  if (scene.screen === "blocked") return BLOCKED;
  return scene.offline ? "unreachable" : OFF;
};
export const askMachineToSetUp = async (id: EnvironmentId): Promise<AskSetupAnswer | null> => {
  record("askSetup", { id });
  await answered();
  return { asked: true, delivery: "queued" };
};
export const readStoredBrowserDpopKey = () => Effect.succeed(null);

// ---- The terminal ----

/** The app's terminal draws a real shell; here only that it is on the page matters. */
export const TerminalViewport = ({ terminalLabel }: { readonly terminalLabel: string }) => (
  <pre className="p-3 text-xs">{terminalLabel}</pre>
);

// ---- Around the page ----

const NO_SIBLINGS: ReadonlyMap<string, string> = new Map();
export const sameComputerAccountsAtom = Atom.make(NO_SIBLINGS).pipe(Atom.keepAlive);
export const useSameComputerAccounts = () => NO_SIBLINGS;
/** A build with Persi accounts, as the released app is. */
export const hasCloudPublicConfig = () => true;
/** Signed in to Persi in this window. */
export const useAuth = () => ({ isLoaded: true, isSignedIn: true });
export const useClerk = () => ({});
/** Settings search is not used here; the nav itself is the app's. */
export const useAvailableSettingsSearchItems = (): ReadonlyArray<never> => [];
