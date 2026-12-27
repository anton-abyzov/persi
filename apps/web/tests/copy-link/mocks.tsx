// Stand-ins for the machines, projects, settings and commands the copy dialogs read (2038).
// The dialogs, the machine menu and the matching of copies are the app's own; only what
// they read and send is invented here. Nothing in this file talks to a server.
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type { ComponentProps, ReactNode } from "react";

/** The dialogs stand on projects with a folder; these always have one. */
type FixtureProject = EnvironmentProject & { readonly workspaceRoot: string };

export const VIEWS = [
  "one-copy",
  "several-copies",
  "machine-picker",
  "command-palette",
  "folder-copy",
] as const;
export type View = (typeof VIEWS)[number];

const asked = new URLSearchParams(location.search).get("view") ?? VIEWS[0];
if (!VIEWS.some((name) => name === asked)) throw new Error(`Unknown view: ${asked}`);
export const view = asked as View;

export const REMOTE_URL = "https://github.com/acme/release-notes.git";

/** Every project is created with an identity of its own that lists only itself. */
function project(
  environmentId: string,
  id: string,
  title: string,
  workspaceRoot: string,
  repository = true,
): FixtureProject {
  return {
    environmentId,
    id,
    title,
    workspaceRoot,
    repositoryIdentity: repository
      ? {
          canonicalKey: "github.com/acme/release-notes",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: REMOTE_URL },
          rootPath: workspaceRoot,
        }
      : null,
    workspaceSettings: {
      logicalProject: {
        id: `logical:${environmentId}:${id}`,
        title,
        coordinatorId: `coordinator:${id}`,
        members: [{ environmentId, projectId: id, coordinatorThreadId: `coordinator:${id}` }],
      },
    },
  } as unknown as FixtureProject;
}

/** The project each view starts from, on studio-host. A folder copy has no Git remote. */
export const source = project(
  "studio-host",
  "notes",
  "Release notes",
  "/work/release-notes",
  view !== "folder-copy",
);
const firstCopy = project("m1", "notes-m1", "Release notes", "/work/release-notes");
const secondCopy = project("m1", "notes-drafts", "Release notes", "/work/drafts/release-notes");

const PROJECTS: Record<View, ReadonlyArray<FixtureProject>> = {
  "one-copy": [source, firstCopy],
  "several-copies": [source, firstCopy, secondCopy],
  "machine-picker": [source, firstCopy, secondCopy],
  "command-palette": [source],
  "folder-copy": [
    source,
    project("m1", "notes-m1", "Release notes", "/work/release-notes", false),
    project("m1", "handbook", "Handbook", "/work/handbook", false),
  ],
};
export const projects = PROJECTS[view];

const machine = (environmentId: string, hardware: string) => ({
  environmentId,
  label: environmentId,
  entry: { thisMachine: environmentId === "studio-host" },
  connection: { phase: "connected", error: null },
  serverConfig: {
    environment: {
      platform: { os: "darwin", arch: "arm64", machine: hardware },
      capabilities: {
        cloneDestinationChecks: true,
        projectCloneTracking: true,
        projectLink: true,
        equalCoordinators: true,
      },
    },
  },
});
const environments = [machine("studio-host", "mac-studio"), machine("m1", "laptop")];
const everyMachine: ReadonlySet<string> = new Set(environments.map((item) => item.environmentId));

// state/entities
export const useProjects = () => projects;
export const readProjects = () => projects;
export const useEnvironmentShellLive = () => true;
export const waitForProject = async () => ({});

// state/environments, settings/useNamedEnvironments
const environmentList = { environments };
export const useEnvironments = () => environmentList;
export const useNamedEnvironments = () => environmentList;
export const useEnvironment = (id: string) =>
  environments.find((item) => item.environmentId === id) ?? null;

// state/session
export const useEnvironmentsWithScope = () => everyMachine;
export const readEnvironmentScope = () => true;
export const useEnvironmentScopeAccess = () => "granted";
export const readEnvironmentScopeAccess = () => "granted";

// Commands: named, never sent.
const names = () => new Proxy({}, { get: (_target, name) => String(name) });
export const sourceControlEnvironment = names();
export const environmentCatalog = names();
export const machineHandoff = names();
export const projectLink = names();
export const linkCopyAsWorkers = async () => ({ status: "linked" });
export const unlinkUndoneCopy = async () => undefined;
const command = async () => ({ _tag: "Success", value: null });
export const useAtomCommand = () => command;
export const createEnvironmentRpcCommand = () => ({ label: "mock" });
export const runAtomCommand = async () => ({ _tag: "Success", value: null });
export const connectionAtomRuntime = {};
export const appAtomRegistry = {};
export const isAtomCommandInterrupted = () => false;
export const squashAtomCommandFailure = (failure: { readonly error?: unknown }) => failure.error;

// connection/desktopLocal, cloud/useCloudPickerHints
export const isThisMachineTarget = (entry: { readonly thisMachine: boolean }) => entry.thisMachine;
const noHints = new Map<string, string>();
export const useCloudPickerHints = () => noHints;

// hooks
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

// studio/machineNickname, studio/machineIdentity
const nameOf = (_id: string, label?: string | null) => label ?? "Machine";
export const useMachineNicknames = () => nameOf;
export const machineColorProps = (identity: { readonly color: string } | null) =>
  identity ? { "data-machine-color": identity.color } : {};
export const useMachineIdentity = (id: string | null) =>
  id === null
    ? null
    : id === "m1"
      ? { environmentId: id, name: id, color: "amber", icon: "laptop", short: "M1" }
      : { environmentId: id, name: id, color: "teal", icon: "mac-studio", short: "SH" };

// The link review has its own checks; this only says which copy it was opened on.
export const ProjectLinkDialog = (props: {
  readonly initialCandidate?: { readonly projectId: string };
}) => <span hidden data-link-candidate={props.initialCandidate?.projectId} />;

// Parts of these screens no view reaches.
const nothing = () => null;
export const ProjectMachineHandoff = nothing;
export const ProjectSyncDialog = nothing;
export const RenameMachineDialog = nothing;
export const RemoteFolderBrowser = nothing;
export const DestinationReadiness = nothing;
export const CopyPlanPreview = nothing;
export const CopyProgress = nothing;
export const CopyUndoPreview = nothing;
export const getComposerProviderState = nothing;

// The router: a plain link that goes nowhere.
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
