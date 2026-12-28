// Stand-ins for machines, projects, discovery results, sync status and commands (1543).
// All UI components (AddToMachineDialog, AddToMachineCopies, ExistingProjectCopy,
// ProjectOrchestratorSwitcher) and pure state derivation (projectCopiesState.ts) are the real app code.
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectCopiesDiscoverResult,
  ProjectCopyCandidate,
  ProjectId,
} from "@specweave-studio/contracts";
import type { ComponentProps, ReactNode } from "react";

import type { MachineSyncStatus } from "../../src/studio/machineRowState";
import {
  projectCopiesDiscoveryKey,
  writeProjectCopiesDiscovery,
} from "../../src/studio/projectCopiesState";

type FixtureProject = EnvironmentProject & { readonly workspaceRoot: string };

export const VIEWS = [
  "same-commit-external",
  "linked-clean",
  "linked-dirty",
  "different-commits",
  "several-candidates",
  "occupied-unrelated",
  "no-remote",
  "partial-umbrella",
  "old-machine",
  "offline-machine",
  "permission-denied",
  "drift-and-retry",
  "machine-menu",
] as const;
export type View = (typeof VIEWS)[number];

const asked = new URLSearchParams(location.search).get("view") ?? VIEWS[0];
if (!VIEWS.some((name) => name === asked)) throw new Error(`Unknown view: ${asked}`);
export const view = asked as View;

export const REMOTE_URL = "https://github.com/acme/fortnite-3js.git";
const COMMIT_MAIN = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMIT_OTHER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const LOGICAL_ID = "logical:fortnite-3js";

function makeProject(
  environmentId: string,
  id: string,
  title: string,
  workspaceRoot: string,
  opts: {
    readonly repository?: boolean;
    readonly logicalId?: string;
    readonly members?: ReadonlyArray<{
      readonly environmentId: string;
      readonly projectId: string;
    }>;
  } = {},
): FixtureProject {
  const logicalId = opts.logicalId ?? `logical:${environmentId}:${id}`;
  const members = (opts.members ?? [{ environmentId, projectId: id }]).map((m) => ({
    ...m,
    coordinatorThreadId: `coord:${m.projectId}`,
  }));
  return {
    environmentId,
    id,
    title,
    workspaceRoot,
    repositoryIdentity:
      opts.repository === false
        ? null
        : {
            canonicalKey: "github.com/acme/fortnite-3js",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: REMOTE_URL },
            rootPath: workspaceRoot,
          },
    workspaceSettings: {
      logicalProject: {
        id: logicalId,
        title,
        coordinatorId: `coord:${id}`,
        members,
      },
    },
  } as unknown as FixtureProject;
}

const linkedMembers = [
  { environmentId: "m4", projectId: "app-m4" },
  { environmentId: "mini", projectId: "app-mini" },
];

const isLinkedView = view === "linked-clean" || view === "linked-dirty" || view === "machine-menu";

export const source: FixtureProject = makeProject(
  "m4",
  "app-m4",
  "Fortnite 3JS",
  "/Users/anton/Projects/github/fortnite-3js",
  {
    repository: view !== "no-remote",
    logicalId: LOGICAL_ID,
    members: isLinkedView ? linkedMembers : [{ environmentId: "m4", projectId: "app-m4" }],
  },
);

const linkedMiniProject = makeProject(
  "mini",
  "app-mini",
  "Fortnite 3JS",
  "/srv/work/github/fortnite-3js",
  {
    logicalId: LOGICAL_ID,
    members: linkedMembers,
  },
);

export const projects: ReadonlyArray<FixtureProject> = isLinkedView
  ? [source, linkedMiniProject]
  : [source];

function makeMachine(
  environmentId: string,
  label: string,
  opts: {
    readonly thisMachine?: boolean;
    readonly connected?: boolean;
    readonly supportsCopies?: boolean;
    readonly hardware?: string;
  } = {},
) {
  return {
    environmentId,
    label,
    entry: { thisMachine: opts.thisMachine === true },
    connection: {
      phase: opts.connected === false ? "disconnected" : "connected",
      error: opts.connected === false ? "Offline" : null,
    },
    serverConfig:
      opts.connected === false
        ? null
        : {
            suggestedProjectsRoot: "/home/anton/Projects",
            environment: {
              platform: {
                os: environmentId === "m4" ? "darwin" : "linux",
                arch: environmentId === "m4" ? "arm64" : "x64",
                machine: opts.hardware ?? (environmentId === "m4" ? "mac-studio" : "linux"),
              },
              capabilities: {
                cloneDestinationChecks: true,
                projectCloneTracking: true,
                projectLink: true,
                equalCoordinators: true,
                projectCopiesDiscovery: opts.supportsCopies !== false,
              },
            },
          },
  };
}

