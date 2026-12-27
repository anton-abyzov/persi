// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@specweave-studio/contracts";

import { readAddToMachineJob } from "../../studio/addToMachine";
import { listPendingConsolidations } from "../../studio/addToMachineCopy";
import {
  linkRefusalsForTest as refusalsKept,
  resetLinkRefusalsForTest,
} from "../../studio/linkRefusals";
import {
  listPendingCopyAdoptions,
  resetProjectCopiesDiscoveryForTest,
} from "../../studio/projectCopiesState";
import { AddToMachineDialog } from "./AddToMachineDialog";
import { AddMachinePickerDialog } from "./ExistingProjectCopy";

const state = vi.hoisted(() => ({
  calls: [] as Array<[string, unknown]>,
  handlers: {} as Record<string, (input: unknown) => unknown>,
  environments: {} as Record<string, unknown>,
  waitForProject: vi.fn(async () => ({})),
  projects: [] as unknown[],
  /** How the link of a consolidated copy ends; a test replaces it to refuse or throw. */
  link: (async () => ({ status: "linked" })) as () => Promise<unknown>,
  /** This window's access:write on the source, as the session reports it. */
  sourceAccess: "unknown" as "granted" | "denied" | "unknown",
}));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScopeAccess: () => state.sourceAccess,
  readEnvironmentScopeAccess: () => state.sourceAccess,
}));

vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: new Proxy({}, { get: (_target, name) => name }),
}));
vi.mock("../../studio/machineHandoff", () => ({
  machineHandoff: new Proxy({}, { get: (_target, name) => name }),
}));
vi.mock("../../studio/projectCopies", async () => {
  const pure = await import("../../studio/projectCopiesState");
  const invoke = (name: string) => async (request: unknown) => {
    state.calls.push([name, request]);
    try {
      return {
        _tag: "Success" as const,
        value: await (state.handlers[name] ?? (() => null))(request),
      };
    } catch (error) {
      return { _tag: "Failure" as const, error };
    }
  };
  return {
    ...pure,
    projectCopies: {
      discover: "projectCopiesDiscover",
      adopt: "projectCopiesAdopt",
    },
    useProjectCopiesCommands: () => ({
      discover: invoke("projectCopiesDiscover"),
      adopt: invoke("projectCopiesAdopt"),
    }),
  };
});
vi.mock("../../studio/projectSync", () => ({
  syncMachineKey: (m: { environmentId: string; projectId: string }) =>
    `${m.environmentId}:${m.projectId}`,
  syncStatusRead: () => undefined,
  useSyncStatusReads: () => () => undefined,
  refreshSyncStatus: async () => undefined,
  forgetSyncStatus: () => undefined,
}));
vi.mock("../studio/ProjectSyncDialog", () => ({
  ProjectSyncDialog: (props: {
    shown: { projectId: string };
    targets?: ReadonlyArray<{ machine: { environmentId: string; projectId: string } }>;
    onCompare?: (target: { environmentId: string; projectId: string }) => void;
  }) => (
    <div data-project-sync-dialog={props.shown.projectId}>
      {props.onCompare && props.targets?.[0] && (
        <button type="button" onClick={() => props.onCompare!(props.targets![0]!.machine)}>
          Compare all files
        </button>
      )}
    </div>
  ),
}));
vi.mock("../../studio/projectLink", () => ({
  projectLink: new Proxy({}, { get: (_target, name) => `link:${String(name)}` }),
  linkCopyAsWorkers: (...args: unknown[]) => {
    state.calls.push(["linkCopyAsWorkers", args[1]]);
    return state.link();
  },
}));
vi.mock("../studio/ProjectLinkDialog", () => ({
  ProjectLinkDialog: (props: {
    initialCandidate: { projectId: string };
    onLinked: () => void;
    onOpenChange: (open: boolean) => void;
  }) => (
    <button
      type="button"
      data-link-candidate={props.initialCandidate.projectId}
      onClick={() => {
        props.onLinked();
        props.onOpenChange(false);
      }}
    >
      finish link
    </button>
  ),
}));
// The destination's tools are checked by their own component (DestinationReadiness.test.tsx).
vi.mock("../machineTools/DestinationReadiness", () => ({
  DestinationReadiness: ({ environmentId }: { readonly environmentId: string }) => (
    <div data-destination-readiness={environmentId} />
  ),
}));
vi.mock("../studio/RemoteFolderBrowser", () => ({
  RemoteFolderBrowser: (props: {
    machine: string;
    start: string;
    onPick: (path: string) => void;
  }) => (
    <button
      type="button"
      data-browser-machine={props.machine}
      data-browser-start={props.start}
      onClick={() => props.onPick("/Volumes/Work/code")}
    >
      browser
    </button>
  ),
}));
vi.mock("../studio/HandoffCopyPreview", () => ({
  CopyPlanPreview: () => null,
  CopyProgress: () => null,
  CopyUndoPreview: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => async (request: unknown) => {
    state.calls.push([name, request]);
    try {
      return { _tag: "Success", value: await (state.handlers[name] ?? (() => null))(request) };
    } catch (error) {
      return { _tag: "Failure", error };
    }
  },
}));
vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  squashAtomCommandFailure: (failure: { error: unknown }) => failure.error,
  isAtomCommandInterrupted: () => false,
}));
vi.mock("../../state/entities", () => ({
  waitForProject: state.waitForProject,
  useProjects: () => state.projects,
  readProjects: () => state.projects,
  useEnvironmentShellLive: () => true,
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: (id: string) => state.environments[id] ?? null,
}));
vi.mock("../../studio/machineNickname", () => ({
  useMachineNicknames: () => (_id: string, label?: string | null) => label ?? "Machine",
}));
vi.mock("../../lib/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/utils")>()),
  newProjectId: () => "project-new",
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
}));

