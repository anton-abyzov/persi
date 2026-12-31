// Stand-ins for what Settings > Machines > Storage reads and calls (2102). `?freed=` picks what
// the server sent about cleanup over the last 30 days; `run` is a "Clean up now" that returned a
// newer total than the measurement. The machine and its folders are invented.
// Nothing talks to a server.
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerConfig,
  type ServerSettings,
  type StorageCleanupFreed,
} from "@specweave-studio/contracts";

/** What verify.mjs opens, one page each. */
export const FREED_SCENES = {
  /** Five items, one of them unmeasured: a lower bound. */
  some: {
    days: 30,
    apparentBytes: 7_300_000_000,
    removed: 5,
    unmeasured: 1,
    rules: [
      { rule: "idle-dependencies", apparentBytes: 6_100_000_000, removed: 3, unmeasured: 0 },
      { rule: "checks-copy", apparentBytes: 1_200_000_000, removed: 2, unmeasured: 1 },
    ],
  },
  nothing: { days: 30, apparentBytes: 0, removed: 0, unmeasured: 0, rules: [] },
  /** An older server: no freed total at all. */
  absent: undefined,
  /** The measurement says nothing; a "Clean up now" since then returned `RUN_FREED`. */
  run: { days: 30, apparentBytes: 0, removed: 0, unmeasured: 0, rules: [] },
} satisfies Record<string, StorageCleanupFreed | undefined>;
const requested = new URLSearchParams(location.search).get("freed") ?? "some";
if (!(requested in FREED_SCENES)) throw new Error(`No freed scene called ${requested}.`);
const freed: StorageCleanupFreed | undefined = FREED_SCENES[requested as keyof typeof FREED_SCENES];

/** What the `run` scene's "Clean up now" returned. */
export const RUN_FREED: StorageCleanupFreed | null =
  requested === "run"
    ? {
        days: 30,
        apparentBytes: 12_000_000_000,
        removed: 2,
        unmeasured: 0,
        rules: [
          { rule: "finished-worktree", apparentBytes: 12_000_000_000, removed: 2, unmeasured: 0 },
        ],
      }
    : null;
export const MEASURED_AT = "2026-12-28T09:40:00.000Z";

export const HERE = EnvironmentId.make("env-studio-mac");
/** What the page asked this server to change, in order. */
export const calls: Array<{ readonly call: string; readonly input: unknown }> = [];

const settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
const serverConfig = {
  environment: {
    environmentId: HERE,
    label: "Studio Mac",
    platform: { os: "darwin", arch: "arm64", machine: "laptop" },
    serverVersion: "1.2.6",
    capabilities: {
      storageCleanup: true,
      storageCleanupPlan: true,
      storageReclaim: true,
      threadHistoryRetention: true,
      threadHistoryHorizon: true,
      cleanOldAppVersions: true,
    },
  },
  settings,
  directEndpoints: [],
  providers: [],
  storage: {
    level: "ok",
    freeBytes: 182_000_000_000,
    totalBytes: 994_000_000_000,
    checkedAt: "2026-12-28T10:00:00.000Z",
    homeUsage: {
      level: "ok",
      path: "/Users/someone/.app-data",
      totalBytes: 96_400_000_000,
      warnAboveBytes: 200_000_000_000,
      parts: [
        { key: "worktrees", bytes: 61_000_000_000 },
        { key: "database", bytes: 9_800_000_000 },
        { key: "scratch", bytes: 14_200_000_000 },
        { key: "other", bytes: 11_400_000_000 },
      ],
      worktreeCount: 23,
      complete: true,
      checkedAt: MEASURED_AT,
      ...(freed === undefined ? {} : { cleanupFreed: freed }),
    },
  },
} as unknown as ServerConfig;

const environment = {
  environmentId: HERE,
  label: "Studio Mac",
  serverConfig,
  connection: { phase: "connected" },
  displayUrl: null,
  relayManaged: false,
};
const target = { environmentId: HERE, settings, sources: {} };
const SCOPE = {
  scope: { kind: "environment", environmentIds: [HERE] },
  groups: [],
  search: {},
  environment,
  environments: [environment],
  connectedEnvironments: [environment],
  targets: [target],
  target,
  singleEnvironment: true,
  selectScope: () => undefined,
};
export const useSettingsScope = () => SCOPE as never;
export const useOptionalSettingsScope = () => SCOPE as never;

export const useScopedSettings = () => settings as never;
export const useScopedSettingsMixed = () => false;
export const useScopedSettingsWriteAllowed = () => true;
export const useUpdateScopedSettings = () => (patch: unknown) =>
  void calls.push({ call: "updateSettings", input: patch });
export const useClearScopedSettings = () => (keys: unknown) =>
  void calls.push({ call: "clearSettings", input: keys });
export const useClearProjectOverrides = () => () => undefined;
export const usePrimarySettingsAvailable = () => true;

export const useCleanOldAppVersions = () => ({
  isPending: () => false,
  clean: async (id: unknown) => void calls.push({ call: "cleanOldAppVersions", input: id }),
});

const ENVIRONMENTS = {
  isReady: true,
  networkStatus: "online",
  environments: [environment],
  presentationById: new Map([[HERE, environment]]),
};
export const useEnvironments = () => ENVIRONMENTS;
export const useEnvironment = (id: EnvironmentId | null) => (id === HERE ? environment : null);
export const usePrimaryEnvironment = () => environment;
export const usePrimaryEnvironmentId = () => HERE;

export const useEnvironmentScope = (id: EnvironmentId | null) => id !== null;
export const readEnvironmentScope = useEnvironmentScope;
export const useEnvironmentsWithScope = (environments: ReadonlyArray<{ environmentId: string }>) =>
  new Set(environments.map((entry) => entry.environmentId));