const environments =
  view === "machine-menu"
    ? [
        makeMachine("m4", "M4", { thisMachine: true }),
        makeMachine("mini", "Mini", { connected: true }),
        makeMachine("nuc", "Ubuntu NUC", { connected: true }),
      ]
    : [
        makeMachine("m4", "M4", { thisMachine: true }),
        makeMachine("mini", "Mini", {
          connected: view !== "offline-machine",
          supportsCopies: true,
        }),
      ];

const everyMachine: ReadonlySet<string> = new Set(environments.map((item) => item.environmentId));

// Pre-populate passive cache ONLY for machine-menu (never runs discovery on open).
if (view === "machine-menu") {
  writeProjectCopiesDiscovery(
    projectCopiesDiscoveryKey("m4" as EnvironmentId, "app-m4" as ProjectId, "nuc" as EnvironmentId),
    {
      result: {
        checkedRoots: ["/srv/work/github"],
        candidates: [
          {
            canonicalPath: "/srv/work/github/team/fortnite-3js-copy",
            registration: "unregistered",
            repositoryKey: "github.com/acme/fortnite-3js",
            projectRelativePath: "",
            confidence: "exact",
            isLinkedWorktree: false,
            checkedAt: "2026-12-27T12:00:00.000Z",
            revision: "rev-nuc-1",
            repositories: [{ path: ".", branch: "main", head: COMMIT_MAIN, clean: true }],
            scanLimited: false,
            inspectionHandle: "handle-nuc-1",
          },
        ],
        suggestedPath: { path: "/srv/work/github/fortnite-3js", status: "missing" },
        complete: true,
        limitedBy: null,
        entriesChecked: 24,
        readMs: 18,
        checkedAt: "2026-12-27T12:00:00.000Z",
        identitySupported: true,
      },
      checkedAt: Date.now(),
    },
  );
}

const sourceSyncStatus: MachineSyncStatus = {
  repositories: [{ path: ".", branch: "main", head: COMMIT_MAIN, clean: true, uncommitted: 0 }],
  scanLimited: false,
};

const destLinkedStatus: MachineSyncStatus =
  view === "linked-dirty"
    ? {
        repositories: [
          { path: ".", branch: "main", head: COMMIT_MAIN, clean: false, uncommitted: 4 },
        ],
        scanLimited: false,
      }
    : {
        repositories: [
          { path: ".", branch: "main", head: COMMIT_MAIN, clean: true, uncommitted: 0 },
        ],
        scanLimited: false,
      };

const syncStatuses = new Map<string, MachineSyncStatus>([
  ["m4:app-m4", sourceSyncStatus],
  ["mini:app-mini", destLinkedStatus],
]);

let discoverCalls = 0;
let driftAttempts = 0;
let linkAttempts = 0;
const syncBodyCounters = () => {
  document.body.dataset.discoverCalls = String(discoverCalls);
  document.body.dataset.driftAttempts = String(driftAttempts);
  document.body.dataset.linkAttempts = String(linkAttempts);
};
syncBodyCounters();

function candidate(overrides: Partial<ProjectCopyCandidate> = {}): ProjectCopyCandidate {
  return {
    canonicalPath: "/srv/work/github/alt-checkouts/team-alpha/fortnite-3js-existing",
    registration: "unregistered",
    repositoryKey: "github.com/acme/fortnite-3js",
    projectRelativePath: "",
    confidence: "exact",
    isLinkedWorktree: false,
    checkedAt: "2026-12-27T12:00:00.000Z",
    revision: "rev-1",
    repositories: [{ path: ".", branch: "main", head: COMMIT_MAIN, clean: true, uncommitted: 0 }],
    scanLimited: false,
    inspectionHandle: "handle-exact-1",
    ...overrides,
  };
}