const capabilities = {
  cloneDestinationChecks: true,
  projectCloneTracking: true,
  projectLink: true,
  equalCoordinators: true,
};
const machine = (label: string, caps: Record<string, boolean> = capabilities) => ({
  label,
  connection: { phase: "connected", error: null },
  serverConfig: { environment: { platform: { machine: "laptop" }, capabilities: caps } },
});
const source = {
  id: "app",
  environmentId: "m4",
  title: "App",
  workspaceRoot: "/Users/me/Projects/app",
  repositoryIdentity: {
    rootPath: "/Users/me/Projects/app",
    canonicalKey: "github.com/acme/app",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/app.git",
    },
  },
  workspaceSettings: null,
} as unknown as EnvironmentProject;
const summary = {
  totals: {},
  repositories: [],
  secretFiles: [
    { path: ".env", size: 10 },
    { path: "~/.microsoft/usersecrets/api-1/secrets.json", size: 12 },
  ],
  secretHints: [{ path: "doppler.yaml", source: "Doppler", hint: "Run doppler login there." }],
  linksOutside: 0,
  warnings: [],
};
const inspected = (state: string, sameRepository = false) => ({
  path: "/Users/me/Projects/app",
  state,
  originKey: null,
  sameRepository,
  checkedOut: state === "repository",
});

let root: Root | null = null;
let container: HTMLDivElement;
const onAdded = vi.fn();
const onOpenChange = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.calls = [];
  state.projects = [];
  state.environments = { m4: machine("M4"), mini: machine("Mini") };
  state.handlers = {
    inspectDestination: () => inspected("missing"),
    checkRemoteAccess: () => ({ status: "ok", detail: null }),
    startProjectClone: () => ({}),
    copyOffer: () => ({
      operationId: "00000000-0000-4000-8000-000000000001",
      sourceEnvironmentId: "m4",
      sourceProjectId: "app",
      sourceUrl: "https://m4.example",
      sourceMachine: "M4",
      token: "t",
      title: "App",
      mode: "copy-only",
      status: { state: "scanned", summary, error: null },
    }),
  };
  state.waitForProject.mockClear();
  onAdded.mockClear();
  onOpenChange.mockClear();
  localStorage.clear();
  state.sourceAccess = "unknown";
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 350)));

async function render(
  from: EnvironmentProject = source,
  initialSeparate?: boolean,
  onCopyWholeFolder?: (environmentId: EnvironmentId) => void,
) {
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <AddToMachineDialog
        open
        onOpenChange={onOpenChange}
        source={from}
        destinationEnvironmentId={"mini" as EnvironmentId}
        {...(initialSeparate === undefined ? {} : { initialSeparate })}
        {...(onCopyWholeFolder ? { onCopyWholeFolder } : {})}
        onAdded={onAdded}
      />,
    ),
  );
  await settle();
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === label,
  ) ?? null;
const calls = (name: string) => state.calls.filter(([entry]) => entry === name).map(([, v]) => v);

it("browses the destination machine for the folder, keeping the project's folder name", async () => {
  await render();
  await act(async () => button("Browse…")!.click());
  const browser = document.body.querySelector<HTMLElement>("[data-browser-machine]");
  expect(browser?.dataset.browserMachine).toBe("mini");
  expect(browser?.dataset.browserStart).toBe("~/Projects");
  await act(async () => browser!.click());
  await settle();
  expect(document.body.querySelector<HTMLInputElement>("input[autocomplete=off]")?.value).toBe(
    "/Volumes/Work/code/app",
  );
});

const includeSecrets = () =>
  document.body.querySelector<HTMLElement>(
    '[data-slot="copy-secrets-include"] [data-slot="checkbox"]',
  );

const showSecrets = () =>
  act(async () =>
    document.body.querySelector<HTMLElement>('[data-slot="copy-secrets-show"]')!.click(),
  );

it("includes secrets by default and lists them on Show", async () => {
  await render();
  expect(document.body.querySelector('[aria-label="Send .env"]')).toBeNull();
  expect(includeSecrets()?.getAttribute("aria-checked")).toBe("true");
  expect(text()).toContain("Secrets (.env, keys): 1 file, included");
  expect(text()).toContain("Doppler");
  await showSecrets();
  const box = document.body.querySelector<HTMLElement>('[aria-label="Send .env"]');
  expect(box?.getAttribute("aria-checked")).toBe("true");
  // This destination cannot write into its home folder, so the .NET file is not offered.
  expect(text()).not.toContain("usersecrets");
});

it("offers home-folder secrets to a destination that writes them", async () => {
  state.environments.mini = machine("Mini", { ...capabilities, homeSecretFiles: true });
  await render();
  await showSecrets();
  expect(text()).toContain("~/.microsoft/usersecrets/api-1/secrets.json");
  expect(text()).toContain("in your home folder");
});

it("blocks the clone when the destination can't read the repository", async () => {
  state.handlers.checkRemoteAccess = () => ({
    status: "no-access",
    detail: "Permission denied (publickey).",
  });
  await render();
  await act(async () => button("Clone to Mini")!.click());
  expect(text()).toContain(
    "Mini can't read this repository. Sign in to GitHub on Mini (gh auth login or an SSH key), then try again.",
  );
  expect(text()).toContain("Permission denied (publickey).");
  expect(calls("startProjectClone")).toEqual([]);
  expect(onAdded).not.toHaveBeenCalled();
});

it("asks an older destination to update", async () => {
  state.environments.mini = machine("Mini", { projectCloneTracking: true });
  await render();
  expect(text()).toContain("Mini needs a newer Persi to add projects.");
  expect(button("Clone to Mini")?.disabled).toBe(true);
  expect(calls("inspectDestination")).toEqual([]);
});

