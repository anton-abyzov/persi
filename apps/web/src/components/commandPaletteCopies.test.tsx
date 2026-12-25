// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EnvironmentProject } from "@specweave-studio/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { listAddToMachineJobs } from "../studio/addToMachine";
import {
  cloneLinkJob,
  findRepositoryCopies,
  lookForRepositoryCopies,
  RepositoryCopiesDialog,
  startCloneWithJob,
  type RepositoryCopiesRequest,
  type RepositoryCopy,
} from "./commandPaletteCopies";

vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  isAtomCommandInterrupted: (result: { interrupted?: boolean }) => result.interrupted === true,
  squashAtomCommandFailure: (failure: { error: unknown }) => failure.error,
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../studio/machineHandoff", () => ({ machineHandoff: {} }));
vi.mock("../studio/projectLink", () => ({ projectLink: {} }));
vi.mock("./ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: vi.fn() },
}));

const env = (id: string) => id as EnvironmentId;
const machine = (id: string, connected = true, supportsLink: boolean | undefined = true) => ({
  environmentId: env(id),
  label: id,
  connected,
  supportsLink,
});

function project(
  environmentId: string,
  id: string,
  options: { readonly place?: string; readonly key?: string; readonly shared?: string } = {},
): RepositoryCopy["project"] {
  const root = `/work/${id}`;
  const canonicalKey = options.key ?? "github.com/acme/app";
  return {
    environmentId: env(environmentId),
    id,
    title: id,
    workspaceRoot: options.place ? `${root}/${options.place}` : root,
    repositoryIdentity: {
      canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
      rootPath: root,
    },
    workspaceSettings: options.shared ? { logicalProject: { id: options.shared } } : null,
  } as unknown as RepositoryCopy["project"];
}

const find = (
  projects: ReadonlyArray<EnvironmentProject>,
  options: Partial<Parameters<typeof findRepositoryCopies>[0]> = {},
) => {
  const found = findRepositoryCopies({
    remoteUrl: "git@github.com:Acme/App.git",
    destination: env("m1"),
    tracksClones: true,
    machines: [machine("m1"), machine("studio-host"), machine("away", false)],
    projects,
    ...options,
  });
  return found && [found.where, ...found.copies.map((copy) => copy.project.id)];
};

describe("findRepositoryCopies", () => {
  it("names the copies on the destination before any other machine's", () => {
    expect(find([project("studio-host", "there"), project("m1", "a"), project("m1", "b")])).toEqual(
      ["here", "a", "b"],
    );
  });

  it("offers copies elsewhere once per shared project, never a subfolder or an offline machine", () => {
    expect(
      find(
        [
          project("studio-host", "app", { shared: "one" }),
          project("m2", "app-m2", { shared: "one" }),
          project("m2", "own", { shared: "two" }),
          project("studio-host", "web", { place: "apps/web" }),
          project("studio-host", "other", { key: "github.com/acme/other" }),
          project("away", "asleep"),
        ],
        {
          machines: [machine("m1"), machine("studio-host"), machine("m2"), machine("away", false)],
        },
      ),
    ).toEqual(["elsewhere", "app", "own"]);
  });

  it("names what keeps the clone from being linked instead of finding no copy", () => {
    const problems = (options: Partial<Parameters<typeof findRepositoryCopies>[0]>) =>
      findRepositoryCopies({
        remoteUrl: "git@github.com:Acme/App.git",
        destination: env("m1"),
        tracksClones: true,
        machines: [machine("m1"), machine("studio-host")],
        projects: [project("studio-host", "app")],
        ...options,
      })?.copies.map((copy) => copy.linkProblem);
    const old = (id: string) => ({ ...machine(id), supportsLink: undefined });
    const update = (id: string) => [`Update Persi on ${id} to link projects.`];
    expect(problems({})).toEqual([null]);
    expect(problems({ machines: [old("m1"), machine("studio-host")] })).toEqual(update("m1"));
    expect(problems({ tracksClones: false })).toEqual(update("m1"));
    expect(problems({ machines: [machine("m1"), old("studio-host")] })).toEqual(
      update("studio-host"),
    );
  });

  it("offers a copy whose place is unknown, but no clone to link with it", () => {
    const copy = project("studio-host", "app");
    const unplaced = {
      ...copy,
      repositoryIdentity: { ...copy.repositoryIdentity!, rootPath: undefined },
    } as unknown as EnvironmentProject;
    expect(find([unplaced])).toEqual(["elsewhere", "app"]);
    expect(find([{ ...unplaced, environmentId: env("m1") }])).toEqual(["here", "app"]);
  });
});