function discoveryForView(): ProjectCopiesDiscoverResult {
  const base: ProjectCopiesDiscoverResult = {
    checkedRoots: ["/srv/work/github", "/home/anton/Projects"],
    candidates: [],
    suggestedPath: { path: "/home/anton/Projects/fortnite-3js", status: "missing" },
    complete: true,
    limitedBy: null,
    entriesChecked: 42,
    readMs: 25,
    checkedAt: "2026-12-27T12:00:00.000Z",
    identitySupported: true,
  };
  switch (view) {
    case "same-commit-external":
      return {
        ...base,
        candidates: [candidate()],
      };
    case "linked-clean":
      return {
        ...base,
        candidates: [
          candidate({
            canonicalPath: "/srv/work/github/fortnite-3js",
            registration: "linked",
            projectId: "app-mini" as ProjectId,
            projectTitle: "Fortnite 3JS",
            logicalProjectId: LOGICAL_ID,
            confidence: "linked",
            inspectionHandle: null,
          }),
        ],
      };
    case "linked-dirty":
      return {
        ...base,
        candidates: [
          candidate({
            canonicalPath: "/srv/work/github/fortnite-3js",
            registration: "linked",
            projectId: "app-mini" as ProjectId,
            projectTitle: "Fortnite 3JS",
            logicalProjectId: LOGICAL_ID,
            confidence: "linked",
            inspectionHandle: null,
            repositories: [
              { path: ".", branch: "main", head: COMMIT_MAIN, clean: false, uncommitted: 4 },
            ],
          }),
        ],
      };
    case "different-commits":
      return {
        ...base,
        candidates: [
          candidate({
            canonicalPath: "/srv/work/github/feature-work/fortnite-3js",
            repositories: [
              {
                path: ".",
                branch: "feat/physics-tuning",
                head: COMMIT_OTHER,
                clean: false,
                uncommitted: 2,
                ahead: 3,
                behind: 1,
              },
            ],
          }),
        ],
      };
    case "several-candidates":
      return {
        ...base,
        candidates: [
          candidate({
            canonicalPath: "/srv/work/github/main-copy/fortnite-3js",
            inspectionHandle: "handle-a",
          }),
          candidate({
            canonicalPath: "/srv/work/github/worktrees/fortnite-3js-wt-shader-pass",
            isLinkedWorktree: true,
            inspectionHandle: "handle-wt",
            repositories: [
              { path: ".", branch: "wt/shader-pass", head: COMMIT_OTHER, clean: true },
            ],
          }),
        ],
      };
    case "occupied-unrelated":
      return {
        ...base,
        candidates: [],
        suggestedPath: {
          path: "/home/anton/Projects/fortnite-3js",
          status: "occupied-unrelated",
          occupiedRepositoryKey: "github.com/other/unrelated-app",
          reason: "That folder holds another repository (github.com/other/unrelated-app).",
        },
      };
    case "no-remote":
      return {
        ...base,
        identitySupported: false,
        candidates: [],
      };
    case "partial-umbrella":
      return {
        ...base,
        checkedRoots: ["/srv/work/github/specweave-umb", "/home/anton/Projects"],
        candidates: [],
        complete: false,
        limitedBy: "entries",
        entriesChecked: 5000,
      };
    case "drift-and-retry":
      return {
        ...base,
        candidates: [
          candidate({
            canonicalPath: "/srv/work/github/fortnite-3js-drift",
            revision: driftAttempts > 0 ? "rev-2-refreshed" : "rev-1-stale",
            inspectionHandle: driftAttempts > 0 ? "handle-fresh-2" : "handle-stale-1",
          }),
        ],
      };
    default:
      return base;
  }
}

// state/entities
export const useProjects = () => projects;
export const readProjects = () => projects;
export const useServerConfigs = () => new Map();
export const useEnvironmentShellLive = () => true;
export const waitForProject = async () => ({});

// state/environments, settings/useNamedEnvironments
const environmentList = { environments };
export const useEnvironments = () => environmentList;
export const useNamedEnvironments = () => environmentList;
export const useEnvironment = (id: string) =>
  environments.find((item) => item.environmentId === id) ?? null;
export const usePrimaryEnvironmentId = () => "m4";
export const useRelayEnvironmentDiscovery = () => ({
  environments: new Map(),
  refreshing: false,
});

// state/session
export const useEnvironmentsWithScope = () => everyMachine;
export const readEnvironmentScope = () => true;
export const useEnvironmentScopeAccess = () => "granted";
export const readEnvironmentScopeAccess = () => "granted";

// studio/projectSync
export const syncMachineKey = (
  machineOrEnv: { readonly environmentId: string; readonly projectId: string } | string,
  projectId?: string,
) =>
  typeof machineOrEnv === "string"
    ? `${machineOrEnv}:${projectId ?? ""}`
    : `${machineOrEnv.environmentId}:${machineOrEnv.projectId}`;