it("refuses a folder with other files and offers another one", async () => {
  state.handlers.inspectDestination = (request) =>
    (request as { input: { path: string } }).input.path === "~/Projects/app"
      ? inspected("not-repository")
      : { ...inspected("missing"), path: "/Users/me/Projects/app-2" };
  await render();
  expect(text()).toContain("That folder already has files that are not this repository.");
  expect(button("Clone to Mini")?.disabled).toBe(true);
  await act(async () => button("Use /Users/me/Projects/app-2")!.click());
  await settle();
  expect(document.body.querySelector<HTMLInputElement>('input[autocomplete="off"]')?.value).toBe(
    "/Users/me/Projects/app-2",
  );
  expect(button("Clone to Mini")?.disabled).toBe(false);
});

it("clones, stores the follow-up job and hands the new project to the menu", async () => {
  await render();
  await act(async () => button("Clone to Mini")!.click());
  expect(calls("checkRemoteAccess")).toEqual([
    { environmentId: "mini", input: { remoteUrl: "git@github.com:acme/app.git" } },
  ]);
  expect(calls("startProjectClone")).toEqual([
    {
      environmentId: "mini",
      input: expect.objectContaining({
        projectId: "project-new",
        title: "App",
        remoteUrl: "git@github.com:acme/app.git",
        destinationPath: "/Users/me/Projects/app",
      }),
    },
  ]);
  expect(readAddToMachineJob("mini" as EnvironmentId, "project-new" as ProjectId)).toMatchObject({
    source: { environmentId: "m4", projectId: "app", workspaceRoot: "/Users/me/Projects/app" },
    destination: { environmentId: "mini", workspaceRoot: "/Users/me/Projects/app" },
    copyIgnored: false,
    secrets: [".env"],
  });
  expect(state.waitForProject).toHaveBeenCalled();
  expect(onAdded).toHaveBeenCalledWith({ environmentId: "mini", projectId: "project-new" });
});

it("does not start the clone before the secret scan answers", async () => {
  const offered = state.handlers.copyOffer!;
  let answer: () => void = () => {};
  state.handlers.copyOffer = (request) =>
    new Promise((resolve) => {
      answer = () => resolve(offered(request));
    });
  await render();
  // Started now, the clone would carry none of the secret files the scan is about to list.
  expect(button("Clone to Mini")!.disabled).toBe(true);
  await act(async () => answer());
  await settle();
  expect(text()).toContain("Secrets (.env, keys): 1 file, included");
  expect(button("Clone to Mini")!.disabled).toBe(false);
});

it("carries no secrets once the line is unticked, and ignored files when asked", async () => {
  await render();
  await act(async () => includeSecrets()!.click());
  expect(text()).toContain("Secrets (.env, keys): 1 file, left on M4");
  expect(button("Clone to Mini")?.disabled).toBe(false);
  const ignored = [...document.body.querySelectorAll("label")].find((entry) =>
    entry.textContent?.includes("Copy ignored files"),
  );
  await act(async () => ignored!.querySelector<HTMLElement>('[data-slot="checkbox"]')!.click());
  await act(async () => button("Clone to Mini")!.click());
  expect(readAddToMachineJob("mini" as EnvironmentId, "project-new" as ProjectId)).toMatchObject({
    copyIgnored: true,
    secrets: [],
  });
});

/** Copies into the existing checkout and presses Apply and link. */
async function applyAndLink() {
  const copyStatus = (copyState: string) => ({
    operationId: "00000000-0000-4000-8000-000000000001",
    state: copyState,
    rows: [],
    totals: { decisionsNeeded: 0 },
    disk: null,
    error: null,
    checks: [],
    projectId: copyState === "applied" ? "existing" : null,
    committed: copyState === "applied",
  });
  let applied = false;
  state.handlers.inspectDestination = () => inspected("repository", true);
  state.handlers.copyStatus = () => copyStatus(applied ? "applied" : "previewed");
  state.handlers.copyApprove = () => {
    applied = true;
    // A tab closed from here on leaves the link to the job runner.
    expect(listPendingConsolidations()).toEqual([
      expect.objectContaining({ destinationEnvironmentId: "mini" }),
    ]);
    return copyStatus("applying");
  };
  await render();
  await act(async () => button("Link and consolidate")!.click());
  expect(calls("copyStart")).toEqual([
    {
      environmentId: "mini",
      input: expect.objectContaining({
        targetFolder: "/Users/me/Projects/app",
        selection: ["repository", "tracked", "untracked"],
      }),
    },
  ]);
  await act(async () => button("Apply and link")!.click());
}