describe("lookForRepositoryCopies", () => {
  const look = (known: ReadonlyArray<string>, projects: ReadonlyArray<EnvironmentProject> = []) =>
    lookForRepositoryCopies({
      remoteUrl: "git@github.com:Acme/App.git",
      destination: env("m1"),
      tracksClones: true,
      machines: [machine("m1"), machine("studio-host")],
      waitForProjects: async (id) => known.includes(id),
      readProjects: () => projects,
    });

  it("never reads a list that has not arrived as no copy", async () => {
    // Not even a copy elsewhere starts a clone where one may already be.
    expect((await look(["studio-host"], [project("studio-host", "app")])).found).toBe("unchecked");
    expect(await look(["m1"])).toEqual({ found: null, notChecked: ["studio-host"] });
    expect(await look(["m1", "studio-host"])).toEqual({ found: null, notChecked: [] });
  });

  it("reads the projects only after the lists arrived", async () => {
    const listed: EnvironmentProject[] = [];
    const looked = await lookForRepositoryCopies({
      remoteUrl: "git@github.com:Acme/App.git",
      destination: env("m1"),
      tracksClones: true,
      machines: [machine("m1")],
      waitForProjects: async () => {
        listed.push(project("m1", "app"));
        return true;
      },
      readProjects: () => listed,
    });
    expect(looked.found).toMatchObject({ where: "here", copies: [{ project: { id: "app" } }] });
  });
});

describe("startCloneWithJob", () => {
  const job = cloneLinkJob(project("studio-host", "app"), {
    environmentId: env("m1"),
    projectId: "clone" as ProjectId,
    workspaceRoot: "/work/clone",
  });
  type Result = Awaited<ReturnType<typeof startCloneWithJob<null>>>;
  const start = (result: object) => startCloneWithJob(job, async () => result as Result);
  beforeEach(() => localStorage.clear());

  it("saves the link job before the clone is asked for", async () => {
    let saved: unknown;
    await startCloneWithJob(job, async () => {
      saved = listAddToMachineJobs();
      return { _tag: "Success", value: null } as Result;
    });
    expect(saved).toEqual([job]);
    expect(listAddToMachineJobs()).toEqual([job]);
  });

  it.each([
    ["a refusal", { error: new Error("Folder is not empty") }, 0],
    ["an interruption", { interrupted: true }, 1],
    ["a dropped connection", { error: { _tag: "EnvironmentRpcUnavailableError" } }, 1],
  ])("after %s keeps the job only when the clone may be running", async (_name, failure, kept) => {
    await start({ _tag: "Failure", ...failure });
    expect(listAddToMachineJobs()).toHaveLength(kept);
  });
});

describe("RepositoryCopiesDialog", () => {
  let root: Root;
  let container: HTMLDivElement;
  const click = async (label: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    if (!button) throw new Error(`Missing button ${label}: ${document.body.textContent}`);
    await act(async () => button.click());
  };
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const show = async (where: "here" | "elsewhere", linkProblem: string | null = null) => {
    const copy = { project: project("studio-host", "app"), machine: "studio-host", linkProblem };
    const request = {
      repository: "acme/app",
      destination: "m1",
      found: { where, copies: [copy] },
      open: vi.fn(async () => undefined),
      clone: vi.fn<RepositoryCopiesRequest["clone"]>(async () => true),
    };
    await act(async () =>
      root.render(<RepositoryCopiesDialog request={request} onClose={vi.fn()} />),
    );
    return { copy, request };
  };

  it("links the clone unless a separate project is asked for", async () => {
    const { copy, request } = await show("elsewhere");
    await click("Clone and link");
    expect(request.clone).toHaveBeenLastCalledWith(copy);
    await click("Add as a separate project");
    expect(request.clone).toHaveBeenLastCalledWith(null);
  });

  it("clones only as a separate project when the clone could not be linked", async () => {
    const { request } = await show("elsewhere", "Update Persi on m1 to link projects.");
    expect(document.body.textContent).toContain("Update Persi on m1 to link projects.");
    await click("Clone and link");
    expect(request.clone).not.toHaveBeenCalled();
    await click("Add as a separate project");
    expect(request.clone).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("clones to an unchecked machine only as a separate project", async () => {
    const checkAgain = vi.fn(async () => true);
    const clone = vi.fn<RepositoryCopiesRequest["clone"]>(async () => true);
    const request: RepositoryCopiesRequest = {
      repository: "acme/app",
      destination: "m1",
      found: { where: "unchecked", copies: [], checkAgain },
      open: vi.fn(async () => undefined),
      clone,
    };
    await act(async () =>
      root.render(<RepositoryCopiesDialog request={request} onClose={vi.fn()} />),
    );
    await click("Check again");
    expect(checkAgain).toHaveBeenCalledOnce();
    expect(clone).not.toHaveBeenCalled();
    await click("Add as a separate project");
    expect(clone).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("opens the project already there without cloning", async () => {
    const { copy, request } = await show("here");
    await click("Open it");
    expect(request.open).toHaveBeenCalledExactlyOnceWith(copy.project.id);
    expect(request.clone).not.toHaveBeenCalled();
  });
});