const syncStatusReads = new Map(
  [...syncStatuses.entries()].map(([key, status]) => [
    key,
    { kind: "status" as const, status, at: Date.now() },
  ]),
);
const readSyncStatus = (key: string) => syncStatusReads.get(key);
export const useSyncStatusReads = () => readSyncStatus;
export const refreshSyncStatus = async () => undefined;
export const useProjectSyncStatuses = () => (key: string) => syncStatuses.get(key) ?? null;
export const readProjectSyncStatus = (key: string) => syncStatuses.get(key) ?? null;
export const forgetSyncStatus = () => undefined;

// Commands
const names = (prefix: string) =>
  new Proxy({}, { get: (_target, name) => `${prefix}.${String(name)}` });
export const sourceControlEnvironment = names("sourceControl");
export const environmentCatalog = names("catalog");
export const machineHandoff = names("handoff");
export const projectLink = names("projectLink");

export const linkCopyAsWorkers = async () => {
  if (view === "drift-and-retry") {
    linkAttempts += 1;
    syncBodyCounters();
    if (linkAttempts === 1) {
      return { status: "review" as const, reason: "Mini timed out while saving the link." };
    }
    document.body.dataset.linkedRetryOk = "true";
    return { status: "linked" as const };
  }
  return { status: "linked" as const };
};
export const unlinkUndoneCopy = async () => undefined;
export const sameRepositoryPlaceKey = () => null;
export const sameRepositoryLinkOffers = () => [];

function handleCommand(label: string) {
  return async () => {
    if (label === "projectCopies.discover" || label === "project-copies:discover") {
      discoverCalls += 1;
      syncBodyCounters();
      if (view === "permission-denied") {
        return {
          _tag: "Failure" as const,
          error: {
            _tag: "EnvironmentAuthorizationError",
            message: "This window does not have permission to inspect folders on Mini.",
          },
        };
      }
      if (view === "old-machine") {
        return {
          _tag: "Failure" as const,
          error: new Error("Unknown request tag: projectCopies.discover"),
        };
      }
      if (view === "offline-machine") {
        return {
          _tag: "Failure" as const,
          error: {
            _tag: "EnvironmentRpcUnavailableError",
            message: "Mini is offline or disconnected.",
          },
        };
      }
      return { _tag: "Success" as const, value: discoveryForView() };
    }
    if (label === "projectCopies.adopt" || label === "project-copies:adopt") {
      if (view === "drift-and-retry") {
        driftAttempts += 1;
        syncBodyCounters();
        if (driftAttempts === 1) {
          return {
            _tag: "Failure" as const,
            error: {
              _tag: "ProjectCopiesError",
              code: "drifted",
              message:
                "This folder changed since it was checked. Review the updated status before using it.",
            },
          };
        }
        return {
          _tag: "Success" as const,
          value: {
            projectId: "adopted-mini-1" as ProjectId,
            canonicalPath: "/srv/work/github/fortnite-3js-drift",
            created: true,
            idempotentRetry: false,
            repositories: [{ path: ".", branch: "main", head: COMMIT_MAIN, clean: true }],
          },
        };
      }
      document.body.dataset.adoptedOk = "true";
      return {
        _tag: "Success" as const,
        value: {
          projectId: "adopted-mini-1" as ProjectId,
          canonicalPath: "/srv/work/github/alt-checkouts/team-alpha/fortnite-3js-existing",
          created: true,
          idempotentRetry: false,
          repositories: [{ path: ".", branch: "main", head: COMMIT_MAIN, clean: true }],
        },
      };
    }
    if (label === "sourceControl.checkRemoteAccess") {
      return { _tag: "Success" as const, value: { status: "ok", detail: null } };
    }
    if (label === "sourceControl.inspectDestination") {
      if (view === "occupied-unrelated") {
        return {
          _tag: "Success" as const,
          value: {
            path: "/home/anton/Projects/fortnite-3js",
            state: "repository",
            originKey: "github.com/other/unrelated-app",
            sameRepository: false,
            checkedOut: true,
          },
        };
      }
      return {
        _tag: "Success" as const,
        value: {
          path: "/home/anton/Projects/fortnite-3js",
          state: "missing",
          sameRepository: false,
        },
      };
    }
    if (label === "handoff.copyOffer") {
      return {
        _tag: "Success" as const,
        value: {
          operationId: "op-fixture",
          token: "tok-fixture",
          sourceUrl: "http://127.0.0.1:0",
          expiresAt: "2026-12-28T00:00:00.000Z",
        },
      };
    }
    if (label === "handoff.copySourceStatus") {
      return {
        _tag: "Success" as const,
        value: {
          state: "ready",
          summary: {
            totalFiles: 12,
            totalBytes: 4096,
            secretFiles: [],
            secretHints: [],
            ignoredFiles: 0,
            ignoredBytes: 0,
          },
        },
      };
    }
    return { _tag: "Success" as const, value: null };
  };
}