it("links and consolidates an existing checkout after the copy is applied", async () => {
  await applyAndLink();
  // Secrets travel by default.
  expect(calls("copySecrets")).toEqual([
    expect.objectContaining({ input: expect.objectContaining({ paths: [".env"] }) }),
  ]);
  expect(calls("linkCopyAsWorkers")).toEqual([
    expect.objectContaining({
      kept: { environmentId: "m4", projectId: "app" },
      joining: { environmentId: "mini", projectId: "existing" },
    }),
  ]);
  expect(listPendingConsolidations()).toEqual([]);
  expect(onAdded).not.toHaveBeenCalled();
  await act(async () => button("Done")!.click());
  expect(onAdded).toHaveBeenCalledWith({ environmentId: "mini", projectId: "existing" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it.each([
  {
    how: "is refused",
    link: async () => ({ status: "review", reason: "The two notes could not be merged." }),
    kept: 0,
  },
  {
    how: "throws",
    link: async () => {
      throw new Error("The two notes could not be merged.");
    },
    kept: 0,
  },
  {
    how: "gets no answer",
    link: async () => {
      throw Object.assign(new Error("The two notes could not be merged."), {
        _tag: "EnvironmentRpcUnavailableError",
      });
    },
    kept: 1,
  },
])("says why the link $how after consolidating; left to retry: $kept", async ({ link, kept }) => {
  state.link = link;
  try {
    await applyAndLink();
    await settle();
    expect(refusalsKept()).toEqual([
      { text: "The two notes could not be merged.", verbatim: true },
    ]);
    // Left for the next app start only when nothing was decided.
    expect(listPendingConsolidations()).toHaveLength(kept);
  } finally {
    state.link = async () => ({ status: "linked" });
    resetLinkRefusalsForTest();
    resetProjectCopiesDiscoveryForTest();
  }
});

it("leaves secrets on the source in a window that may not send them", async () => {
  state.sourceAccess = "denied";
  await render();
  expect(text()).toContain(
    "Only Persi on M4 can send secrets. To include them, start this copy in the Persi window on M4.",
  );
  await act(async () => button("Clone to Mini")!.click());
  expect(readAddToMachineJob("mini" as EnvironmentId, "project-new" as ProjectId)).toMatchObject({
    secrets: [],
  });
});

it("links and consolidates without sending secrets from a window that may not send them", async () => {
  state.sourceAccess = "denied";
  // The source reports nothing staged, so there is nothing to take off.
  state.handlers.copySourceStatus = () => ({ state: "ready", secrets: null });
  const copyStatus = (copyState: string) => ({
    operationId: "00000000-0000-4000-8000-000000000001",
    state: copyState,
    rows: [],
    totals: { decisionsNeeded: 0 },
    disk: null,
    error: null,
    checks: [],
    projectId: copyState === "applied" ? "existing" : null,
    committed: copyState === "applied",
  });
  let applied = false;
  state.handlers.inspectDestination = () => inspected("repository", true);
  state.handlers.copyStatus = () => copyStatus(applied ? "applied" : "previewed");
  state.handlers.copyApprove = () => {
    applied = true;
    return copyStatus("applying");
  };
  await render();
  await act(async () => button("Link and consolidate")!.click());
  await act(async () => button("Apply and link")!.click());
  expect(calls("copySecrets")).toEqual([]);
  // The destination takes no secrets, even ones an earlier allowed attempt staged.
  expect(calls("copyApprove")).toEqual([
    expect.objectContaining({ input: expect.objectContaining({ withoutSecrets: true }) }),
  ]);
});

/** The same repository, already a project in another folder of the destination. */
const copyThere = (id: string) => ({
  ...source,
  id,
  environmentId: "mini",
  workspaceRoot: `/Users/me/work/${id}`,
  repositoryIdentity: { ...source.repositoryIdentity, rootPath: `/Users/me/work/${id}` },
});

it("links the copy the machine already has instead of cloning another", async () => {
  state.projects = [source, copyThere("existing")];
  await render();
  expect(text()).toContain("/Users/me/work/existing");
  expect(button("Clone to Mini")).toBeNull();
  await act(async () => button("Link it")!.click());
  const link = document.body.querySelector<HTMLElement>("[data-link-candidate]")!;
  expect(link.dataset.linkCandidate).toBe("existing");
  expect(onAdded).not.toHaveBeenCalled();
  await act(async () => link.click());
  expect(onAdded).toHaveBeenCalledWith({ environmentId: "mini", projectId: "existing" });
  expect(calls("startProjectClone")).toEqual([]);
});

it("asks which of several copies to link", async () => {
  state.projects = [source, copyThere("one"), copyThere("two")];
  await render();
  expect(button("Link it")!.disabled).toBe(true);
  await act(async () =>
    document.body.querySelectorAll<HTMLElement>('[data-slot="radio"]')[1]!.click(),
  );
  await act(async () => button("Link it")!.click());
  expect(
    document.body.querySelector<HTMLElement>("[data-link-candidate]")?.dataset.linkCandidate,
  ).toBe("two");
});

it("clones beside a copy only as a separate project, whose job never links", async () => {
  state.projects = [source, copyThere("existing")];
  await render();
  await act(async () => button("Add as a separate project")!.click());
  await settle();
  expect(calls("startProjectClone")).toEqual([]);
  await act(async () => button("Add as a separate project")!.click());
  expect(calls("startProjectClone")).toHaveLength(1);
  // Kept only for the secret files.
  expect(readAddToMachineJob("mini" as EnvironmentId, "project-new" as ProjectId)).toMatchObject({
    link: false,
    secrets: [".env"],
  });
});

it("opens on the separate project when that was already chosen, with a way back", async () => {
  state.projects = [source, copyThere("one"), copyThere("two")];
  await render(source, true);
  expect(button("Link it")).toBeNull();
  await act(async () => button("Back")!.click());
  expect(button("Link it")).not.toBeNull();
  await act(async () => button("Add as a separate project")!.click());
  await settle();
  await act(async () => button("Add as a separate project")!.click());
  expect(calls("startProjectClone")).toHaveLength(1);
});

it("shows a copy that appeared after the dialog opened instead of cloning", async () => {
  state.handlers.checkRemoteAccess = () => {
    state.projects = [source, copyThere("existing")];
    return { status: "ok", detail: null };
  };
  await render();
  await act(async () => button("Clone to Mini")!.click());
  expect(calls("startProjectClone")).toEqual([]);
  expect(button("Link it")).not.toBeNull();
});

it.each([
  { id: "mini", name: "Mini" },
  { id: "m4", name: "M4" },
])("makes no clone $name is too old to link unless it is a separate project", async (old) => {
  // It links projects, but from before every machine kept its coordinator.
  state.environments[old.id] = machine(old.name, { ...capabilities, equalCoordinators: false });
  await render();
  expect(text()).toContain(`Update Persi on ${old.name} to link projects.`);
  expect(button("Clone to Mini")!.disabled).toBe(true);
  await act(async () => button("Add as a separate project")!.click());
  expect(button("Add as a separate project")!.disabled).toBe(false);
});

it.each([
  {
    how: "is a folder inside its repository",
    workspaceRoot: "/Users/me/Projects/app/apps/web",
    says: "This project is the folder apps/web inside a repository.",
  },
  {
    how: "is at no known place in its repository",
    workspaceRoot: "/Users/me/linked-app",
    says: "Persi cannot tell which folder of its repository this project is",
  },
])("does not consolidate a project that $how", async ({ workspaceRoot, says }) => {
  state.handlers.inspectDestination = () => inspected("repository", true);
  await render({ ...source, workspaceRoot } as EnvironmentProject);
  expect(text()).toContain(says);
  expect(button("Link and consolidate")!.disabled).toBe(true);
});

it.each([
  { how: "is refused", error: new Error("No space left."), kept: false },
  {
    how: "gets no answer",
    error: Object.assign(new Error("Mini is not connected."), {
      _tag: "EnvironmentRpcUnavailableError",
    }),
    kept: true,
  },
])("stores the link before the clone starts; when the start $how, kept: $kept", async (row) => {
  const stored = () => readAddToMachineJob("mini" as EnvironmentId, "project-new" as ProjectId);
  let before: unknown = null;
  state.handlers.startProjectClone = () => {
    before = stored();
    throw row.error;
  };
  await render();
  await act(async () => button("Clone to Mini")!.click());
  expect(before).not.toBeNull();
  expect(stored() !== null).toBe(row.kept);
  expect(onAdded).not.toHaveBeenCalled();
});

const discoveryCaps = {
  ...capabilities,
  projectCopiesDiscovery: true,
};

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    canonicalPath: "/Users/me/code/app",
    displayName: "app",
    confidence: "exact",
    registration: "unregistered",
    existingProjectId: null,
    isLinkedWorktree: false,
    inspectionHandle: "handle-1",
    revision: "rev-1",
    repositories: [
      {
        relativePath: ".",
        canonicalKey: "github.com/acme/app",
        branch: "main",
        head: "a".repeat(40),
        ahead: 0,
        behind: 0,
        dirtyCount: 0,
        unread: false,
      },
    ],
    scanLimited: false,
    ...overrides,
  };
}

function discoveryResult(overrides: Record<string, unknown> = {}) {
  return {
    checkedRoots: ["/Users/me/Projects", "/Users/me/code"],
    candidates: [candidate()],
    suggestedPath: null,
    complete: true,
    limitedBy: null,
    entriesChecked: 12,
    readMs: 20,
    checkedAt: "2026-12-27T12:00:00.000Z",
    identitySupported: true,
    ...overrides,
  };
}

it("gates source scan while checking and adopts a single unregistered exact copy without cloning", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  let resolveDiscover!: (value: unknown) => void;
  state.handlers.projectCopiesDiscover = () =>
    new Promise((resolve) => {
      resolveDiscover = resolve;
    });
  state.handlers.projectCopiesAdopt = () => ({
    projectId: "adopted-1",
    canonicalPath: "/Users/me/code/app",
    created: true,
    reusedExisting: false,
  });

  await render();
  // While discovery is in flight, neither source copyOffer nor destination inspectDestination runs.
  expect(text()).toContain("Checking App on Mini");
  expect(calls("copyOffer")).toEqual([]);
  expect(calls("inspectDestination")).toEqual([]);

  await act(async () => {
    resolveDiscover(discoveryResult());
    await Promise.resolve();
  });
  await settle();

  expect(text()).toContain("Folder found on Mini");
  expect(text()).toContain("/Users/me/code/app");
  expect(text()).toContain("Local files and secrets not checked");
  expect(calls("copyOffer")).toEqual([]);
  expect(calls("startProjectClone")).toEqual([]);

  await act(async () => button("Use existing folder on Mini")!.click());
  await settle();

  expect(calls("projectCopiesAdopt")).toEqual([
    expect.objectContaining({
      environmentId: "mini",
      input: expect.objectContaining({
        inspectionHandle: "handle-1",
        expectedRevision: "rev-1",
        operationId: "00000000-0000-4000-8000-000000000001",
      }),
    }),
  ]);
  const linkCalls1 = calls("linkCopyAsWorkers") as Array<{
    newOperationId: () => string;
    joining: unknown;
  }>;
  expect(linkCalls1).toHaveLength(1);
  expect(linkCalls1[0]!.joining).toEqual({ environmentId: "mini", projectId: "adopted-1" });
  expect(linkCalls1[0]!.newOperationId()).toBe("00000000-0000-4000-8000-000000000001");
  expect(calls("startProjectClone")).toEqual([]);
  expect(listPendingCopyAdoptions()).toEqual([]);
  expect(onAdded).toHaveBeenCalledWith({ environmentId: "mini", projectId: "adopted-1" });
});

it("requires explicit radio pick for multiple unregistered candidates or a linked worktree", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [
        candidate({
          canonicalPath: "/Users/me/code/app",
          inspectionHandle: "handle-1",
          revision: "rev-1",
        }),
        candidate({
          canonicalPath: "/Users/me/worktrees/app-wt",
          isLinkedWorktree: true,
          inspectionHandle: "handle-2",
          revision: "rev-2",
        }),
      ],
    });
  state.handlers.projectCopiesAdopt = () => ({
    projectId: "adopted-wt",
    canonicalPath: "/Users/me/worktrees/app-wt",
    created: true,
    reusedExisting: false,
  });

  await render();
  await settle();

  expect(text()).toContain("Choose a folder on Mini");
  expect(button("Use existing folder on Mini")!.disabled).toBe(true);
  await act(async () =>
    document.body.querySelectorAll<HTMLElement>('[data-slot="radio"]')[1]!.click(),
  );
  expect(button("Use existing folder on Mini")!.disabled).toBe(false);
  await act(async () => button("Use existing folder on Mini")!.click());
  await settle();

  expect(calls("projectCopiesAdopt")).toEqual([
    expect.objectContaining({
      input: expect.objectContaining({
        inspectionHandle: "handle-2",
        expectedRevision: "rev-2",
      }),
    }),
  ]);
});

it("returns cleanly to review and re-discovers when a candidate drifts before adopt", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  let discoverCount = 0;
  state.handlers.projectCopiesDiscover = () => {
    discoverCount += 1;
    return discoveryResult({
      candidates: [candidate({ revision: `rev-${discoverCount}` })],
    });
  };
  state.handlers.projectCopiesAdopt = () => {
    throw {
      _tag: "ProjectCopiesError",
      code: "drifted",
      message: "This folder changed since it was checked.",
    };
  };

  await render();
  await settle();
  expect(discoverCount).toBe(1);

  await act(async () => button("Use existing folder on Mini")!.click());
  await settle();

  expect(discoverCount).toBe(2);
  expect(text()).toContain("This folder changed since it was checked.");
  expect(calls("startProjectClone")).toEqual([]);
  expect(onAdded).not.toHaveBeenCalled();
});

it("keeps durable pending adoption and retries link with the same projectId and operationId", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () => discoveryResult();
  state.handlers.projectCopiesAdopt = () => ({
    projectId: "adopted-retry",
    canonicalPath: "/Users/me/code/app",
    created: true,
    reusedExisting: false,
  });
  state.link = async () => {
    throw new Error("Mini disconnected while linking.");
  };

  await render();
  await settle();
  await act(async () => button("Use existing folder on Mini")!.click());
  await settle();

  expect(text()).toContain("Added on Mini; linking needs retry");
  expect(listPendingCopyAdoptions()).toHaveLength(1);
  expect(listPendingCopyAdoptions()[0]).toMatchObject({
    operationId: "00000000-0000-4000-8000-000000000001",
    destination: { environmentId: "mini", projectId: "adopted-retry" },
  });

  state.link = async () => ({ status: "linked" });
  await act(async () => button("Retry link")!.click());
  await settle();

  // Adopt was NOT called a second time; link reused the exact projectId and operationId.
  expect(calls("projectCopiesAdopt")).toHaveLength(1);
  expect(calls("linkCopyAsWorkers")).toHaveLength(2);
  const retryCall = calls("linkCopyAsWorkers")[1] as {
    newOperationId: () => string;
    joining: unknown;
  };
  expect(retryCall.joining).toEqual({ environmentId: "mini", projectId: "adopted-retry" });
  expect(retryCall.newOperationId()).toBe("00000000-0000-4000-8000-000000000001");
  expect(listPendingCopyAdoptions()).toEqual([]);
  expect(onAdded).toHaveBeenCalledWith({ environmentId: "mini", projectId: "adopted-retry" });
});