export const useAtomCommand = (cmd: { readonly label?: string } | string) =>
  handleCommand(typeof cmd === "string" ? cmd : (cmd?.label ?? ""));
export const createEnvironmentRpcCommand = (
  _runtime: unknown,
  spec?: { readonly label?: string; readonly tag?: string },
) => ({ label: spec?.tag ?? spec?.label ?? "mock" });
export const runAtomCommand = async (cmd: { readonly label?: string } | string) =>
  handleCommand(typeof cmd === "string" ? cmd : (cmd?.label ?? ""))();
export const connectionAtomRuntime = {};
export const appAtomRegistry = {};
export const isAtomCommandInterrupted = () => false;
export const squashAtomCommandFailure = (failure: { readonly error?: unknown }) => failure.error;

// connection/desktopLocal, cloud/useCloudPickerHints
export const isThisMachineTarget = (entry: { readonly thisMachine: boolean }) => entry.thisMachine;
const noHints = new Map<string, string>();
export const useCloudPickerHints = () => noHints;

// hooks & misc studio stubs
const grouping = { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} };
export const useClientSettings = () => grouping;
export const useAideEnabled = () => true;
export const useLegacySidebarEnabled = () => false;
export const useProjectCoordinatorHandoff = () => async () => true;
const scratch = {
  openScratchProject: async () => null,
  scratchWorkspaceRootFor: (id: string) => `/home/${id}/no-project`,
};
export const useScratchProject = () => scratch;
export const useAccountAutoConnectStates = () => new Map();
export const machineLastSeenAt = () => null;
export const useMachineLastSeenVersion = () => 0;
export const useRetiredMachineRecords = () => [];
export const requestAway = () => undefined;
export const requestMigrateProjectThreads = () => undefined;
export const useConnectLinkedMachine = () => ({ connect: async () => false, busy: false });
export const useProjectSyncMenu = () => ({
  onSync: () => undefined,
  syncBlocked: null,
  onAdd: () => undefined,
  syncOf: () => ({ sync: null, needsUpdate: null }),
  onMenuOpenChange: () => undefined,
  dialog: null,
});
export const sayLinkReason = (reason: string) => reason;
export const useLinkRefusals = () => new Map();
export const linkSide = (side: { readonly environmentId: string; readonly projectId: string }) =>
  `${side.environmentId}:${side.projectId}`;
export const recordLinkOutcome = () => undefined;

// studio/machineNickname, studio/machineIdentity
const nameOf = (_id: string, label?: string | null) => label ?? "Machine";
export const useMachineNicknames = () => nameOf;
export const useMachineNickname = (_id: string | null, label?: string | null) => label ?? "Machine";
export const machineColorProps = (identity: { readonly color: string } | null) =>
  identity ? { "data-machine-color": identity.color } : {};
export const useMachineIdentity = (id: string | null) =>
  id === null
    ? null
    : id === "mini"
      ? { environmentId: id, name: "Mini", color: "amber", icon: "linux", short: "MI" }
      : id === "nuc"
        ? { environmentId: id, name: "Ubuntu NUC", color: "indigo", icon: "linux", short: "NU" }
        : { environmentId: id, name: "M4", color: "teal", icon: "mac-studio", short: "M4" };

// Dialog stubs
export const ProjectLinkDialog = (props: {
  readonly initialCandidate?: { readonly projectId: string };
}) => <span hidden data-link-candidate={props.initialCandidate?.projectId} />;
export const ProjectSyncDialog = (props: { readonly open?: boolean }) =>
  props.open ? <span hidden data-sync-dialog-open="true" /> : null;
export const RemoteFolderBrowser = (props: { readonly onPick: (path: string) => void }) => (
  <div data-remote-folder-browser="">
    <button type="button" onClick={() => props.onPick("/srv/work/github/custom-browse")}>
      Pick /srv/work/github/custom-browse
    </button>
  </div>
);

const nothing = () => null;
export const ProjectMachineHandoff = nothing;
export const RenameMachineDialog = nothing;
export const DestinationReadiness = nothing;
export const CopyPlanPreview = nothing;
export const CopyProgress = nothing;
export const CopyUndoPreview = nothing;
export const getComposerProviderState = nothing;

// Router stubs
export const useNavigate = () => async () => undefined;
export const Link = ({
  to: _to,
  children,
  ...props
}: ComponentProps<"a"> & { readonly to?: string; readonly children?: ReactNode }) => (
  <a href="#" {...props}>
    {children}
  </a>
);
export const useParams = () => ({});