it("shows unavailable state when discovery fails and never says no copy found", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () => {
    throw { _tag: "EnvironmentAuthorizationError", message: "Folder access denied." };
  };

  await render();
  await settle();

  expect(text()).toContain("Could not check Mini");
  expect(text()).toContain("Folder access denied.");
  expect(text()).not.toContain("No copy found");
  expect(button("Retry")).not.toBeNull();
  expect(button("Clone to Mini")).toBeNull();
});

it("shows incomplete-search wording and limit note when bounded discovery stops early", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [],
      complete: false,
      limitedBy: "entries",
    });

  await render();
  await settle();

  expect(text()).toContain("Search stopped before checking every folder");
  expect(text()).not.toContain("No copy found in checked folders");
  expect(text()).toContain("Stopped after checking the folder entry limit.");
  expect(button("Clone to Mini")).not.toBeNull();
});

it("shows no-copy wording when a complete discovery finds no matching folders", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [],
      complete: true,
      limitedBy: null,
    });

  await render();
  await settle();

  expect(text()).toContain("No copy found in checked folders");
  expect(button("Clone to Mini")).not.toBeNull();
});

it("renders AddToMachineCopies when server discovery finds a registered copy missing from shell cache", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  // Shell cache only has the source project; destination registered copy arrives via discovery.
  state.projects = [source];
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [
        candidate({
          registration: "registered-unlinked",
          projectId: "dest-server-only",
          projectTitle: "App on Mini",
          canonicalPath: "/Users/me/work/app-mini",
          inspectionHandle: undefined,
        }),
      ],
    });

  await render();
  await settle();

  expect(text()).toContain("Project found · not linked");
  expect(text()).toContain("/Users/me/work/app-mini");
  expect(button("Link it")).not.toBeNull();
  expect(button("Clone to Mini")).toBeNull();
});

it("shows Already on Mini with Review differences and Open it for an already-linked copy", async () => {
  const linkedSource = {
    ...source,
    workspaceSettings: {
      logicalProject: { id: "logical-shared", title: "App", coordinatorId: "c1", members: [] },
    },
  } as unknown as EnvironmentProject;
  const linkedDest = {
    ...copyThere("existing"),
    workspaceSettings: {
      logicalProject: { id: "logical-shared", title: "App", coordinatorId: "c1", members: [] },
    },
  };
  state.projects = [linkedSource, linkedDest];
  await render(linkedSource);

  expect(text()).toContain("Already on Mini");
  expect(button("Review differences")).not.toBeNull();
  expect(button("Open it")).not.toBeNull();
  expect(button("Add as a separate project")).toBeNull();
  expect(button("Clone to Mini")).toBeNull();

  await act(async () => button("Review differences")!.click());
  expect(document.body.querySelector("[data-project-sync-dialog='app']")).not.toBeNull();
});

it("labels an unlinked registered copy as Project found · not linked", async () => {
  state.projects = [source, copyThere("existing")];
  await render();
  expect(text()).toContain("Project found · not linked");
  expect(button("Link it")).not.toBeNull();
});

it("keeps the adoption retry view visible even after the adopted project appears in shell state", async () => {
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [
        candidate({
          canonicalPath: "/Users/me/work/app-existing",
          inspectionHandle: "handle-retry-keep",
        }),
      ],
    });
  state.handlers.projectCopiesAdopt = () => {
    state.projects = [
      source,
      {
        ...copyThere("adopted-in-shell"),
        workspaceRoot: "/Users/me/work/app-existing",
      },
    ];
    return {
      projectId: "adopted-in-shell",
      canonicalPath: "/Users/me/work/app-existing",
      created: true,
      idempotentRetry: false,
      revision: "rev-1",
    };
  };
  state.link = async () => ({ status: "refused", reason: "Temporary link timeout" });

  await render();
  await settle();
  await act(async () => button("Use existing folder on Mini")!.click());
  await settle();

  expect(text()).toContain("Temporary link timeout");
  expect(button("Retry link")).not.toBeNull();
  expect(button("Link it")).toBeNull();
});

it("shows older-machine unchecked notice without projectCopiesDiscovery and distinct wording after declining a copy", async () => {
  // 1. Older machine without projectCopiesDiscovery shows explicit unchecked notice.
  state.environments.mini = machine("Mini", {
    projectCloneTracking: true,
    cloneDestinationChecks: true,
    projectCopyLink: true,
  });
  await render();
  await settle();
  expect(text()).toContain(
    "Could not check Mini for existing copies. Update Persi on Mini to check before cloning.",
  );

  // 2. Declining a discovered copy says "Choose a different folder to clone into", not "No copy found".
  await act(async () => root?.unmount());
  root = null;
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [candidate({ canonicalPath: "/Users/me/work/app-found" })],
    });
  await render();
  await settle();
  await act(async () => button("Choose another folder")!.click());
  await settle();
  expect(text()).toContain("Choose a different folder to clone into");
  expect(text()).not.toContain("No copy found in checked folders");
});

it("compares all files on an already-linked copy with progress, cancel, secrets choice, and no re-link", async () => {
  const linkedSource = {
    ...source,
    workspaceSettings: {
      logicalProject: { id: "logical-shared", title: "App", coordinatorId: "c1", members: [] },
    },
  } as unknown as EnvironmentProject;
  const linkedDest = {
    ...copyThere("existing"),
    workspaceSettings: {
      logicalProject: { id: "logical-shared", title: "App", coordinatorId: "c1", members: [] },
    },
  };
  state.projects = [linkedSource, linkedDest];
  state.link = async () => ({
    status: "refused",
    reason: "Already shared (must not be called for already-linked copy)",
  });
  let resolveFirstOffer!: (value: unknown) => void;
  let offerCount = 0;
  const defaultOffer = state.handlers.copyOffer!;
  state.handlers.copyOffer = (value) => {
    offerCount += 1;
    if (offerCount === 1) {
      return new Promise((resolve) => {
        resolveFirstOffer = resolve;
      });
    }
    return defaultOffer(value);
  };
  const copyStatus = (copyState: string) => ({
    operationId: "00000000-0000-4000-8000-000000000002",
    state: copyState,
    targetFolder: "/Users/me/Projects/app",
    rows: [],
    totals: { decisionsNeeded: 0 },
    disk: null,
    error: null,
    checks: [],
    projectId: copyState === "applied" ? "existing" : null,
    committed: copyState === "applied",
  });
  let applied = false;
  state.handlers.copyStart = () => copyStatus("previewed");
  state.handlers.copyStatus = () => copyStatus(applied ? "applied" : "previewed");
  state.handlers.copyApprove = () => {
    applied = true;
    return copyStatus("applying");
  };

  await render(linkedSource);
  await act(async () => button("Review differences")!.click());
  await act(async () => button("Compare all files")!.click());

  // Progress view blocks duplicate compares and allows Cancel, cancelling the open offer.
  expect(text()).toContain("Comparing files on Mini");
  expect(button("Review differences")).toBeNull();
  await act(async () => button("Cancel")!.click());
  await settle();
  expect(calls("copySourceCancel")).toHaveLength(1);
  expect(text()).toContain("Already on Mini");
  await act(async () => {
    resolveFirstOffer(defaultOffer({}));
    await Promise.resolve();
  });

  // Second compare reaches review with secrets checkbox (AC-07) and Apply (no relink).
  await act(async () => button("Review differences")!.click());
  await act(async () => button("Compare all files")!.click());
  await settle();

  expect(text()).toContain("Compare and apply on Mini");
  expect(button("Apply")).not.toBeNull();
  expect(button("Apply and link")).toBeNull();
  expect(includeSecrets()).not.toBeNull();
  // Untick secrets to verify explicit opt-out sends none.
  await act(async () => includeSecrets()!.click());
  await act(async () => button("Apply")!.click());
  await settle();

  expect(calls("copySecrets")).toEqual([
    expect.objectContaining({
      input: expect.objectContaining({ paths: [] }),
    }),
  ]);
  expect(calls("linkCopyAsWorkers")).toEqual([]);
  expect(text()).toContain("Applied changes to /Users/me/Projects/app on Mini.");
  expect(text()).not.toContain("Not linked yet");
});

it("offers Copy the whole folder, shows unsupported-remote wording, and renders picker reasons and found state", async () => {
  const onCopyWholeFolder = vi.fn();
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [],
      complete: false,
      identitySupported: false,
      suggestedPath: { path: "/Users/me/Projects/app", status: "occupied-unrelated" },
    });

  await render(source, false, onCopyWholeFolder);
  expect(text()).toContain("Automatic copy matching is not available for this remote");
  expect(text()).not.toContain("This folder holds another project");
  expect(text()).not.toContain("Search stopped before checking every folder");
  expect(button("Copy the whole folder")).not.toBeNull();
  await act(async () => button("Copy the whole folder")!.click());
  expect(onCopyWholeFolder).toHaveBeenCalledWith("mini");

  await act(async () => root?.unmount());
  root = createRoot(container);
  const onPick = vi.fn();
  const onPickerCopy = vi.fn();
  await act(async () =>
    root!.render(
      <AddMachinePickerDialog
        open
        title="App"
        machines={[
          {
            id: "mini" as EnvironmentId,
            label: "Mini",
            unavailableReason: null,
            foundLabel: "Folder found",
          },
          {
            id: "offline" as EnvironmentId,
            label: "Old Mac",
            unavailableReason: "Connect first",
            foundLabel: null,
          },
        ]}
        onSelect={onPick}
        onCopyWholeFolder={onPickerCopy}
        onClose={vi.fn()}
      />,
    ),
  );
  expect(text()).toContain("Folder found");
  expect(text()).toContain("Connect first");
  const pickerButtons = [
    ...document.body.querySelectorAll('[data-slot="add-machine-picker-item"]'),
  ] as HTMLButtonElement[];
  expect(pickerButtons[0]!.disabled).toBe(false);
  expect(pickerButtons[1]!.disabled).toBe(true);
  await act(async () => button("Copy the whole folder")!.click());
  expect(onPickerCopy).toHaveBeenCalledTimes(1);
});

it("handles two linked copies without re-linking, isolates cancel-then-restart compare races, and preserves occupied hint behind symlink", async () => {
  const linkedSource = {
    ...source,
    workspaceSettings: {
      logicalProject: { id: "logical-multi", title: "App", coordinatorId: "c1", members: [] },
    },
  } as unknown as EnvironmentProject;
  const linkedA = {
    ...copyThere("linked-a"),
    workspaceRoot: "/Users/me/Projects/app-a",
    workspaceSettings: {
      logicalProject: { id: "logical-multi", title: "App", coordinatorId: "c1", members: [] },
    },
  };
  const linkedB = {
    ...copyThere("linked-b"),
    workspaceRoot: "/Users/me/Projects/app-b",
    workspaceSettings: {
      logicalProject: { id: "logical-multi", title: "App", coordinatorId: "c1", members: [] },
    },
  };
  state.projects = [linkedSource, linkedA, linkedB];

  let rejectFirstOffer!: (reason?: unknown) => void;
  let resolveSecondOffer!: (value: unknown) => void;
  let offerCount = 0;
  const defaultOffer = state.handlers.copyOffer!;
  state.handlers.copyOffer = (value) => {
    offerCount += 1;
    if (offerCount === 1) {
      return new Promise((_resolve, reject) => {
        rejectFirstOffer = reject;
      });
    }
    if (offerCount === 2) {
      return new Promise((resolve) => {
        resolveSecondOffer = resolve;
      });
    }
    return defaultOffer(value);
  };
  const copyStatus = (copyState: string) => ({
    operationId: "00000000-0000-4000-8000-000000000002",
    state: copyState,
    targetFolder: "/Users/me/Projects/app-a",
    rows: [],
    totals: { decisionsNeeded: 0 },
    disk: null,
    error: null,
    checks: [],
    projectId: copyState === "applied" ? "linked-a" : null,
    committed: copyState === "applied",
  });
  state.handlers.copyStart = () => copyStatus("previewed");
  state.handlers.copyStatus = () => copyStatus("previewed");

  await render(linkedSource);
  // Pick first of the two linked copies and start Compare #1.
  const pickFirstRadio = () => document.body.querySelector('[role="radio"]') as HTMLElement | null;
  await act(async () => pickFirstRadio()!.click());
  await act(async () => button("Review differences")!.click());
  await act(async () => button("Compare all files")!.click());
  expect(text()).toContain("Comparing files on Mini");

  // Cancel #1 before source responds, then start Compare #2 immediately.
  await act(async () => button("Cancel")!.click());
  await settle();
  if (!button("Review differences")) {
    await act(async () => pickFirstRadio()!.click());
  }
  await act(async () => button("Review differences")!.click());
  await act(async () => button("Compare all files")!.click());
  expect(text()).toContain("Comparing files on Mini");

  // Late rejection from cancelled Compare #1 must NOT reset Compare #2 or clear its state.
  await act(async () => {
    rejectFirstOffer(new Error("late failure from cancelled compare"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(text()).toContain("Comparing files on Mini");
  // Cancelled #1 also sent a follow-up cancel when it settled.
  expect(calls("copySourceCancel").length).toBeGreaterThanOrEqual(2);

  // Now resolve Compare #2 -> enters consolidate for an already-linked copy (Apply, not Apply and link).
  await act(async () => {
    resolveSecondOffer(defaultOffer({}));
    await Promise.resolve();
  });
  await settle();
  expect(text()).toContain("Compare and apply on Mini");
  expect(button("Apply")).not.toBeNull();
  expect(button("Apply and link")).toBeNull();

  // Symlinked ~/Projects: server returns canonical suggestedPath differing from initialSuggestedFolder.
  await act(async () => root?.unmount());
  root = createRoot(container);
  state.projects = [source];
  state.environments.mini = machine("Mini", discoveryCaps);
  state.handlers.projectCopiesDiscover = () =>
    discoveryResult({
      candidates: [],
      complete: true,
      suggestedPath: { path: "/Volumes/Data/Projects/app", status: "occupied-unrelated" },
    });
  await render(source);
  expect(text()).toContain("This folder holds another project");
});
